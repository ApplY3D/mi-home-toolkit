//! Requests signed with the same expired credentials share the exchange and
//! verification result. Replacing the client also replaces its renewal state.
use crate::{Device, HttpTransport, MiCloudProtocol, SessionExpired, TransportError};
use std::{
    future::Future,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::{oneshot, watch};
use web_time::Instant;
use RenewalError::*;

const COOLDOWN: Duration = Duration::from_secs(30);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RenewalError {
    SignIn,
    RetryLater,
    Superseded,
}

type Outcome = Result<Arc<Vec<Device>>, RenewalError>;
type Completion = Option<(Outcome, Instant)>;

enum Registration {
    Lead(watch::Sender<Completion>, oneshot::Receiver<()>),
    Join(watch::Receiver<Completion>),
    Reject(RenewalError),
}

struct Flight {
    country: String,
    result: watch::Receiver<Completion>,
    cancel: oneshot::Sender<()>,
}

#[derive(Default)]
pub(super) struct Renewal {
    flight: Mutex<Option<Flight>>,
    verified_at: Option<Instant>,
}

impl Renewal {
    fn register(&self, country: &str, current: bool) -> Registration {
        let mut slot = self.flight.lock().unwrap();
        if let Some(active) = &*slot {
            match &*active.result.borrow() {
                Some((Err(RetryLater), finished)) => {
                    if finished.elapsed() < COOLDOWN {
                        return Registration::Reject(RetryLater);
                    }
                }
                Some((Err(Superseded), _)) => {}
                None if active.cancel.is_closed() => {}
                _ if active.country != country => return Registration::Reject(Superseded),
                _ => return Registration::Join(active.result.clone()),
            }
        }
        // A late expiry can reuse a verified list but never start a new
        // exchange with an obsolete pair, even if its leader was dropped.
        if !current {
            return Registration::Reject(Superseded);
        }
        let (send, result) = watch::channel(None);
        let (cancel, cancelled) = oneshot::channel();
        *slot = Some(Flight {
            country: country.into(),
            result,
            cancel,
        });
        Registration::Lead(send, cancelled)
    }
}

impl<T: HttpTransport> MiCloudProtocol<T> {
    pub fn can_renew(&self) -> bool {
        self.session
            .as_ref()
            .is_some_and(|s| s.pass_token.is_some())
    }

    /// Drop pending HTTP and protected-store futures when their owner changes.
    /// A publisher must still check ownership before committing its result.
    pub fn cancel_renewal(&self) {
        let mut slot = self.renewal.flight.lock().unwrap();
        // A transient failure carries no inventory or credentials. Keep its
        // deadline when the same client moves to another region or reloads.
        if let Some(flight) = &*slot {
            if matches!(&*flight.result.borrow(), Some((Err(RetryLater), _))) {
                return;
            }
        }
        *slot = None;
    }
}

impl<T: HttpTransport + Clone> MiCloudProtocol<T> {
    /// Verify a private restore candidate. An empty inventory is valid. The
    /// boolean tells protected storage whether the credential needs replacing.
    pub async fn verify_saved(&mut self) -> Result<(Vec<Device>, bool), RenewalError> {
        let error = match self.get_devices(None, None).await {
            Ok(list) => return Ok((list, false)),
            Err(error) => error,
        };
        if !error.is::<SessionExpired>() {
            return Err(RetryLater);
        }
        let (fresh, devices) = self.replacement(&self.country).await?;
        *self = fresh;
        Ok((devices, true))
    }

    async fn replacement(&self, country: &str) -> Result<(Self, Vec<Device>), RenewalError> {
        let old = self.session.as_ref().ok_or(SignIn)?;
        if self
            .renewal
            .verified_at
            .is_some_and(|t| t.elapsed() < COOLDOWN)
        {
            // A newly verified pair already rejected again needs user intervention.
            return Err(SignIn);
        }
        let session = self.renew_session(old).await.map_err(|e| {
            if e.is::<TransportError>() {
                RetryLater
            } else {
                SignIn
            }
        })?;
        let (mut fresh, devices) = self.verify_session(session, country).await.map_err(|e| {
            if e.is::<SessionExpired>() {
                SignIn
            } else {
                RetryLater
            }
        })?;
        fresh.renewal.verified_at = Some(Instant::now());
        Ok((fresh, devices))
    }

    // Verify a new pair in isolation. A failed read must leave the previous
    // session untouched and must never silently try a different credential.
    pub(super) async fn verify_session(
        &self,
        session: crate::Session,
        country: &str,
    ) -> anyhow::Result<(Self, Vec<Device>)> {
        let fresh = Self {
            transport: self.transport.clone(),
            session: Some(session),
            renewal: Renewal::default(),
            inventory: Default::default(),
            country: country.to_owned(),
            user_agent: self.user_agent.clone(),
            client_id: self.client_id.clone(),
            locale: self.locale,
        };
        let devices = fresh.get_devices(None, None).await?;
        Ok((fresh, devices))
    }

    /// Register or join synchronously while the caller still owns the session.
    /// `self` signed the failed request. Only `current` may start an exchange.
    /// The returned future does all I/O after the caller releases its lock.
    pub fn renew<'a>(
        &'a self,
        _: &SessionExpired,
        current: &Self,
        country: &'a str,
        publish: impl AsyncFnOnce(Self) -> bool + 'a,
    ) -> impl Future<Output = Outcome> + 'a {
        let registration = self.renewal.register(country, std::ptr::eq(self, current));
        async move {
            let (send, mut cancelled) = match registration {
                Registration::Reject(error) => return Err(error),
                Registration::Join(mut result) => {
                    result.changed().await.map_err(|_| RetryLater)?;
                    return result.borrow().clone().ok_or(RetryLater)?.0;
                }
                Registration::Lead(send, cancelled) => (send, cancelled),
            };
            let attempt = async {
                let (fresh, devices) = self.replacement(country).await?;
                if !publish(fresh).await {
                    return Err(Superseded);
                }
                Ok(Arc::new(devices))
            };
            let outcome = tokio::select! {
                biased;
                _ = &mut cancelled => Err(Superseded),
                result = attempt => result,
            };
            let _ = send.send(Some((outcome.clone(), Instant::now())));
            outcome
        }
    }
}
