//! In-memory browser commands. Each login owns a fresh protocol client. Publish
//! it only after the final exchange and only if the attempt is still current.
mod catalog;
mod transport;

use js_sys::{Function, JSON};
use miio::{Answer, Device, LoginIssue, MiCloudProtocol, RenewalError};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{cell::RefCell, rc::Rc};
use tokio::sync::oneshot;
use transport::BrowserTransport;
use wasm_bindgen::prelude::*;
use Failure::*;

type Client = MiCloudProtocol<BrowserTransport>;
type Result<T> = std::result::Result<T, Failure>;

// Only local error categories can cross the JS boundary.
#[derive(Serialize)]
#[serde(tag = "kind")]
pub enum Failure {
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
    RawBusy,
    RawCloudError { code: i32, rejected: bool },
}

impl From<Failure> for JsValue {
    fn from(value: Failure) -> Self {
        serde_wasm_bindgen::to_value(&value).unwrap_or(JsValue::NULL)
    }
}

// Match desktop JSON semantics, including nulls, nested RPC objects and
// numeric device fields larger than Number.MAX_SAFE_INTEGER.
fn output(value: &impl Serialize) -> Result<JsValue> {
    let text = serde_json::to_string(value).map_err(|_| RequestFailed)?;
    JSON::parse(&text).map_err(|_| RequestFailed)
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq)]
struct AttemptId {
    frontend: u32,
    sequence: u32,
}

#[derive(Deserialize)]
#[serde(
    tag = "command",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
enum Command {
    FrontendReady,
    GetCountries,
    PrepareCatalog,
    CacheSize,
    ClearCache,
    Login {
        attempt: AttemptId,
        email: String,
        password: String,
        country: String,
    },
    LoginQr {
        attempt: AttemptId,
        country: String,
    },
    CancelLogin {
        attempt: AttemptId,
        prompt_id: Option<u32>,
    },
    AnswerChallenge {
        attempt: AttemptId,
        prompt_id: u32,
        answer: Answer,
    },
    Logout {
        attempt: AttemptId,
    },
    SetCountry {
        session_id: u32,
        country: String,
    },
    GetSpec {
        session_id: u32,
        model: String,
        spec_type: Option<String>,
        #[serde(default)]
        refresh: bool,
    },
    InvokeAction {
        session_id: u32,
        invocation: miio::miot::Invocation,
    },
    ReadLanControl {
        session_id: u32,
        target: miio::miot::ReadTarget,
    },
    SetLight {
        session_id: u32,
        change: miio::miot::LightChange,
    },
    SetProperty {
        session_id: u32,
        change: miio::miot::Change,
    },
    GetReadings {
        session_id: u32,
        target: miio::miot::ReadTarget,
        refresh_spec: bool,
    },
    GetDevices {
        session_id: u32,
    },
    GetDevice {
        session_id: u32,
        did: String,
    },
    #[serde(rename = "stop_command")]
    StopWaiting {
        session_id: u32,
        command_id: String,
    },
    CallDevice {
        session_id: u32,
        command_id: Option<String>,
        route: Option<String>,
        raw: miio::RawTarget,
        method: String,
        params: Option<String>,
    },
}

struct Attempt {
    id: AttemptId,
    qr: bool,
    _cancel: oneshot::Sender<()>,
    prompt_id: u32,
    reply: Option<oneshot::Sender<Answer>>,
}

impl Attempt {
    fn take_reply(&mut self, id: u32) -> Result<oneshot::Sender<Answer>> {
        self.reply
            .take_if(|_| self.prompt_id == id)
            .ok_or(StaleChallenge)
    }
}

#[derive(Clone)]
struct Session {
    owner: AttemptId,
    id: u32,
    revision: u32,
    country: String,
    client: Rc<Client>,
}

#[derive(Serialize)]
struct DeviceReply<T> {
    session: serde_json::Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    inventory: Option<miio::InventorySnapshot>,
    result: Result<T>,
}

impl Session {
    fn info(&self) -> serde_json::Value {
        json!({
            "id": self.id,
            "revision": self.revision,
            "country": self.country,
            "account": null,
            "profile": null,
            "warning": false
        })
    }

    fn reply<T: Serialize>(&self, result: Result<T>, inventory: bool) -> Result<JsValue> {
        output(&DeviceReply {
            session: self.info(),
            inventory: inventory.then(|| self.client.inventory_snapshot(&self.country)),
            result,
        })
    }
}

#[derive(Default)]
struct State {
    frontend: u32,
    sequence: u32,
    last_session_id: u32,
    attempt: Option<Attempt>,
    session: Option<Session>,
    verified_devices: bool,
}

impl State {
    fn advance(&mut self, id: AttemptId) -> Result<()> {
        if id.frontend != self.frontend || id.sequence <= self.sequence {
            return Err(Cancelled);
        }
        self.cancel_renewal();
        self.sequence = id.sequence;
        self.attempt = None;
        Ok(())
    }

    fn cancel_renewal(&self) {
        if let Some(session) = &self.session {
            session.client.cancel_renewal();
        }
    }

    fn attempt(&mut self, id: AttemptId) -> Result<&mut Attempt> {
        self.attempt
            .as_mut()
            .filter(|a| a.id == id)
            .ok_or(Cancelled)
    }

    fn session(&self, id: u32) -> Result<&Session> {
        self.session
            .as_ref()
            .filter(|s| s.id == id)
            .ok_or(StaleSession)
    }

    fn publish(
        &mut self,
        owner: AttemptId,
        client: Rc<Client>,
        country: String,
    ) -> Result<JsValue> {
        self.verified_devices = false;
        self.last_session_id += 1;
        let session = self.session.insert(Session {
            owner,
            id: self.last_session_id,
            revision: 0,
            country,
            client,
        });
        output(&session.info())
    }

    fn cancel(&mut self, id: AttemptId, prompt_id: Option<u32>) -> Result<JsValue> {
        if let Some(prompt) = prompt_id {
            self.attempt(id)?.take_reply(prompt)?;
        } else if id.sequence > self.sequence {
            self.advance(id)?;
        } else if id.frontend != self.frontend || id.sequence != self.sequence {
            return Err(Cancelled);
        } else if let Some(session) = self.session.as_ref().filter(|s| s.owner == id) {
            // Publication won the race with cancellation. Reconcile the UI.
            return output(&session.info());
        }
        self.attempt = None;
        Ok(JsValue::NULL)
    }
}

#[wasm_bindgen]
pub struct Browser {
    waits: miio::Waits,
    reads: miio::Waits,
    catalog: miio::miot::Catalog<catalog::IndexedDb>,
    state: RefCell<State>,
}

impl Default for Browser {
    fn default() -> Self {
        Self {
            waits: Default::default(),
            reads: Default::default(),
            catalog: miio::miot::Catalog::new(catalog::IndexedDb),
            state: RefCell::default(),
        }
    }
}

#[wasm_bindgen]
impl Browser {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self::default()
    }

    // Shared borrows let the UI answer or cancel while the login future is pending.
    pub async fn invoke(&self, request: JsValue, prompts: Option<Function>) -> Result<JsValue> {
        let command = serde_wasm_bindgen::from_value(request).map_err(|_| InvalidParams)?;
        match command {
            Command::FrontendReady => {
                let mut state = self.state.borrow_mut();
                state.cancel_renewal();
                state.frontend += 1;
                state.sequence = 0;
                state.attempt = None;
                state.verified_devices = false;
                state.session = None;
                output(&json!({
                    "frontend": state.frontend,
                    "session": null,
                    "accounts": [],
                    "restore": null,
                    "warning": false
                }))
            }
            Command::GetCountries => output(&miio::COUNTRIES),
            Command::PrepareCatalog => {
                self.catalog.prepare(&BrowserTransport).await;
                Ok(JsValue::UNDEFINED)
            }
            Command::CacheSize => output(&self.catalog.size().await.ok_or(RequestFailed)?),
            Command::ClearCache => {
                if !self.catalog.clear().await {
                    return Err(RequestFailed);
                }
                Ok(JsValue::UNDEFINED)
            }
            Command::Login {
                attempt,
                email,
                password,
                country,
            } => {
                self.login(attempt, Some((&email, &password)), country, prompts)
                    .await
            }
            Command::LoginQr { attempt, country } => {
                self.login(attempt, None, country, prompts).await
            }
            Command::CancelLogin { attempt, prompt_id } => {
                self.state.borrow_mut().cancel(attempt, prompt_id)
            }
            Command::AnswerChallenge {
                attempt,
                prompt_id,
                answer,
            } => {
                let reply = self
                    .state
                    .borrow_mut()
                    .attempt(attempt)?
                    .take_reply(prompt_id)?;
                reply.send(answer).map_err(|_| StaleChallenge)?;
                Ok(JsValue::UNDEFINED)
            }
            Command::Logout { attempt } => {
                let mut state = self.state.borrow_mut();
                state.advance(attempt)?;
                state.verified_devices = false;
                state.session = None;
                Ok(JsValue::UNDEFINED)
            }
            Command::SetCountry {
                session_id,
                country,
            } => {
                let mut state = self.state.borrow_mut();
                let session = state.session(session_id)?.clone();
                if !session.client.is_country_supported(&country) {
                    return Err(InvalidCountry);
                }
                state.cancel_renewal();
                if state.attempt.as_ref().is_some_and(|a| a.qr) {
                    state.attempt = None;
                }
                session.client.clear_inventory();
                state.publish(session.owner, session.client, country)
            }
            Command::GetSpec {
                session_id,
                model,
                spec_type,
                refresh,
            } => {
                self.state.borrow().session(session_id)?;
                let spec = self
                    .catalog
                    .inspect(&BrowserTransport, &model, spec_type.as_deref(), refresh)
                    .await;
                self.state.borrow().session(session_id)?;
                output(&spec.map_err(|_| RequestFailed)?)
            }
            Command::InvokeAction {
                session_id,
                invocation,
            } => {
                self.request(
                    session_id,
                    false,
                    async |s| {
                        s.client
                            .invoke_action(&self.catalog, &s.country, &invocation, || {
                                self.current_client(session_id, s)
                            })
                            .await
                    },
                    |_, _| Ok(miio::miot::ActionResult::Renewed),
                )
                .await
            }
            Command::ReadLanControl { session_id, target } => self
                .reads
                .run(
                    session_id.into(),
                    &target.did,
                    self.request(
                        session_id,
                        false,
                        async |s| {
                            s.client
                                .read_lan_control(&self.catalog, &s.country, &target, || {
                                    self.current_client(session_id, s)
                                })
                                .await
                        },
                        |_, _| Ok(miio::miot::LanControl::Renewed),
                    ),
                )
                .await
                .unwrap_or_else(|| {
                    self.state
                        .borrow()
                        .session(session_id)?
                        .reply(Ok(miio::miot::LanControl::Busy), false)
                }),
            Command::SetLight { session_id, change } => {
                self.request(
                    session_id,
                    false,
                    async |s| {
                        s.client
                            .set_light(&self.catalog, &s.country, &change, || {
                                self.current_client(session_id, s)
                            })
                            .await
                    },
                    |_, error| Ok(miio::miot::WriteResult::renewed(error)),
                )
                .await
            }
            Command::SetProperty { session_id, change } => {
                self.request(
                    session_id,
                    false,
                    async |s| {
                        s.client
                            .set_property(&self.catalog, &s.country, &change, || {
                                self.current_client(session_id, s)
                            })
                            .await
                    },
                    |_, error| Ok(miio::miot::WriteResult::renewed(error)),
                )
                .await
            }
            Command::GetReadings {
                session_id,
                target,
                refresh_spec,
            } => self
                .reads
                .run(
                    session_id.into(),
                    &target.did,
                    self.request(
                        session_id,
                        false,
                        async |s| {
                            s.client
                                .read_properties(
                                    &self.catalog,
                                    &s.country,
                                    &target,
                                    refresh_spec,
                                    || self.current_client(session_id, s),
                                )
                                .await
                        },
                        |_, _| Ok(miio::miot::Readings::Renewed),
                    ),
                )
                .await
                .unwrap_or_else(|| {
                    self.state
                        .borrow()
                        .session(session_id)?
                        .reply(Ok(miio::miot::Readings::Busy), false)
                }),
            Command::GetDevices { session_id } => {
                {
                    let mut state = self.state.borrow_mut();
                    state.session(session_id)?;
                    if std::mem::take(&mut state.verified_devices) {
                        return state.session(session_id)?.reply(Ok(()), true);
                    }
                }
                self.request(
                    session_id,
                    true,
                    async |s| s.client.get_devices(None, Some(&s.country)).await.map(drop),
                    |_, _| Ok(()),
                )
                .await
            }
            Command::GetDevice { session_id, did } => {
                self.request(
                    session_id,
                    true,
                    async |s| s.client.get_device(&did, Some(&s.country)).await.map(drop),
                    |_, _| Ok(()),
                )
                .await
            }
            Command::StopWaiting {
                session_id,
                command_id,
            } => {
                self.waits.stop(session_id.into(), &command_id).await;
                Ok(JsValue::NULL)
            }
            Command::CallDevice {
                session_id,
                command_id,
                route,
                raw,
                method,
                params,
            } => {
                let params = params
                    .as_deref()
                    .map(serde_json::from_str)
                    .transpose()
                    .map_err(|_| InvalidParams)?;
                if method.trim().is_empty()
                    || command_id.as_deref() == Some("")
                    || route.is_some_and(|name| name != "Cloud")
                {
                    return Err(InvalidParams);
                }
                let operation = async {
                    self.reads.stop(session_id.into(), &raw.target.did).await;
                    self.request(
                        session_id,
                        false,
                        async |s| {
                            if raw.revision != u64::from(s.revision) {
                                anyhow::bail!(miio::RawFailure::Unavailable);
                            }
                            s.client
                                .call_listed_device(&s.country, &raw, &method, params, || {
                                    self.current_client(session_id, s)
                                })
                                .await
                        },
                        |_, _| Err(CommandInterrupted),
                    )
                    .await
                };
                match command_id {
                    Some(key) => {
                        let before = self.state.borrow().session(session_id)?.client.clone();
                        if let Some(result) =
                            self.waits.run(session_id.into(), &key, operation).await
                        {
                            return result;
                        }
                        let state = self.state.borrow();
                        let current = state.session(session_id)?;
                        if Rc::ptr_eq(&before, &current.client) {
                            Err(Cancelled)
                        } else {
                            current.reply::<()>(Err(CommandInterrupted), true)
                        }
                    }
                    None => operation.await,
                }
            }
        }
    }
}

impl Browser {
    async fn login(
        &self,
        id: AttemptId,
        credentials: Option<(&str, &str)>,
        country: String,
        prompts: Option<Function>,
    ) -> Result<JsValue> {
        self.state.borrow_mut().advance(id)?;
        let mut client = Client::new(BrowserTransport);
        if !client.is_country_supported(&country) {
            return Err(InvalidCountry);
        }
        let (cancel, cancelled) = oneshot::channel();
        self.state.borrow_mut().attempt = Some(Attempt {
            id,
            qr: credentials.is_none(),
            _cancel: cancel,
            prompt_id: 0,
            reply: None,
        });
        let handler = |challenge, reply| {
            let prompt_id = {
                let mut state = self.state.borrow_mut();
                let Ok(attempt) = state.attempt(id) else {
                    return;
                };
                attempt.prompt_id += 1;
                attempt.reply = Some(reply);
                attempt.prompt_id
            };
            // JS may answer immediately. Release the state borrow before notifying it.
            let prompt = output(&json!({ "attempt": id, "id": prompt_id, "challenge": challenge }));
            let delivered = match (&prompts, prompt) {
                (Some(notify), Ok(value)) => notify.call1(&JsValue::NULL, &value).is_ok(),
                _ => false,
            };
            if !delivered {
                let _ = self.state.borrow_mut().cancel(id, Some(prompt_id));
            }
        };
        let authenticate = async {
            if let Some((email, password)) = credentials {
                client
                    .login_with_challenges(email, password, &handler)
                    .await?;
                Ok(None)
            } else {
                let notify = |progress| {
                    let Some(callback) = &prompts else {
                        return false;
                    };
                    output(&progress)
                        .is_ok_and(|value| callback.call1(&JsValue::NULL, &value).is_ok())
                };
                client.login_qr(&country, notify).await.map(Some)
            }
        };
        let result = tokio::select! {
            biased;
            _ = cancelled => return Err(Cancelled),
            result = authenticate => result,
        };
        let mut state = self.state.borrow_mut();
        state.attempt(id)?;
        state.attempt = None;
        let devices = result.map_err(|err| match err.downcast_ref::<LoginIssue>() {
            Some(LoginIssue::InvalidCredentials) => InvalidCredentials,
            Some(LoginIssue::QrExpired) => QrExpired,
            Some(LoginIssue::QrRejected) => QrRejected,
            Some(LoginIssue::VerificationRequired) => VerificationRequired,
            Some(LoginIssue::RateLimited) => RateLimited,
            Some(LoginIssue::TimedOut) => TimedOut,
            Some(LoginIssue::TooManyAnswers) => TooManyAnswers,
            None => LoginFailed,
        })?;
        let info = state.publish(id, Rc::new(client), country)?;
        state.verified_devices = devices.is_some();
        Ok(info)
    }

    fn current_client(&self, id: u32, s: &Session) -> bool {
        self.state
            .borrow()
            .session(id)
            .is_ok_and(|live| Rc::ptr_eq(&live.client, &s.client))
    }

    // Snapshot account and region together. Never repeat a possibly successful write.
    async fn request<R: Serialize>(
        &self,
        id: u32,
        inventory: bool,
        run: impl AsyncFnOnce(&Session) -> anyhow::Result<R>,
        recover: impl FnOnce(&[Device], &anyhow::Error) -> Result<R>,
    ) -> Result<JsValue> {
        let snapshot = self.state.borrow().session(id)?.clone();
        self.state.borrow_mut().verified_devices = false;
        let sequence = self.state.borrow().sequence;
        let result = run(&snapshot).await;
        let error = match result {
            Ok(value) => {
                let state = self.state.borrow();
                let current = state.session(id)?;
                return current.reply(
                    Ok(value),
                    inventory || !Rc::ptr_eq(&snapshot.client, &current.client),
                );
            }
            Err(error) => error,
        };
        let renewal = {
            let state = self.state.borrow();
            let current = state.session(id)?;
            if let Some(outcome) = error.downcast_ref::<miio::RawFailure>() {
                return Err(match outcome {
                    miio::RawFailure::Busy => RawBusy,
                    miio::RawFailure::Unavailable => RawUnavailable,
                    miio::RawFailure::Cloud { code, rejected } => RawCloudError {
                        code: *code,
                        rejected: *rejected,
                    },
                });
            }
            let expired = error
                .downcast_ref::<miio::SessionExpired>()
                .ok_or(RequestFailed)?;
            if state.sequence != sequence || state.attempt.is_some() {
                return Err(StaleSession);
            }
            snapshot
                .client
                .renew(expired, &current.client, &snapshot.country, async |fresh| {
                    let mut state = self.state.borrow_mut();
                    if state.sequence != sequence || state.attempt.is_some() {
                        return false;
                    }
                    let Some(session) = state
                        .session
                        .as_mut()
                        .filter(|s| s.id == id && Rc::ptr_eq(&s.client, &snapshot.client))
                    else {
                        return false;
                    };
                    session.revision += 1;
                    session.client = Rc::new(fresh);
                    true
                })
        };
        let outcome = renewal.await;
        let mut state = self.state.borrow_mut();
        let current = state.session(id)?;
        match outcome {
            Ok(list) => current.reply(recover(&list, &error), true),
            Err(RenewalError::RetryLater) => Err(RequestFailed),
            Err(RenewalError::Superseded) => Err(StaleSession),
            Err(RenewalError::SignIn)
                if state.sequence == sequence && Rc::ptr_eq(&current.client, &snapshot.client) =>
            {
                state.verified_devices = false;
                state.session = None;
                Err(SessionExpired)
            }
            Err(RenewalError::SignIn) => Err(StaleSession),
        }
    }
}
