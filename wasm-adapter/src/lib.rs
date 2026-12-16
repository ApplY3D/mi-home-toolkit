//! In-memory browser commands. Each login owns a fresh protocol client. Publish
//! it only after the final exchange and only if the attempt is still current.
mod transport;

use js_sys::{Function, JSON};
use miio::{Answer, LoginIssue, MiCloudProtocol};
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
    VerificationRequired,
    RateLimited,
    TimedOut,
    TooManyAnswers,
    RequestFailed,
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
    Login {
        attempt: AttemptId,
        email: String,
        password: String,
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
    GetDevices {
        session_id: u32,
    },
    GetDevice {
        session_id: u32,
        did: String,
    },
    CallDevice {
        session_id: u32,
        did: String,
        method: String,
        params: Option<String>,
    },
}

struct Attempt {
    id: AttemptId,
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
    country: String,
    client: Rc<Client>,
}

impl Session {
    fn info(&self) -> Result<JsValue> {
        output(&json!({
            "id": self.id,
            "country": self.country,
            "account": null,
            "warning": false
        }))
    }
}

#[derive(Default)]
struct State {
    frontend: u32,
    sequence: u32,
    revision: u32,
    attempt: Option<Attempt>,
    session: Option<Session>,
}

impl State {
    fn advance(&mut self, id: AttemptId) -> Result<()> {
        if id.frontend != self.frontend || id.sequence <= self.sequence {
            return Err(Cancelled);
        }
        self.sequence = id.sequence;
        self.attempt = None;
        Ok(())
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
        self.revision += 1;
        self.session
            .insert(Session {
                owner,
                id: self.revision,
                country,
                client,
            })
            .info()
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
            return session.info();
        }
        self.attempt = None;
        Ok(JsValue::NULL)
    }
}

#[wasm_bindgen]
#[derive(Default)]
pub struct Browser {
    state: RefCell<State>,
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
                state.frontend += 1;
                state.sequence = 0;
                state.attempt = None;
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
            Command::Login {
                attempt,
                email,
                password,
                country,
            } => {
                self.login(attempt, &email, &password, country, prompts)
                    .await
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
                state.publish(session.owner, session.client, country)
            }
            Command::GetDevices { session_id } => {
                self.request(session_id, async |s| {
                    s.client.get_devices(None, Some(&s.country)).await
                })
                .await
            }
            Command::GetDevice { session_id, did } => {
                self.request(session_id, async |s| {
                    s.client.get_device(&did, Some(&s.country)).await
                })
                .await
            }
            Command::CallDevice {
                session_id,
                did,
                method,
                params,
            } => {
                let params = params
                    .as_deref()
                    .map(serde_json::from_str)
                    .transpose()
                    .map_err(|_| InvalidParams)?;
                self.request(session_id, async |s| {
                    s.client
                        .call_device(&did, &method, params, Some(&s.country))
                        .await
                })
                .await
            }
        }
    }
}

impl Browser {
    async fn login(
        &self,
        id: AttemptId,
        email: &str,
        password: &str,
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
        let result = tokio::select! {
            biased;
            _ = cancelled => return Err(Cancelled),
            result = client.login_with_challenges(email, password, &handler) => result,
        };
        let mut state = self.state.borrow_mut();
        state.attempt(id)?;
        state.attempt = None;
        result.map_err(|err| match err.downcast_ref::<LoginIssue>() {
            Some(LoginIssue::VerificationRequired) => VerificationRequired,
            Some(LoginIssue::RateLimited) => RateLimited,
            Some(LoginIssue::TimedOut) => TimedOut,
            Some(LoginIssue::TooManyAnswers) => TooManyAnswers,
            None => LoginFailed,
        })?;
        state.publish(id, Rc::new(client), country)
    }

    // Snapshot account and region together. Never repeat a possibly successful write.
    async fn request<R: Serialize>(
        &self,
        id: u32,
        run: impl AsyncFnOnce(&Session) -> anyhow::Result<R>,
    ) -> Result<JsValue> {
        let snapshot = self.state.borrow().session(id)?.clone();
        let result = run(&snapshot).await;
        let mut state = self.state.borrow_mut();
        state.session(id)?;
        match result {
            Ok(value) => output(&value),
            Err(err) if err.is::<miio::SessionExpired>() => {
                state.session = None;
                Err(SessionExpired)
            }
            Err(_) => Err(RequestFailed),
        }
    }
}
