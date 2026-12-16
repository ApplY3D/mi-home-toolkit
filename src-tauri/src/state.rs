use miio::{
    Answer, Challenge, Device, HttpTransport, LoginIssue, MiCloudProtocol, ReqwestTransport,
    SessionExpired,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::{Arc, Mutex};
use tokio::sync::oneshot;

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
}

#[derive(Serialize)]
pub struct Startup {
    frontend: u64,
    session: Option<SessionInfo>,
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

    fn publish(&mut self, client: Arc<MiCloudProtocol<T>>, country: String) -> SessionInfo {
        self.revision += 1;
        let info = SessionInfo {
            id: self.revision,
            country,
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
    inner: Mutex<Inner<T>>,
}

impl<T: HttpTransport + Clone> AppState<T> {
    pub fn new(transport: T) -> Self {
        Self {
            transport,
            inner: Mutex::new(Inner {
                frontend: 0,
                sequence: 0,
                attempt: None,
                last_successful_login: 0,
                revision: 0,
                session: None,
            }),
        }
    }

    /// A reload replaces the only webview. Invalidate its queued commands
    /// and prompt replies, retaining any already authenticated account.
    pub fn frontend_ready(&self) -> Startup {
        let mut state = self.inner.lock().unwrap();
        state.frontend += 1;
        state.sequence = 0;
        state.last_successful_login = 0;
        state.attempt = None;
        let session = state
            .session
            .take()
            .map(|s| state.publish(s.client, s.info.country));
        Startup {
            frontend: state.frontend,
            session,
        }
    }

    pub fn logout(&self, id: AttemptId) -> Result<()> {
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
        Ok(())
    }

    pub fn cancel(&self, id: AttemptId, prompt_id: Option<u64>) -> Result<Option<SessionInfo>> {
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

    pub async fn login(
        &self,
        id: AttemptId,
        email: &str,
        password: &str,
        country: String,
        notify: impl Fn(Prompt) -> bool + Sync,
    ) -> Result<SessionInfo> {
        let (cancel, cancelled) = oneshot::channel();
        {
            let mut state = self.inner.lock().unwrap();
            state.advance(id)?;
            state.attempt = Some(Attempt {
                id,
                _cancel: cancel,
                prompt_id: 0,
                reply: None,
            });
        }
        let login = Login { state: self, id };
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
        let result = tokio::select! {
            biased;
            _ = cancelled => return Err(CommandError::Cancelled),
            result = client.login_with_challenges(email, password, &handler) => result,
        };
        login.finish(result.map(|()| client), country)
    }

    pub fn set_country(&self, id: u64, country: String) -> Result<SessionInfo> {
        let mut state = self.inner.lock().unwrap();
        let client = &state.session(id)?.client;
        if !client.is_country_supported(&country) {
            return Err(CommandError::InvalidCountry);
        }
        let client = Arc::clone(client);
        Ok(state.publish(client, country))
    }

    pub async fn get_devices(&self, id: u64) -> Result<Vec<Device>> {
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
        let snapshot = self.inner.lock().unwrap().session(id)?.clone();
        let result = run(&snapshot).await;
        let mut state = self.inner.lock().unwrap();
        state.session(id)?;
        match result {
            Err(error) if error.is::<SessionExpired>() => {
                state.session = None;
                Err(CommandError::SessionExpired)
            }
            Err(_) => Err(CommandError::RequestFailed),
            Ok(value) => Ok(value),
        }
    }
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

    fn finish(
        &self,
        result: anyhow::Result<MiCloudProtocol<T>>,
        country: String,
    ) -> Result<SessionInfo> {
        // Cancellation can race even a successful final HTTP response.
        let mut state = self.state.inner.lock().unwrap();
        state.attempt(self.id)?;
        state.attempt = None;
        let client = result.map_err(CommandError::login)?;
        state.last_successful_login = self.id.sequence;
        Ok(state.publish(Arc::new(client), country))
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
