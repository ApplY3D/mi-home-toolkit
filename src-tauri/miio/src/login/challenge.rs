use super::{Login, LoginIssue};
use crate::HttpTransport;
use anyhow::{Context, Result};
#[cfg(target_arch = "wasm32")]
use gloo_timers::future::sleep;
use serde::{Deserialize, Serialize};
use std::time::Duration;
use tokio::sync::oneshot;
#[cfg(not(target_arch = "wasm32"))]
use tokio::time::sleep;

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq, Debug)]
pub enum Delivery {
    Sms,
    Email,
}

#[derive(Serialize)]
#[serde(tag = "kind")]
pub enum Challenge {
    Captcha {
        image: String,
    },
    ChooseDelivery {
        options: Vec<Delivery>,
        default: Option<Delivery>,
    },
    Verification {
        channel: Delivery,
        retry: bool,
    },
}

#[derive(Deserialize)]
#[serde(tag = "kind")]
pub enum Answer {
    Refresh,
    Select { channel: Delivery },
    Submit { code: String },
}

#[cfg(not(target_arch = "wasm32"))]
pub(super) type Handler<'a> = dyn Fn(Challenge, oneshot::Sender<Answer>) + Sync + 'a;
#[cfg(target_arch = "wasm32")]
pub(super) type Handler<'a> = dyn Fn(Challenge, oneshot::Sender<Answer>) + 'a;

impl<T: HttpTransport> Login<'_, T> {
    pub(super) async fn ask(&self, challenge: Challenge) -> Result<Answer> {
        let (missing, cancelled) = match challenge {
            Challenge::Captcha { .. } => (
                "Captcha required but no captcha handler is configured",
                "Captcha cancelled by user",
            ),
            _ => (
                "2FA required but no handler is configured",
                "2FA cancelled by user",
            ),
        };
        let handler = self.handler.context(missing)?;
        // This sender can only answer this prompt. Dropping it cancels the wait.
        let (reply, answer) = oneshot::channel();
        handler(challenge, reply);
        // As with tokio::time::timeout, prefer a ready answer at the deadline.
        tokio::select! {
            biased;
            result = answer => result.context(cancelled),
            _ = sleep(Duration::from_secs(180)) => Err(LoginIssue::TimedOut.into()),
        }
    }
}
