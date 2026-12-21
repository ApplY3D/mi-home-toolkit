//! The phone opens loginUrl. Only this attempt ever sees the long-poll key.
//! See tests/e2e_login_qr.rs for sources and a synthetic wire example.
use super::{
    account_id, account_url, cookie, field, json, login_codes, signing_key, timestamp, Identity,
    Login, LoginIssue, STS,
};
use crate::{
    CookieJar, Device, HttpRequest, HttpResponse, HttpTransport, MiCloudProtocol, Session,
    TransportError, BASE64,
};
use anyhow::{anyhow, ensure, Context, Result};
use base64::Engine;
#[cfg(target_arch = "wasm32")]
use gloo_timers::future::sleep;
use qrcode::{render::svg, QrCode};
use serde::Serialize;
use serde_json::Value;
use std::time::Duration;
#[cfg(not(target_arch = "wasm32"))]
use tokio::time::{sleep, Instant};
use url::Url;
#[cfg(target_arch = "wasm32")]
use web_time::Instant;

#[derive(Serialize)]
#[serde(tag = "kind")]
pub enum QrProgress {
    Scan { image: String },
    Verifying,
}

struct Ticket {
    image: String,
    poll: Url,
    lifetime: Duration,
    interval: Duration,
}

fn endpoint(data: &Value, key: &str, path: &str) -> Result<Url> {
    let raw = field(data, key).context("Missing QR URL")?;
    let url = Url::parse(raw).map_err(|_| anyhow!("Invalid QR URL"))?;
    ensure!(
        raw.len() <= 1024
            && url.as_str() == raw
            && url.scheme() == "https"
            && url.username().is_empty()
            && url.password().is_none()
            && url.port().is_none()
            && url.fragment().is_none()
            && url.path() == path,
        "Unexpected QR destination"
    );
    Ok(url)
}

fn unique(url: &Url, key: &str) -> Result<String> {
    let mut values = url.query_pairs().filter(|(name, _)| name == key);
    let (_, value) = values.next().context("Missing QR parameter")?;
    ensure!(
        !value.trim().is_empty() && values.next().is_none(),
        "Invalid QR parameter"
    );
    Ok(value.into_owned())
}

fn seconds(data: &Value, key: &str, default: u64) -> Result<u64> {
    let value = &data[key];
    if value.is_null() {
        return Ok(default);
    }
    value
        .as_u64()
        .or_else(|| value.as_str()?.parse().ok())
        .context("Invalid QR timing")
}

// Xiaomi chooses the login data centre independently of the device server.
// Only one short ASCII label may vary between the two fixed host suffixes.
fn valid_data_centre(label: &str) -> bool {
    let mut bytes = label.bytes();
    label.len() <= 16
        && bytes.next().is_some_and(|b| b.is_ascii_lowercase())
        && bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
}

impl Ticket {
    fn parse(data: &Value) -> Result<Self> {
        let lifetime = seconds(data, "timeout", 120)?.min(300);
        ensure!(lifetime > 0, LoginIssue::QrExpired);
        let interval = seconds(data, "timeInterval", 3)?.clamp(2, 30);
        let scan = endpoint(data, "loginUrl", "/longPolling/login")?;
        let poll = endpoint(data, "lp", "/lp/s")?;
        let dc = scan
            .host_str()
            .and_then(|host| host.strip_suffix(".account.xiaomi.com"))
            .context("Invalid QR host")?;
        ensure!(
            valid_data_centre(dc)
                && poll
                    .host_str()
                    .and_then(|h| h.strip_suffix(".lp.account.xiaomi.com"))
                    == Some(dc)
                && unique(&scan, "sid")? == "xiaomiio"
                && scan
                    .query_pairs()
                    .all(|(name, _)| matches!(name.as_ref(), "ticket" | "dc" | "sid" | "ts"))
                && poll.query_pairs().all(|(name, _)| name == "k"),
            "Unexpected QR ticket"
        );
        unique(&scan, "ticket")?;
        unique(&poll, "k")?;
        if scan.query_pairs().any(|(name, _)| name == "dc") {
            ensure!(unique(&scan, "dc")? == dc, "Mismatched QR region");
        }
        // Ignore Xiaomi's remote image URL. Render only modules and fixed
        // colors, so no server text, markup or links reach the webview.
        let code = QrCode::new(scan.as_str()).map_err(|_| anyhow!("Invalid QR code"))?;
        let svg = code.render::<svg::Color>().build();
        Ok(Self {
            image: format!("data:image/svg+xml;base64,{}", BASE64.encode(svg)),
            poll,
            lifetime: Duration::from_secs(lifetime),
            interval: Duration::from_secs(interval),
        })
    }
}

// The reference clients do not establish numeric QR denial/expiry codes.
// Reject unknown errors even alongside plausible credentials.
fn checked_data(response: &HttpResponse) -> Result<Value> {
    ensure!(response.status != 410, LoginIssue::QrExpired);
    ensure!(response.status != 403, LoginIssue::QrRejected);
    let data = json(response, "QR sign-in")?;
    ensure!(data.is_object(), "Invalid QR response");
    ensure!(
        data.get("securityStatus").is_none_or(|v| v == 0)
            && data["code"] != login_codes::NEED_VERIFICATION
            && ["notificationUrl", "captchaUrl", "captchaURL"]
                .iter()
                .all(|&key| data[key].is_null() || data[key] == ""),
        LoginIssue::VerificationRequired
    );
    ensure!(
        data.get("sid").is_none_or(|v| v == "xiaomiio"),
        "Unexpected QR service"
    );
    ensure!(data["status"] != "expired", LoginIssue::QrExpired);
    ensure!(
        data.get("code").is_none_or(|v| v == 0)
            && data.get("result").is_none_or(|v| v == "ok")
            && data
                .get("status")
                .is_none_or(|v| matches!(v.as_str(), Some("ok" | "pending" | "waiting"))),
        LoginIssue::QrRejected
    );
    Ok(data)
}

impl<T: HttpTransport> Login<'_, T> {
    async fn issue(&self) -> Result<Ticket> {
        let request = HttpRequest::get("https://account.xiaomi.com/longPolling/loginUrl")
            .query("_qrsize", "480")
            .query("qs", "?sid=xiaomiio&_json=true")
            .query("callback", STS)
            .query("_hasLogo", "false")
            .query("sid", "xiaomiio")
            .query("serviceParam", "")
            .query("_locale", "en_US")
            .query("_dc", timestamp()?);
        let response = self.send(request, "QR issuance").await?;
        Ticket::parse(&checked_data(&response)?)
    }

    async fn poll(&self, url: &Url, interval: Duration) -> Result<(Value, HttpResponse)> {
        let mut retries = 0;
        loop {
            let request = HttpRequest::get(url.as_str()).query("_", timestamp()?);
            let started = Instant::now();
            let mut delay = interval;
            match self.send(request, "QR confirmation").await {
                Ok(response) => {
                    let data = checked_data(&response)?;
                    if data["status"] != "pending" && data["status"] != "waiting" {
                        return Ok((data, response));
                    }
                    ensure!(
                        ["userId", "ssecurity", "passToken", "location"]
                            .iter()
                            .all(|&key| data[key].is_null()),
                        "Conflicting QR status"
                    );
                    retries = 0;
                }
                // A full long poll has already waited out the interval. Keep
                // rapid timeouts spaced apart without leaving a gap after it.
                Err(e) if matches!(e.downcast_ref(), Some(TransportError::Timeout)) => {
                    delay = interval.saturating_sub(started.elapsed());
                }
                Err(e)
                    if retries < 2
                        && (matches!(
                            e.downcast_ref(),
                            Some(TransportError::Connection | TransportError::Request)
                        ) || matches!(
                            e.downcast_ref(),
                            Some(super::UnavailableStatus(_, 408 | 502..=504))
                        )) =>
                {
                    retries += 1;
                }
                Err(e) => return Err(e),
            }
            if !delay.is_zero() {
                sleep(delay).await;
            }
        }
    }

    async fn qr_session(&self, notify: impl Fn(QrProgress) -> bool) -> Result<Session> {
        let ticket = self.issue().await?;
        let start = Instant::now();
        ensure!(
            notify(QrProgress::Scan {
                image: ticket.image
            }),
            "QR display unavailable"
        );
        // Keep exactly one poll open from presentation until approval. The
        // deadline also drops an in-flight HTTP request or a retry delay.
        let (data, response) = tokio::select! {
            biased;
            _ = sleep(ticket.lifetime) => return Err(LoginIssue::QrExpired.into()),
            result = self.poll(&ticket.poll, ticket.interval) => result?,
        };
        ensure!(start.elapsed() < ticket.lifetime, LoginIssue::QrExpired);
        ensure!(!data["userId"].is_null(), "Missing QR account");
        let id = account_id(&data, &self.jar.cookie_header(&ticket.poll))?;
        let account = self.jar.cookie_header(&account_url("/pass/serviceLogin")?);
        ensure!(
            cookie(&account, "userId")?.is_none_or(|v| v == id)
                && cookie(&account, "deviceId")? == Some(self.client.client_id.as_str())
                && data
                    .get("deviceId")
                    .is_none_or(|v| v == &self.client.client_id),
            "QR identity mismatch"
        );
        let key = signing_key(&data)?;
        let location = field(&data, "location").context("Missing QR callback")?;
        self.renewal_cookies.store_response(&ticket.poll, &response);
        ensure!(notify(QrProgress::Verifying), "QR display unavailable");
        self.exchange_token(location, id, key, &data).await
    }
}

impl<T: HttpTransport + Clone> MiCloudProtocol<T> {
    /// Return the verified initial inventory. Dropping the future cancels
    /// sign-in without changing the active session.
    pub async fn login_qr(
        &mut self,
        country: &str,
        notify: impl Fn(QrProgress) -> bool,
    ) -> Result<Vec<Device>> {
        ensure!(
            self.is_country_supported(country),
            "Unsupported server location"
        );
        let login = Login::new(self, Identity::Qr, None)?;
        let session = login.qr_session(notify).await?;
        let (verified, devices) = self.verify_session(session, country).await?;
        *self = verified;
        Ok(devices)
    }
}
