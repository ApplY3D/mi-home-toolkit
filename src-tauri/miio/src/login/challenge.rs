use super::{Login, LoginIssue};
use crate::HttpTransport;
use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::time::Duration;
use tokio::sync::oneshot;
use tokio::time::timeout;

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

pub(super) type Handler<'a> = dyn Fn(Challenge, oneshot::Sender<Answer>) + Sync + 'a;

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
        timeout(Duration::from_secs(180), answer)
            .await
            .map_err(|_| LoginIssue::TimedOut)?
            .context(cancelled)
    }
}
