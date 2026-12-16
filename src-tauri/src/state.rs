use crate::accounts::{Backend, Prepared, Storage, Write};
use miio::accounts::{Account, AccountStore, Index, Status};
use miio::{
    Answer, Challenge, Device, HttpTransport, LoginIssue, MiCloudProtocol, ReqwestTransport,
    SessionExpired,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::{Arc, Mutex};
use tokio::sync::oneshot;
use uuid::Uuid;

/// Only these categories cross IPC. In particular, never serialize an anyhow
/// chain, a Xiaomi response or a transport error.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind")]
pub enum CommandError {
    Cancelled,
    StaleChallenge,
    StaleSession,
    SessionExpired,
    InvalidCountry,
    InvalidParams,
    LoginFailed,
    VerificationRequired,
    RateLimited,
    TimedOut,
    TooManyAnswers,
    RequestFailed,
    StorageUnavailable,
    RestoreFailed,
}

impl CommandError {
    fn login(error: anyhow::Error) -> Self {
        match error.downcast_ref::<LoginIssue>() {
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

struct Attempt {
    id: AttemptId,
    restoring: Option<Uuid>,
    // Replacing or removing the attempt drops both senders. Even a login
    // blocked on HTTP will wake without waiting for its next challenge.
    _cancel: oneshot::Sender<()>,
    prompt_id: u64,
    reply: Option<oneshot::Sender<Answer>>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct SessionInfo {
    id: u64,
    country: String,
    account: Option<Uuid>,
    warning: bool,
}

#[derive(Serialize)]
pub struct Startup {
    frontend: u64,
    session: Option<SessionInfo>,
    accounts: Vec<Account>,
    restore: Option<Uuid>,
    warning: bool,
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
    // country gives it a new revision, but keeps the original login order.
    last_successful_login: u64,
    revision: u64,
    session: Option<Session<T>>,
    // Use the verification result exactly once, for this session's initial list.
    verified_devices: Option<Vec<Device>>,
    index: Index,
    writable: bool,
}

impl<T: HttpTransport> Inner<T> {
    fn advance(&mut self, id: AttemptId) -> Result<()> {
        if id.frontend != self.frontend || id.sequence <= self.sequence {
            return Err(CommandError::Cancelled);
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
    ) -> SessionInfo {
        self.verified_devices = None;
        self.revision += 1;
        let info = SessionInfo {
            id: self.revision,
            country,
            account: self.index.selected,
            warning,
        };
        self.session = Some(Session {
            client,
            info: info.clone(),
        });
        info
    }
}

pub struct AppState<T: HttpTransport = ReqwestTransport> {
    transport: T,
    inner: Arc<Mutex<Inner<T>>>,
    storage: Storage,
}

impl<T: HttpTransport + Clone + 'static> AppState<T> {
    pub async fn new(transport: T, store: Arc<dyn Backend>) -> Self {
        let storage = Storage::new(store);
        let index = storage.read_index().await;
        Self {
            storage,
            transport,
            inner: Arc::new(Mutex::new(Inner {
                frontend: 0,
                sequence: 0,
                attempt: None,
                last_successful_login: 0,
                revision: 0,
                session: None,
                verified_devices: None,
                writable: index.is_ok(),
                index: index.unwrap_or_default(),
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
        Ok(Startup {
            frontend,
            session: state.session.as_ref().map(|s| s.info.clone()),
            accounts: state.index.accounts.clone(),
            restore: if frontend == 1 && state.session.is_none() {
                state.index.selected.take()
            } else {
                None
            },
            warning: !state.writable,
        })
    }

    fn reload(&self) -> u64 {
        let mut state = self.inner.lock().unwrap();
        state.frontend += 1;
        state.sequence = 0;
        state.last_successful_login = 0;
        state.attempt = None;
        if let Some(session) = state.session.take() {
            state.publish(session.client, session.info.country, session.info.warning);
        }
        state.frontend
    }

    pub fn saved_accounts(&self) -> Vec<Account> {
        self.inner.lock().unwrap().index.accounts.clone()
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
        }
        state.session = None;
        state.verified_devices = None;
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
        restoring: Option<Uuid>,
    ) -> Result<(Login<'_, T>, oneshot::Receiver<()>)> {
        let (cancel, cancelled) = oneshot::channel();
        let mut state = self.inner.lock().unwrap();
        state.advance(id)?;
        state.attempt = Some(Attempt {
            id,
            restoring,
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
        let (login, cancelled) = self.begin(id, None)?;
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

    async fn prepare(&self, client: &MiCloudProtocol<T>, country: &str) -> Option<Prepared> {
        let accounts = {
            let state = self.inner.lock().unwrap();
            if !state.writable {
                return None;
            }
            state.index.accounts.clone()
        };
        self.storage
            .prepare(client.saved_session(country)?, accounts)
            .await
    }

    pub async fn restore(&self, id: AttemptId, account_id: Uuid) -> Result<SessionInfo> {
        let (login, mut cancelled) = self.begin(id, Some(account_id))?;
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
        let mut devices = None;
        let verify = async {
            let saved = self
                .storage
                .load(account)
                .await
                .map_err(|_| CommandError::StorageUnavailable)?;
            let client = MiCloudProtocol::from_saved_session(self.transport.clone(), saved)
                .ok_or(CommandError::StorageUnavailable)?;
            // An empty list is a valid response. Never use a device RPC to probe a session.
            match client.get_devices(None, Some(&country)).await {
                Ok(list) => {
                    devices = Some(list);
                    Ok(client)
                }
                Err(error) if error.is::<SessionExpired>() => {
                    let write = {
                        let mut state = self.inner.lock().unwrap();
                        state.attempt(id)?;
                        self.expire(&mut state, account_id)
                    };
                    let _ = written(write).await;
                    Err(CommandError::SessionExpired)
                }
                Err(_) => Err(CommandError::RestoreFailed),
            }
        };
        let client = tokio::select! {
            biased;
            _ = cancelled => return Err(CommandError::Cancelled),
            result = verify => result,
        };
        login
            .finish(client.map(|client| (client, None)), country, false, devices)
            .await
    }

    pub async fn forget(&self, id: AttemptId, account_id: Uuid) -> Result<Vec<Account>> {
        let write = {
            let mut state = self.inner.lock().unwrap();
            state.advance(id)?;
            let account = state
                .index
                .accounts
                .iter_mut()
                .find(|a| a.id == account_id)
                .ok_or(CommandError::StorageUnavailable)?;
            account.status = Status::Removing;
            // Disarm before deletion, including when the keyring denies access.
            if state.index.selected == Some(account_id) {
                state.index.selected = None;
                if let Some(session) = &mut state.session {
                    session.info.account = None;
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
            state.verified_devices = None;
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
        let snapshot = self.inner.lock().unwrap().session(id)?.clone();
        if !snapshot.client.is_country_supported(&country) {
            return Err(CommandError::InvalidCountry);
        }
        let prepared = if snapshot.info.account.is_some() {
            self.prepare(&snapshot.client, &country).await
        } else {
            None
        };
        let change = {
            let mut state = self.inner.lock().unwrap();
            if state.session(id)?.info.account != snapshot.info.account {
                return Err(CommandError::StaleSession);
            }
            if state
                .attempt
                .as_ref()
                .is_some_and(|a| a.restoring.is_some())
            {
                state.attempt = None;
            }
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
        let previous = state.index.selected;
        state.index.selected = prepared.as_ref().map(Prepared::id).or(restored);
        let obsolete = prepared.as_ref().and_then(Prepared::previous);
        let write =
            (previous.is_some() || state.index.selected.is_some()).then(|| self.commit(prepared));
        let info = state.publish(client, country, warning || !state.writable);
        Change {
            info,
            write,
            obsolete,
        }
    }

    fn commit(&self, prepared: Option<Prepared>) -> Write {
        let inner = self.inner.clone();
        self.storage.commit(move |store| {
            // Only this write sees its staged credential. A later queued
            // logout or login can never copy a failed addition into its list.
            let mut index = inner.lock().unwrap().index.clone();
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
                    if let Some(session) = &mut state.session {
                        session.info.account = None;
                        session.info.warning = true;
                    }
                }
                // A failed write drops the uninstalled key regardless of
                // session revision, logout or cancellation of the IPC future.
            }
            result
        })
    }

    async fn persist(&self, change: Change) -> Result<SessionInfo> {
        let Some(write) = change.write else {
            return Ok(change.info);
        };
        let failed = match (written(write).await, change.obsolete) {
            (Err(_), _) => true,
            (Ok(()), Some(old)) => self.remove(old).await.is_err(),
            (Ok(()), None) => false,
        };
        let mut state = self.inner.lock().unwrap();
        let current = state
            .session
            .as_mut()
            .filter(|s| s.info.id == change.info.id)
            .ok_or(CommandError::StaleSession)?;
        current.info.warning |= failed;
        Ok(current.info.clone())
    }

    pub async fn get_devices(&self, id: u64) -> Result<Vec<Device>> {
        {
            let mut state = self.inner.lock().unwrap();
            state.session(id)?;
            if let Some(devices) = state.verified_devices.take() {
                return Ok(devices);
            }
        }
        self.request(id, async |s| {
            s.client.get_devices(None, Some(&s.info.country)).await
        })
        .await
    }

    pub async fn get_device(&self, id: u64, did: &str) -> Result<Vec<Device>> {
        self.request(id, async |s| {
            s.client.get_device(did, Some(&s.info.country)).await
        })
        .await
    }

    pub async fn call_device(
        &self,
        id: u64,
        did: &str,
        method: &str,
        params: Option<&str>,
    ) -> Result<Value> {
        let params = params
            .map(serde_json::from_str)
            .transpose()
            .map_err(|_| CommandError::InvalidParams)?;
        self.request(id, async |s| {
            s.client
                .call_device(did, method, params, Some(&s.info.country))
                .await
        })
        .await
    }

    /// Take the client and region together. Never hold the state mutex while
    /// waiting for the network, and never retry a possibly non-idempotent RPC.
    async fn request<R>(
        &self,
        id: u64,
        run: impl AsyncFnOnce(&Session<T>) -> anyhow::Result<R>,
    ) -> Result<R> {
        let snapshot = {
            let mut state = self.inner.lock().unwrap();
            let session = state.session(id)?.clone();
            state.verified_devices = None;
            session
        };
        let result = run(&snapshot).await;
        let expired = {
            let mut state = self.inner.lock().unwrap();
            let account = state.session(id)?.info.account;
            match result {
                Err(error) if error.is::<SessionExpired>() => {
                    state.session = None;
                    account.map(|id| self.expire(&mut state, id))
                }
                Err(_) => return Err(CommandError::RequestFailed),
                Ok(value) => return Ok(value),
            }
        };
        if let Some(write) = expired {
            let _ = written(write).await;
        }
        Err(CommandError::SessionExpired)
    }
}

struct Change {
    info: SessionInfo,
    write: Option<Write>,
    obsolete: Option<Uuid>,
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
        remember: bool,
        devices: Option<Vec<Device>>,
    ) -> Result<SessionInfo>
    where
        T: Clone + 'static,
    {
        // Cancellation can race even a successful final HTTP or keyring response.
        let change = {
            let mut state = self.state.inner.lock().unwrap();
            let restored = state.attempt(self.id)?.restoring;
            state.attempt = None;
            let (client, prepared) = result?;
            let warning = remember && prepared.is_none();
            if restored.is_some_and(|id| {
                state
                    .index
                    .find(id)
                    .is_none_or(|a| a.status != Status::Ready)
            }) {
                return Err(CommandError::Cancelled);
            }
            state.last_successful_login = self.id.sequence;
            let change = self.state.publish(
                &mut state,
                Arc::new(client),
                country,
                prepared,
                restored,
                warning,
            );
            state.verified_devices = devices;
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

#[cfg(test)]
mod tests;
