use crate::accounts::{Backend, Prepared, Storage, Undeleted, Write};
use crate::lan::{Hub, Network};
use miio::accounts::{Account, AccountStore, Index, Status};
use miio::miot::{Catalog, FileStore, ReadTarget, Readings, Specification};
use miio::{
    Answer, Challenge, Device, HttpTransport, LoginIssue, MiCloudProtocol, QrProgress,
    RenewalError, ReqwestTransport, SessionExpired,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tokio::sync::oneshot;
use uuid::Uuid;

/// Only these categories cross IPC. In particular, never serialize an anyhow
/// chain, a Xiaomi response or a transport error.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind")]
pub enum CommandError {
    AlreadyRunning,
    DataUnavailable,
    Cancelled,
    StaleChallenge,
    StaleSession,
    SessionExpired,
    InvalidCountry,
    InvalidParams,
    LoginFailed,
    InvalidCredentials,
    QrExpired,
    QrRejected,
    VerificationRequired,
    RateLimited,
    TimedOut,
    TooManyAnswers,
    RequestFailed,
    CommandInterrupted,
    RawUnavailable,
    RawUnsent,
    RawRejected,
    RawCloudError {
        code: i32,
        rejected: bool,
    },
    RawTooLarge,
    RawBusy,
    StorageUnavailable,
    RestoreFailed,
    /// The user allows only local control.
    LanOnly,
}

impl CommandError {
    fn login(error: anyhow::Error) -> Self {
        match error.downcast_ref::<LoginIssue>() {
            Some(LoginIssue::InvalidCredentials) => Self::InvalidCredentials,
            Some(LoginIssue::QrExpired) => Self::QrExpired,
            Some(LoginIssue::QrRejected) => Self::QrRejected,
            Some(LoginIssue::VerificationRequired) => Self::VerificationRequired,
            Some(LoginIssue::RateLimited) => Self::RateLimited,
            Some(LoginIssue::TimedOut) => Self::TimedOut,
            Some(LoginIssue::TooManyAnswers) => Self::TooManyAnswers,
            None => Self::LoginFailed,
        }
    }
}

type Result<T> = std::result::Result<T, CommandError>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct AttemptId {
    frontend: u64,
    sequence: u64,
}

#[derive(Serialize)]
pub struct Prompt {
    attempt: AttemptId,
    id: u64,
    challenge: Challenge,
}

#[derive(Clone, Copy)]
enum Method {
    Password,
    Qr,
    Restore(Uuid),
}

struct Attempt {
    id: AttemptId,
    method: Method,
    // Replacing or removing the attempt drops both senders. Even a login
    // blocked on HTTP will wake without waiting for its next challenge.
    _cancel: oneshot::Sender<()>,
    prompt_id: u64,
    reply: Option<oneshot::Sender<Answer>>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct SessionInfo {
    id: u64,
    // Device replies can arrive out of order during a protected key change.
    revision: u64,
    country: String,
    account: Option<Uuid>,
    // Only a preferences namespace for the saved account. Never an auth handle.
    profile: Option<Uuid>,
    warning: bool,
}

#[derive(Serialize)]
pub struct DeviceReply<T> {
    session: SessionInfo,
    #[serde(skip_serializing_if = "Option::is_none")]
    inventory: Option<miio::InventorySnapshot>,
    result: Result<T>,
}

#[derive(Serialize)]
pub struct Startup {
    frontend: u64,
    session: Option<SessionInfo>,
    accounts: Vec<Account>,
    restore: Option<Uuid>,
    warning: bool,
    #[serde(rename = "lanOnly")]
    lan_only: bool,
}

#[derive(Clone)]
struct Session<T: HttpTransport> {
    client: Arc<MiCloudProtocol<T>>,
    info: SessionInfo,
}

struct Inner<T: HttpTransport> {
    frontend: u64,
    sequence: u64,
    attempt: Option<Attempt>,
    // A restored account predates all commands from this frontend. Changing
    // country gives it a new ID, but keeps the original login order.
    last_successful_login: u64,
    last_session_id: u64,
    session: Option<Session<T>>,
    // Use the verification result exactly once, for this session's initial list.
    verified_devices: bool,
    index: Index,
    startup_restore: Option<Uuid>,
    // New key -> old key until the index write and cleanup have both settled.
    replacements: HashMap<Uuid, Vec<Uuid>>,
    writable: bool,
    // Ends local access in the same critical section as the session.
    lan: Arc<Hub>,
}

impl<T: HttpTransport> Inner<T> {
    fn advance(&mut self, id: AttemptId) -> Result<()> {
        if id.frontend != self.frontend || id.sequence <= self.sequence {
            return Err(CommandError::Cancelled);
        }
        if let Some(session) = &self.session {
            session.client.cancel_renewal();
        }
        if self.sequence != 0 {
            self.startup_restore = None;
        }
        self.sequence = id.sequence;
        self.attempt = None;
        Ok(())
    }

    fn attempt(&mut self, id: AttemptId) -> Result<&mut Attempt> {
        self.attempt
            .as_mut()
            .filter(|a| a.id == id)
            .ok_or(CommandError::Cancelled)
    }

    fn session(&self, id: u64) -> Result<&Session<T>> {
        self.session
            .as_ref()
            .filter(|s| s.info.id == id)
            .ok_or(CommandError::StaleSession)
    }

    fn publish(
        &mut self,
        client: Arc<MiCloudProtocol<T>>,
        country: String,
        warning: bool,
        profile: Option<Uuid>,
    ) -> SessionInfo {
        self.lan.retire();
        self.verified_devices = false;
        self.last_session_id += 1;
        let info = SessionInfo {
            id: self.last_session_id,
            revision: 0,
            country,
            account: self.index.selected,
            profile: self.index.selected.and(profile),
            warning,
        };
        self.session = Some(Session {
            client,
            info: info.clone(),
        });
        info
    }
}

#[derive(Clone)]
pub struct AppState<T: HttpTransport = ReqwestTransport> {
    transport: T,
    catalog: Arc<Catalog<FileStore>>,
    inner: Arc<Mutex<Inner<T>>>,
    storage: Storage,
    waits: Arc<miio::Waits>,
    reads: Arc<miio::Waits>,
    lan: Arc<Hub>,
}

impl<T: HttpTransport + Clone + 'static> AppState<T> {
    pub async fn new(
        transport: T,
        store: Arc<dyn Backend>,
        catalog_dir: Option<std::path::PathBuf>,
        network: Arc<dyn Network>,
        local_dir: Option<std::path::PathBuf>,
    ) -> Self {
        let storage = Storage::new(store);
        let index = storage.read_index().await;
        let lan = Arc::new(Hub::new(network, local_dir));
        Self {
            lan: lan.clone(),
            storage,
            waits: Arc::default(),
            reads: Arc::default(),
            transport,
            catalog: Arc::new(Catalog::new(FileStore(catalog_dir))),
            inner: Arc::new(Mutex::new(Inner {
                frontend: 0,
                sequence: 0,
                attempt: None,
                last_successful_login: 0,
                last_session_id: 0,
                replacements: HashMap::new(),
                session: None,
                verified_devices: false,
                writable: index.is_ok(),
                index: index.unwrap_or_default(),
                startup_restore: None,
                lan,
            })),
        }
    }

    /// A reload replaces the only webview. Invalidate its queued commands
    /// and prompt replies, retaining any already authenticated account.
    pub async fn frontend_ready(&self) -> Result<Startup> {
        let frontend = self.reload();
        // Invalidate old commands immediately, then report committed metadata.
        // This waits only for the index FIFO, never for a keyring prompt.
        self.storage.flush_index().await;
        let mut state = self.inner.lock().unwrap();
        if state.frontend != frontend {
            return Err(CommandError::Cancelled);
        }
        state.startup_restore = if frontend == 1 && state.session.is_none() {
            state.index.selected.take()
        } else {
            None
        };
        Ok(Startup {
            frontend,
            session: state.session.as_ref().map(|s| s.info.clone()),
            accounts: state.index.accounts.clone(),
            restore: state.startup_restore,
            warning: !state.writable,
            lan_only: self.lan.only(),
        })
    }

    /// One choice for every account and device. It applies at once, even if
    /// `false` reports that it could not be saved.
    pub fn set_lan_only(&self, only: bool) -> bool {
        let state = self.inner.lock().unwrap();
        // Retrying a failed save leaves the current controls in place.
        let changed = self.lan.only() != only;
        let saved = self.lan.set_only(only);
        if changed {
            if let Some(session) = &state.session {
                session.client.revoke_controls();
            }
        }
        saved
    }

    fn reload(&self) -> u64 {
        let mut state = self.inner.lock().unwrap();
        state.frontend += 1;
        state.sequence = 0;
        state.last_successful_login = 0;
        state.attempt = None;
        if let Some(session) = state.session.take() {
            session.client.cancel_renewal();
            session.client.clear_inventory();
            let profile = session.info.profile;
            state.publish(
                session.client,
                session.info.country,
                session.info.warning,
                profile,
            );
        }
        state.frontend
    }

    pub fn saved_accounts(&self) -> Vec<Account> {
        self.inner.lock().unwrap().index.accounts.clone()
    }

    /// The list the picker may trust. After an unreadable index the empty
    /// list is unknown, so callers must not treat it as every account removed.
    pub fn account_list(&self) -> Result<Vec<Account>> {
        let state = self.inner.lock().unwrap();
        if !state.writable {
            return Err(CommandError::StorageUnavailable);
        }
        Ok(state.index.accounts.clone())
    }

    pub async fn logout(&self, id: AttemptId) -> Result<()> {
        let write = self.sign_out(id)?;
        if let Some(write) = write {
            written(write).await?;
        }
        Ok(())
    }

    fn sign_out(&self, id: AttemptId) -> Result<Option<Write>> {
        let mut state = self.inner.lock().unwrap();
        if id.frontend != state.frontend || id.sequence <= state.last_successful_login {
            return Err(CommandError::Cancelled);
        }
        // A later login can overtake logout. Keep that attempt running, but
        // don't let its failure or cancellation revive the signed-out account.
        if id.sequence > state.sequence {
            state.advance(id)?;
        } else if let Some(session) = &state.session {
            // A delayed logout can still own the active session after a failed switch.
            session.client.cancel_renewal();
        }
        state.session = None;
        state.verified_devices = false;
        self.lan.retire();
        if !state.writable {
            return Err(CommandError::StorageUnavailable);
        }
        Ok(state.index.selected.take().map(|_| self.commit(None)))
    }

    pub async fn cancel_login(
        &self,
        id: AttemptId,
        prompt_id: Option<u64>,
    ) -> Result<Option<SessionInfo>> {
        let Some(completed) = self.cancel(id, prompt_id)? else {
            return Ok(None);
        };
        // A late cancellation must not return a provisional saved account.
        self.storage.flush_index().await;
        let state = self.inner.lock().unwrap();
        Ok(Some(state.session(completed.id)?.info.clone()))
    }

    fn cancel(&self, id: AttemptId, prompt_id: Option<u64>) -> Result<Option<SessionInfo>> {
        let mut state = self.inner.lock().unwrap();
        if let Some(prompt_id) = prompt_id {
            let attempt = state.attempt(id)?;
            if attempt.prompt_id != prompt_id || attempt.reply.is_none() {
                return Err(CommandError::StaleChallenge);
            }
        } else if id.sequence > state.sequence {
            // The cancel IPC can run before the async login command starts.
            state.advance(id)?;
        } else if id.frontend != state.frontend || id.sequence != state.sequence {
            return Err(CommandError::Cancelled);
        } else if id.sequence == state.last_successful_login {
            // Publication won the race with cancel, but the webview may still
            // be waiting on the login response. Reconcile its session ID.
            return Ok(state.session.as_ref().map(|s| s.info.clone()));
        }
        state.attempt = None;
        Ok(None)
    }

    pub fn answer(&self, id: AttemptId, prompt_id: u64, answer: Answer) -> Result<()> {
        let reply = {
            let mut state = self.inner.lock().unwrap();
            let attempt = state.attempt(id)?;
            if attempt.prompt_id != prompt_id {
                return Err(CommandError::StaleChallenge);
            }
            attempt.reply.take().ok_or(CommandError::StaleChallenge)?
        };
        reply.send(answer).map_err(|_| CommandError::StaleChallenge)
    }

    fn begin(
        &self,
        id: AttemptId,
        method: Method,
    ) -> Result<(Login<'_, T>, oneshot::Receiver<()>)> {
        let (cancel, cancelled) = oneshot::channel();
        let mut state = self.inner.lock().unwrap();
        state.advance(id)?;
        state.attempt = Some(Attempt {
            id,
            method,
            _cancel: cancel,
            prompt_id: 0,
            reply: None,
        });
        Ok((Login { state: self, id }, cancelled))
    }

    pub async fn login(
        &self,
        id: AttemptId,
        email: &str,
        password: &str,
        country: String,
        remember: bool,
        notify: impl Fn(Prompt) -> bool + Sync,
    ) -> Result<SessionInfo> {
        let (login, cancelled) = self.begin(id, Method::Password)?;
        let mut client = MiCloudProtocol::new(self.transport.clone());
        if !client.is_country_supported(&country) {
            return Err(CommandError::InvalidCountry);
        }
        let handler = |challenge, reply| {
            if let Ok(prompt) = login.prompt(challenge, reply) {
                if !notify(prompt) {
                    let _ = self.cancel(id, None);
                }
            }
        };
        let authenticate = async {
            client
                .login_with_challenges(email, password, &handler)
                .await
                .map_err(CommandError::login)?;
            Ok::<_, CommandError>(if remember {
                self.prepare(&client, &country).await
            } else {
                None
            })
        };
        let prepared = tokio::select! {
            biased;
            _ = cancelled => return Err(CommandError::Cancelled),
            result = authenticate => result,
        };
        login
            .finish(prepared.map(|save| (client, save)), country, remember, None)
            .await
    }

    pub async fn login_qr(
        &self,
        id: AttemptId,
        country: String,
        remember: bool,
        notify: impl Fn(QrProgress) -> bool + Sync,
    ) -> Result<SessionInfo> {
        let (login, cancelled) = self.begin(id, Method::Qr)?;
        let mut client = MiCloudProtocol::new(self.transport.clone());
        if !client.is_country_supported(&country) {
            return Err(CommandError::InvalidCountry);
        }
        let authenticate = async {
            let devices = client
                .login_qr(&country, notify)
                .await
                .map_err(CommandError::login)?;
            let save = if remember {
                self.prepare(&client, &country).await
            } else {
                None
            };
            Ok::<_, CommandError>((save, devices))
        };
        let (save, devices) = tokio::select! {
            biased;
            _ = cancelled => return Err(CommandError::Cancelled),
            result = authenticate => result?,
        };
        login
            .finish(Ok((client, save)), country, remember, Some(devices))
            .await
    }

    async fn prepare(&self, client: &MiCloudProtocol<T>, country: &str) -> Option<Prepared> {
        let accounts = {
            let state = self.inner.lock().unwrap();
            if !state.writable {
                return None;
            }
            state.index.accounts.clone()
        };
        self.storage
            .prepare(client.saved_session(country)?, accounts, self.undeleted())
            .await
    }

    fn undeleted(&self) -> Undeleted {
        let state = self.clone();
        Box::new(move |account| {
            let mut inner = state.inner.lock().unwrap();
            inner.index.accounts.push(account);
            state.commit(None);
        })
    }

    pub async fn restore(&self, id: AttemptId, account_id: Uuid) -> Result<SessionInfo> {
        let (login, mut cancelled) = self.begin(id, Method::Restore(account_id))?;
        // A preceding save can replace this exact key while its index write
        // is pending. Check eligibility after that decision, before any read.
        tokio::select! {
            biased;
            _ = &mut cancelled => return Err(CommandError::Cancelled),
            _ = self.storage.flush_index() => {}
        }
        let account = {
            let state = self.inner.lock().unwrap();
            state
                .index
                .find(account_id)
                .cloned()
                .ok_or(CommandError::StorageUnavailable)?
        };
        match account.status {
            Status::Expired => return Err(CommandError::SessionExpired),
            Status::Removing => return Err(CommandError::StorageUnavailable),
            Status::Ready => {}
        }
        let country = account.country.clone();
        let profile = account.profile;
        let mut devices = None;
        let mut renewed = false;
        let verify = async {
            let saved = self
                .storage
                .load(account)
                .await
                .map_err(|_| CommandError::StorageUnavailable)?;
            let mut client = MiCloudProtocol::from_saved_session(self.transport.clone(), saved)
                .ok_or(CommandError::StorageUnavailable)?;
            match client.verify_saved().await {
                Ok((list, rotated)) => {
                    renewed = rotated;
                    devices = Some(list);
                    let prepared = if rotated {
                        self.replace_saved(&client, &country, (account_id, profile))
                            .await
                    } else {
                        None
                    };
                    Ok((client, prepared))
                }
                Err(RenewalError::RetryLater) => Err(CommandError::RestoreFailed),
                Err(RenewalError::Superseded) => Err(CommandError::Cancelled),
                Err(RenewalError::SignIn) => {
                    let write = {
                        let mut state = self.inner.lock().unwrap();
                        state.attempt(id)?;
                        self.expire(&mut state, account_id)
                    };
                    let _ = written(write).await;
                    Err(CommandError::SessionExpired)
                }
            }
        };
        let client = tokio::select! {
            biased;
            _ = cancelled => return Err(CommandError::Cancelled),
            result = verify => result,
        };
        // Consume the startup marker before attempting restoration to break
        // crash loops. A completed transient failure can safely rearm it.
        if matches!(
            client,
            Err(CommandError::RestoreFailed | CommandError::StorageUnavailable)
        ) {
            let write = {
                let mut state = self.inner.lock().unwrap();
                state.attempt(id)?;
                if state.startup_restore == Some(account_id) && state.session.is_none() {
                    state.startup_restore = None;
                    state.index.selected = Some(account_id);
                    Some(self.commit(None))
                } else {
                    None
                }
            };
            if let Some(write) = write {
                let _ = written(write).await;
            }
        }
        login.finish(client, country, renewed, devices).await
    }

    async fn replace_saved(
        &self,
        client: &MiCloudProtocol<T>,
        country: &str,
        previous: (Uuid, Uuid),
    ) -> Option<Prepared> {
        self.storage
            .replace(
                client.saved_session(country)?,
                Some(previous),
                self.undeleted(),
            )
            .await
    }

    pub async fn forget(&self, id: AttemptId, account_id: Uuid) -> Result<Vec<Account>> {
        let write = {
            let mut state = self.inner.lock().unwrap();
            state.advance(id)?;
            // A stale picker cannot forget a replacement by deleting its old key.
            if state
                .replacements
                .values()
                .any(|old| old.contains(&account_id))
            {
                return Err(CommandError::StorageUnavailable);
            }
            let account = state
                .index
                .accounts
                .iter_mut()
                .find(|a| a.id == account_id)
                .ok_or(CommandError::StorageUnavailable)?;
            account.status = Status::Removing;
            // Local tickets expire with the account, even if the deletion fails.
            self.lan.retire();
            // Disarm before deletion, including when the keyring denies access.
            if state.index.selected == Some(account_id) {
                state.index.selected = None;
                if let Some(session) = &mut state.session {
                    session.info.revision += 1;
                    session.info.account = None;
                    session.info.profile = None;
                }
            }
            self.commit(None)
        };
        written(write).await?;
        self.remove(account_id).await?;
        Ok(self.saved_accounts())
    }

    async fn remove(&self, id: Uuid) -> Result<()> {
        self.storage
            .delete(id)
            .await
            .map_err(|_| CommandError::StorageUnavailable)?;
        let write = {
            let mut state = self.inner.lock().unwrap();
            state.index.accounts.retain(|a| a.id != id);
            self.commit(None)
        };
        written(write).await
    }

    fn expire(&self, state: &mut Inner<T>, id: Uuid) -> Write {
        if state.index.selected == Some(id) {
            state.index.selected = None;
            state.session = None;
            state.verified_devices = false;
            self.lan.retire();
        }
        if let Some(account) = state
            .index
            .accounts
            .iter_mut()
            .find(|a| a.id == id && a.status == Status::Ready)
        {
            account.status = Status::Expired;
        }
        self.commit(None)
    }

    pub async fn set_country(&self, id: u64, country: String) -> Result<SessionInfo> {
        let snapshot = {
            let mut state = self.inner.lock().unwrap();
            let current = state.session(id)?;
            if !current.client.is_country_supported(&country) {
                return Err(CommandError::InvalidCountry);
            }
            current.client.cancel_renewal();
            let snapshot = current.clone();
            // Interrupt the poll before a protected-store prompt can block.
            if state
                .attempt
                .as_ref()
                .is_some_and(|a| matches!(a.method, Method::Qr))
            {
                state.attempt = None;
            }
            snapshot
        };
        let saved = snapshot.info.account.zip(snapshot.info.profile);
        let prepared = if let Some(previous) = saved {
            self.replace_saved(&snapshot.client, &country, previous)
                .await
        } else {
            None
        };
        let change = {
            let mut state = self.inner.lock().unwrap();
            let current = state.session(id)?;
            if current.info.account != snapshot.info.account
                || !Arc::ptr_eq(&current.client, &snapshot.client)
            {
                return Err(CommandError::StaleSession);
            }
            current.client.cancel_renewal();
            if state
                .attempt
                .as_ref()
                .is_some_and(|a| matches!(a.method, Method::Restore(_) | Method::Qr))
            {
                state.attempt = None;
            }
            snapshot.client.clear_inventory();
            let warning = snapshot.info.account.is_some() && prepared.is_none();
            self.publish(
                &mut state,
                snapshot.client,
                country,
                prepared,
                None,
                warning,
            )
        };
        self.persist(change).await
    }

    fn publish(
        &self,
        state: &mut Inner<T>,
        client: Arc<MiCloudProtocol<T>>,
        country: String,
        prepared: Option<Prepared>,
        restored: Option<Uuid>,
        warning: bool,
    ) -> Change {
        // A region change may have rotated the key while this sign-in was
        // waiting for protected storage. Compare authenticated identities,
        // never masks, profiles or device-list contents.
        let mut prepared = prepared;
        if let (Some(save), Some(current)) = (&mut prepared, &state.session) {
            if let Some((id, profile)) = current.info.account.zip(current.info.profile) {
                if client
                    .saved_session(&country)
                    .zip(current.client.saved_session(&current.info.country))
                    .is_some_and(|(a, b)| a.same_user(&b))
                {
                    save.include_current(id, profile);
                }
            }
        }
        let profile = prepared.as_ref().map(Prepared::profile).or_else(|| {
            let restored = state.index.find(restored?)?;
            Some(restored.profile)
        });
        let (write, obsolete) = self.select_account(state, prepared, restored);
        let info = state.publish(client, country, warning || !state.writable, profile);
        Change {
            info,
            write,
            obsolete,
        }
    }

    fn select_account(
        &self,
        state: &mut Inner<T>,
        prepared: Option<Prepared>,
        restored: Option<Uuid>,
    ) -> (Option<Write>, bool) {
        let previous = state.index.selected;
        state.index.selected = prepared.as_ref().map(Prepared::id).or(restored);
        let obsolete = prepared.as_ref().filter(|save| !save.previous().is_empty());
        if let Some(save) = obsolete {
            state
                .replacements
                .insert(save.id(), save.previous().to_vec());
        }
        let obsolete = obsolete.is_some();
        let write =
            (previous.is_some() || state.index.selected.is_some()).then(|| self.commit(prepared));
        (write, obsolete)
    }

    fn commit(&self, prepared: Option<Prepared>) -> Write {
        let inner = self.inner.clone();
        self.storage.commit(move |store| {
            // Only this write sees its staged credential. A later queued
            // logout or login can never copy a failed addition into its list.
            let mut index = {
                let mut state = inner.lock().unwrap();
                if let Some(save) = &prepared {
                    // Another queued save may have failed, or already taken
                    // responsibility for retiring one of these keys.
                    let Inner {
                        index,
                        replacements,
                        ..
                    } = &mut *state;
                    if let Some(keys) = replacements.get_mut(&save.id()) {
                        keys.retain(|id| {
                            index
                                .find(*id)
                                .is_some_and(|a| a.status != Status::Removing)
                        });
                    }
                }
                state.index.clone()
            };
            if let Some(save) = &prepared {
                save.stage(&mut index);
            }
            // Another session may have selected a key still waiting in the FIFO.
            index.selected = index
                .selected
                .filter(|id| index.find(*id).is_some_and(|a| a.status == Status::Ready));
            let result = store.write_index(&index);
            if let Some(save) = prepared {
                let mut state = inner.lock().unwrap();
                if result.is_ok() {
                    save.install(&mut state.index);
                } else if state.index.selected == Some(save.id()) {
                    state.index.selected = None;
                    state.lan.retire();
                    if let Some(session) = &mut state.session {
                        session.info.revision += 1;
                        session.info.account = None;
                        session.info.profile = None;
                        session.info.warning = true;
                    }
                }
                // A failed write drops the uninstalled key regardless of
                // session revision, logout or cancellation of the IPC future.
            }
            result
        })
    }

    async fn finish_replacement(self, write: Write, new: Uuid) {
        let installed = written(write).await.is_ok();
        let mut failed = false;
        if installed {
            let old = self.inner.lock().unwrap().replacements[&new].clone();
            for id in old {
                failed |= self.remove(id).await.is_err();
            }
        }
        let mut state = self.inner.lock().unwrap();
        state.replacements.remove(&new);
        if let Some(current) = &mut state.session {
            if installed && current.info.account == Some(new) {
                // Even successful cleanup changes what the picker should show.
                current.info.revision += 1;
                current.info.warning |= failed;
            }
        }
    }

    async fn persist(&self, change: Change) -> Result<SessionInfo> {
        let Some(write) = change.write else {
            return Ok(change.info);
        };
        let info = change.info;
        if let (true, Some(new)) = (change.obsolete, info.account) {
            // Publication has committed. Dropping the IPC future must not
            // strand a key in Removing or suppress a late storage warning.
            tokio::spawn(self.clone().finish_replacement(write, new))
                .await
                .map_err(|_| CommandError::StorageUnavailable)?;
        } else if written(write).await.is_err() {
            let mut state = self.inner.lock().unwrap();
            if let Some(current) = &mut state.session {
                if current.info.id == info.id && !current.info.warning {
                    current.info.revision += 1;
                    current.info.warning = true;
                }
            }
        }
        Ok(self.inner.lock().unwrap().session(info.id)?.info.clone())
    }

    // Public data only, outside `request`. It must not sign or renew anything,
    // or spend the inventory that a sign-in has already verified.
    pub async fn prepare_catalog(&self) {
        self.catalog.prepare(&self.transport).await;
    }

    pub async fn cache_size(&self) -> Result<u64> {
        self.catalog.size().await.ok_or(CommandError::RequestFailed)
    }

    pub async fn clear_cache(&self) -> Result<()> {
        self.catalog
            .clear()
            .await
            .then_some(())
            .ok_or(CommandError::RequestFailed)
    }

    // Gate delivery on the current session, but never sign, renew or touch
    // the verified inventory for a public lookup.
    pub async fn get_spec(
        &self,
        id: u64,
        model: &str,
        spec_type: Option<&str>,
        refresh: bool,
    ) -> Result<Option<Specification>> {
        self.inner.lock().unwrap().session(id)?;
        let spec = self
            .catalog
            .inspect(&self.transport, model, spec_type, refresh)
            .await;
        self.inner.lock().unwrap().session(id)?;
        spec.map_err(|_| CommandError::RequestFailed)
    }

    // Rechecked before every device request, so work that began under another
    // session or before LAN only sends nothing more.
    fn current_client(&self, id: u64, s: &Session<T>, route: u64) -> bool {
        let state = self.inner.lock().unwrap();
        self.lan.cloud_route() == Some(route)
            && state
                .session(id)
                .is_ok_and(|live| Arc::ptr_eq(&live.client, &s.client))
    }

    pub async fn invoke_action(
        &self,
        id: u64,
        invocation: &miio::miot::Invocation,
    ) -> Result<miio::miot::ActionResult> {
        let Some(route) = self.lan.cloud_route() else {
            return Ok(miio::miot::ActionResult::Stale);
        };
        self.request(
            id,
            async |s| {
                s.client
                    .invoke_action(&self.catalog, &s.info.country, invocation, || {
                        self.current_client(id, s, route)
                    })
                    .await
            },
            |_, _| Ok(miio::miot::ActionResult::Renewed),
        )
        .await
    }

    pub async fn read_lan_control(
        &self,
        id: u64,
        target: &ReadTarget,
        setup: bool,
    ) -> Result<miio::miot::LanControl> {
        self.reads
            .run(id, &target.did, self.lan_status(id, target, setup))
            .await
            .unwrap_or(Ok(miio::miot::LanControl::Busy))
    }
    async fn lan_status(
        &self,
        id: u64,
        target: &ReadTarget,
        setup: bool,
    ) -> Result<miio::miot::LanControl> {
        let Some(route) = self.lan.cloud_route() else {
            return Ok(miio::miot::LanControl::Unavailable);
        };
        self.request(
            id,
            async |s| {
                s.client
                    .read_lan_control_with_timeout(
                        &self.catalog,
                        &s.info.country,
                        target,
                        std::time::Duration::from_secs(if setup { 10 } else { 2 }),
                        || self.current_client(id, s, route),
                    )
                    .await
            },
            |_, _| Ok(miio::miot::LanControl::Renewed),
        )
        .await
    }

    pub async fn set_light(
        &self,
        id: u64,
        change: &miio::miot::LightChange,
    ) -> Result<miio::miot::WriteResult> {
        let Some(route) = self.lan.cloud_route() else {
            return Ok(miio::miot::WriteResult::Stale);
        };
        self.request(
            id,
            async |s| {
                s.client
                    .set_light(&self.catalog, &s.info.country, change, || {
                        self.current_client(id, s, route)
                    })
                    .await
            },
            |_, error| Ok(miio::miot::WriteResult::renewed(error)),
        )
        .await
    }

    pub async fn set_property(
        &self,
        id: u64,
        change: &miio::miot::Change,
    ) -> Result<miio::miot::WriteResult> {
        let Some(route) = self.lan.cloud_route() else {
            return Ok(miio::miot::WriteResult::Stale);
        };
        self.request(
            id,
            async |s| {
                s.client
                    .set_property(&self.catalog, &s.info.country, change, || {
                        self.current_client(id, s, route)
                    })
                    .await
            },
            |_, error| Ok(miio::miot::WriteResult::renewed(error)),
        )
        .await
    }

    pub async fn get_readings(
        &self,
        id: u64,
        target: &ReadTarget,
        refresh_spec: bool,
    ) -> Result<Readings> {
        let Some(route) = self.lan.cloud_route() else {
            return Ok(Readings::LanOnly);
        };
        self.request(
            id,
            async |s| {
                s.client
                    .read_properties(&self.catalog, &s.info.country, target, refresh_spec, || {
                        self.current_client(id, s, route)
                    })
                    .await
            },
            |_, _| Ok(Readings::Renewed),
        )
        .await
    }

    // A single-device status refresh needs a cloud route. A full inventory
    // can also come from the initial sign-in verification, even in LAN only.
    pub async fn refresh_inventory(&self, id: u64, did: Option<&str>) -> Result<DeviceReply<()>> {
        let verified = if did.is_some() {
            self.lan.cloud_route().ok_or(CommandError::LanOnly)?;
            false
        } else {
            let mut state = self.inner.lock().unwrap();
            state.session(id)?;
            std::mem::take(&mut state.verified_devices)
        };
        if !verified {
            self.request(
                id,
                async |s| {
                    s.client
                        .get_devices(
                            did.as_ref().map(std::slice::from_ref),
                            Some(&s.info.country),
                        )
                        .await
                        .map(drop)
                },
                |_, _| Ok(()),
            )
            .await?;
        }
        self.inventory_reply(id).await
    }

    pub fn reveal_token(
        &self,
        id: u64,
        target: &ReadTarget,
        token_ref: Uuid,
    ) -> Result<Option<String>> {
        let state = self.inner.lock().unwrap();
        let Session { client, info } = state.session(id)?;
        Ok(client.reveal_token(&info.country, target, token_ref))
    }

    pub async fn call_device(
        &self,
        id: u64,
        raw: &miio::RawTarget,
        method: &str,
        params: Option<&str>,
    ) -> Result<Value> {
        let params = params
            .map(serde_json::from_str)
            .transpose()
            .map_err(|_| CommandError::InvalidParams)?;
        let route = self.lan.cloud_route().ok_or(CommandError::LanOnly)?;
        self.request(
            id,
            async |s| {
                if raw.revision != s.info.revision {
                    anyhow::bail!(miio::RawFailure::Unavailable);
                }
                s.client
                    .call_listed_device(&s.info.country, raw, method, params, || {
                        if !self.current_client(id, s, route) {
                            return false;
                        }
                        self.lan.forget(&raw.target.did);
                        true
                    })
                    .await
            },
            |_, _| Err(CommandError::CommandInterrupted),
        )
        .await
    }

    // Pair the current session and its accepted inventory under the same
    // lock. Never relabel an old client's HTTP response with a newer revision.
    async fn inventory_reply(&self, id: u64) -> Result<DeviceReply<()>> {
        self.storage.flush_index().await;
        let state = self.inner.lock().unwrap();
        let current = state.session(id)?;
        Ok(DeviceReply {
            session: current.info.clone(),
            inventory: Some(current.client.inventory_snapshot(&current.info.country)),
            result: Ok(()),
        })
    }

    pub async fn device_reply<R>(
        &self,
        id: u64,
        request: impl std::future::Future<Output = Result<R>>,
    ) -> Result<DeviceReply<R>> {
        let before = self.inner.lock().unwrap().session(id)?.client.clone();
        let result = match request.await {
            Ok(value) => Ok(value),
            Err(CommandError::Cancelled)
                if !Arc::ptr_eq(&before, &self.inner.lock().unwrap().session(id)?.client) =>
            {
                Err(CommandError::CommandInterrupted)
            }
            Err(CommandError::CommandInterrupted) => Err(CommandError::CommandInterrupted),
            Err(error) => return Err(error),
        };
        self.storage.flush_index().await;
        let state = self.inner.lock().unwrap();
        let current = state.session(id)?;
        Ok(DeviceReply {
            session: current.info.clone(),
            inventory: (!Arc::ptr_eq(&before, &current.client))
                .then(|| current.client.inventory_snapshot(&current.info.country)),
            result,
        })
    }

    #[cfg(test)]
    pub async fn session_info(&self, id: u64) -> Result<SessionInfo> {
        self.storage.flush_index().await;
        Ok(self.inner.lock().unwrap().session(id)?.info.clone())
    }

    // Renewal preserves the UI session ID but replaces the signed inventory. The identity
    // and region are unchanged, but the protected record can get a new key.
    async fn publish_renewal(
        &self,
        snapshot: &Session<T>,
        sequence: u64,
        fresh: MiCloudProtocol<T>,
    ) -> bool {
        let previous = snapshot.info.account;
        let prepared = match previous.zip(snapshot.info.profile) {
            Some(saved) => {
                self.replace_saved(&fresh, &snapshot.info.country, saved)
                    .await
            }
            None => None,
        };
        let change = {
            let mut state = self.inner.lock().unwrap();
            let Ok(current) = state.session(snapshot.info.id) else {
                return false;
            };
            if state.sequence != sequence
                || state.attempt.is_some()
                || current.info.account != previous
                || !Arc::ptr_eq(&current.client, &snapshot.client)
            {
                return false;
            }
            let mut info = current.info.clone();
            info.warning |= previous.is_some() && prepared.is_none();
            info.profile = prepared.as_ref().map(Prepared::profile);
            let (write, obsolete) = self.select_account(&mut state, prepared, None);
            info.account = state.index.selected;
            // Even memory-only renewals replace the client that issued the grants.
            info.revision += 1;
            self.lan.retire();
            state.session = Some(Session {
                client: Arc::new(fresh),
                info: info.clone(),
            });
            Change {
                info,
                write,
                obsolete,
            }
        };
        self.persist(change).await.is_ok()
    }

    /// Take the client and region together. Never hold the state mutex while
    /// waiting for the network, and never retry a possibly non-idempotent RPC.
    async fn request<R>(
        &self,
        id: u64,
        run: impl AsyncFnOnce(&Session<T>) -> anyhow::Result<R>,
        recover: impl FnOnce(&[Device], &anyhow::Error) -> Result<R>,
    ) -> Result<R> {
        let (snapshot, sequence) = {
            let mut state = self.inner.lock().unwrap();
            let session = state.session(id)?.clone();
            state.verified_devices = false;
            (session, state.sequence)
        };
        let result = run(&snapshot).await;
        let error = match result {
            Ok(value) => {
                self.inner.lock().unwrap().session(id)?;
                return Ok(value);
            }
            Err(error) => error,
        };
        let renewal = {
            let state = self.inner.lock().unwrap();
            let current = state.session(id)?;
            if let Some(outcome) = error.downcast_ref::<miio::RawFailure>() {
                return Err(match outcome {
                    miio::RawFailure::Busy => CommandError::RawBusy,
                    miio::RawFailure::Unavailable => CommandError::RawUnavailable,
                    miio::RawFailure::Cloud { code, rejected } => CommandError::RawCloudError {
                        code: *code,
                        rejected: *rejected,
                    },
                });
            }
            let expired = error
                .downcast_ref::<SessionExpired>()
                .ok_or(CommandError::RequestFailed)?;
            if snapshot.client.can_renew()
                && (state.sequence != sequence || state.attempt.is_some())
            {
                return Err(CommandError::StaleSession);
            }
            // Register before unlocking so logout, reload or a country change
            // can cancel this operation even before its first poll.
            snapshot.client.renew(
                expired,
                &current.client,
                &snapshot.info.country,
                async |fresh| self.publish_renewal(&snapshot, sequence, fresh).await,
            )
        };
        let outcome = renewal.await;
        let write = {
            let mut state = self.inner.lock().unwrap();
            let current = state.session(id)?;
            match outcome {
                Ok(list) => return recover(&list, &error),
                Err(RenewalError::Superseded) => return Err(CommandError::StaleSession),
                Err(RenewalError::RetryLater) => return Err(CommandError::RequestFailed),
                Err(RenewalError::SignIn) => {
                    if !Arc::ptr_eq(&current.client, &snapshot.client)
                        || (snapshot.client.can_renew() && state.sequence != sequence)
                    {
                        return Err(CommandError::StaleSession);
                    }
                    let account = current.info.account;
                    state.session = None;
                    self.lan.retire();
                    account.map(|id| self.expire(&mut state, id))
                }
            }
        };
        if let Some(write) = write {
            let _ = written(write).await;
        }
        Err(CommandError::SessionExpired)
    }
}

struct Change {
    info: SessionInfo,
    write: Option<Write>,
    obsolete: bool,
}

async fn written(write: Write) -> Result<()> {
    write
        .await
        .unwrap_or(Err(()))
        .map_err(|_| CommandError::StorageUnavailable)
}

/// Also clean up when the command future is dropped without completing.
struct Login<'a, T: HttpTransport> {
    state: &'a AppState<T>,
    id: AttemptId,
}

impl<T: HttpTransport> Login<'_, T> {
    fn prompt(&self, challenge: Challenge, reply: oneshot::Sender<Answer>) -> Result<Prompt> {
        let mut state = self.state.inner.lock().unwrap();
        let attempt = state.attempt(self.id)?;
        attempt.prompt_id += 1;
        attempt.reply = Some(reply);
        Ok(Prompt {
            attempt: self.id,
            id: attempt.prompt_id,
            challenge,
        })
    }

    async fn finish(
        &self,
        result: Result<(MiCloudProtocol<T>, Option<Prepared>)>,
        country: String,
        save_requested: bool,
        devices: Option<Vec<Device>>,
    ) -> Result<SessionInfo>
    where
        T: Clone + 'static,
    {
        // Cancellation can race even a successful final HTTP or keyring response.
        let change = {
            let mut state = self.state.inner.lock().unwrap();
            let restored = match state.attempt(self.id)?.method {
                Method::Restore(id) => Some(id),
                _ => None,
            };
            state.attempt = None;
            let (client, prepared) = result?;
            let warning = save_requested && prepared.is_none();
            if restored.is_some_and(|id| {
                state
                    .index
                    .find(id)
                    .is_none_or(|a| a.status != Status::Ready)
            }) {
                return Err(CommandError::Cancelled);
            }
            // A verified restore also updates a label from an older version.
            if let Some(account) = state
                .index
                .accounts
                .iter_mut()
                .find(|a| Some(a.id) == restored)
            {
                if let Some(saved) = client.saved_session(&country) {
                    account.mask = saved.mask();
                }
            }
            state.last_successful_login = self.id.sequence;
            let change = self.state.publish(
                &mut state,
                Arc::new(client),
                country,
                prepared,
                restored.filter(|_| !save_requested),
                warning,
            );
            state.verified_devices = devices.is_some();
            change
        };
        self.state.persist(change).await
    }
}

impl<T: HttpTransport> Drop for Login<'_, T> {
    fn drop(&mut self) {
        let mut state = self.state.inner.lock().unwrap();
        if state.attempt(self.id).is_ok() {
            state.attempt = None;
        }
    }
}

mod local;
pub use local::{RawRoute, Report, Written};

#[cfg(test)]
mod tests;
