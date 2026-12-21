//! Password sign-in uses Xiaomi's `_sign` and any interactive challenges.
//! QR sign-in waits for phone approval. Both exchange the account response
//! at STS to obtain a service token.

use crate::{
    parse_response_json,
    session::{cookie_value, valid_pass_token, valid_user_id},
    CookieJar, HttpRequest, HttpResponse, HttpTransport, MiCloudProtocol, Session, TransportError,
    BASE64,
};
use anyhow::{anyhow, bail, ensure, Context, Result};
use base64::Engine;
use md5::{Digest, Md5};
use serde_json::Value;
use url::Url;
use web_time::{SystemTime, UNIX_EPOCH};

mod challenge;
mod qr;
mod two_factor;
pub use challenge::{Answer, Challenge, Delivery};
pub use qr::QrProgress;

/// Reasons a caller can act on without inspecting server text.
#[derive(Debug)]
pub enum LoginIssue {
    InvalidCredentials,
    VerificationRequired,
    RateLimited,
    TimedOut,
    TooManyAnswers,
    QrExpired,
    QrRejected,
}

impl std::fmt::Display for LoginIssue {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::InvalidCredentials => "Login failed: Please verify your credentials.",
            Self::VerificationRequired => "Account verification required",
            Self::RateLimited => "Sent too many codes. Try again tomorrow.",
            Self::TimedOut => "Verification timed out",
            Self::QrExpired => "QR code expired",
            Self::QrRejected => "QR sign-in was not approved",
            Self::TooManyAnswers => "Verification attempt limit reached",
        })
    }
}

impl std::error::Error for LoginIssue {}

/// Response codes from Xiaomi login API
///
/// Note: These are educated guesses based on behavior, not official documentation
mod login_codes {
    /// Invalid username format
    pub const INVALID_USERNAME: i64 = 20003;
    /// Package name denied / app not authorized
    pub const PACKAGE_NAME_DENIED: i64 = 22009;
    /// Generic invalid credentials
    pub const INVALID_CREDENTIAL: i64 = 70002;
    /// Invalid credentials with captcha required - also used for password errors
    pub const INVALID_CREDENTIAL_WITH_CAPTCHA: i64 = 70016;
    /// Incorrect email or phone verification code.
    pub const INVALID_TICKET: i64 = 70014;
    /// Delivery rate limit.
    pub const SENT_TOO_MANY_CODES: i64 = 70022;
    /// Needs verification (similar to captcha)
    pub const NEED_VERIFICATION: i64 = 81003;
    /// Invalid captcha code submitted
    pub const INVALID_CAPTCHA_CODE: i64 = 87001;

    /// Only locally defined messages are safe to display. Xiaomi's free-form
    /// tips and descriptions can contain account details or links.
    pub fn error_message(code: i64) -> Option<&'static str> {
        match code {
            INVALID_USERNAME => {
                Some("Login failed: Invalid username format. Please check your email/phone.")
            }
            PACKAGE_NAME_DENIED => {
                Some("Login failed: Application not authorized. Please update the app.")
            }
            INVALID_CAPTCHA_CODE | INVALID_CREDENTIAL_WITH_CAPTCHA => {
                Some("Login failed: Possibly incorrect password or account issue.")
            }
            _ => None,
        }
    }
}

const ACCOUNT: &str = "https://account.xiaomi.com/";
const STS: &str = "https://sts.api.io.mi.com/sts";
// Signing and password submission share one limit. 2FA delivery gets its own.
const MAX_CAPTCHAS: usize = 3;
const MAX_REFRESHES: usize = 5;
const MAX_REDIRECTS: usize = 5;

#[derive(Clone, Copy)]
enum Identity<'a> {
    Named(&'a str),
    Renewal(&'a str),
    Qr,
}

/// All login material is local to one attempt. In particular, a typed phone
/// number is a login hint, never proof of the numeric Xiaomi account ID.
struct Login<'a, T: HttpTransport> {
    client: &'a MiCloudProtocol<T>,
    jar: T::Jar,
    renewal_cookies: T::Jar,
    identity: Identity<'a>,
    handler: Option<&'a challenge::Handler<'a>>,
}

impl<T: HttpTransport> MiCloudProtocol<T> {
    /// Authenticate a Xiaomi account with an email address or phone number and password.
    /// Use [Self::login_with_challenges] for interactive verification.
    ///
    /// This example uses the desktop transport. On wasm32, supply your own [`HttpTransport`].
    ///
    /// ```no_run
    /// # #[cfg(not(target_arch = "wasm32"))]
    /// # async fn example(username: &str, password: &str) -> anyhow::Result<()> {
    /// use miio::{MiCloudProtocol, ReqwestTransport};
    ///
    /// let mut client = MiCloudProtocol::new(ReqwestTransport::new()?);
    /// client.login(username, password).await?;
    /// # Ok(())
    /// # }
    /// ```
    ///
    /// # Errors
    ///
    /// A failed or cancelled attempt leaves the previous session unchanged.
    pub async fn login(&mut self, username: &str, password: &str) -> Result<()> {
        self.authenticate(username, password, None).await
    }

    /// Each sender belongs to one prompt. Drop it to cancel, or drop the whole
    /// login future to interrupt an in-flight exchange. No handler is retained.
    pub async fn login_with_challenges(
        &mut self,
        username: &str,
        password: &str,
        handler: &challenge::Handler<'_>,
    ) -> Result<()> {
        self.authenticate(username, password, Some(handler)).await
    }

    async fn authenticate(
        &mut self,
        username: &str,
        password: &str,
        handler: Option<&challenge::Handler<'_>>,
    ) -> Result<()> {
        let login = Login::new(self, Identity::Named(username), handler)?;
        self.session = Some(login.authenticate(password).await?);
        self.renewal = Default::default();
        self.inventory = Default::default();
        Ok(())
    }
}

fn timestamp() -> Result<String> {
    Ok(SystemTime::now()
        .duration_since(UNIX_EPOCH)?
        .as_millis()
        .to_string())
}

fn checked_url(base: &Url, target: &str) -> Result<Url> {
    ensure!(!target.trim().is_empty(), "Missing redirect URL");
    let url = base
        .join(target)
        .map_err(|_| anyhow!("Invalid redirect URL"))?;
    ensure!(
        url.origin() == base.origin() && url.username().is_empty() && url.password().is_none(),
        "Unexpected redirect destination"
    );
    ensure!(
        !url.query_pairs()
            .any(|(key, _)| key.eq_ignore_ascii_case("passToken")),
        "Unexpected credential in redirect"
    );
    Ok(url)
}

fn account_url(target: &str) -> Result<Url> {
    checked_url(&Url::parse(ACCOUNT)?, target)
}

fn parameter(url: &Url, name: &str) -> Option<String> {
    url.query_pairs()
        .find(|(key, _)| key == name)
        .map(|(_, v)| v.into_owned())
        .filter(|v| !v.is_empty())
}

fn cookie<'a>(header: &'a str, name: &str) -> Result<Option<&'a str>> {
    let mut values = header
        .split(';')
        .filter_map(|pair| pair.trim().split_once('='))
        .filter_map(|(key, value)| (key == name && !value.is_empty()).then_some(value));
    let first = values.next();
    ensure!(
        values.all(|v| Some(v) == first),
        "Conflicting session cookies"
    );
    Ok(first)
}

// /pass/getCode can return a JPEG as application/octet-stream. Use the image
// signature for the data URL and require any specific media type to agree.
fn captcha_mime(response: &HttpResponse) -> Result<&'static str> {
    let body = &response.body;
    let mime = if body.starts_with(b"\xff\xd8\xff") {
        "image/jpeg"
    } else if body.starts_with(b"\x89PNG\r\n\x1a\n") {
        "image/png"
    } else if body.starts_with(b"GIF87a") || body.starts_with(b"GIF89a") {
        "image/gif"
    } else {
        bail!("Invalid CAPTCHA image type");
    };
    if let Some(header) = response.header("content-type") {
        let declared = header.split(';').next().unwrap_or_default().trim();
        ensure!(
            declared.eq_ignore_ascii_case(mime)
                || declared.eq_ignore_ascii_case("application/octet-stream")
                || (mime == "image/jpeg" && declared.eq_ignore_ascii_case("image/jpg")),
            "Invalid CAPTCHA image type"
        );
    }
    Ok(mime)
}

fn json(response: &HttpResponse, stage: &str) -> Result<Value> {
    ensure!(response.is_success(), "{stage}: HTTP {}", response.status);
    let text =
        std::str::from_utf8(&response.body).map_err(|_| anyhow!("{stage}: invalid response"))?;
    parse_response_json(text).with_context(|| format!("{stage}: invalid JSON"))
}

fn field<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value[key].as_str().filter(|s| !s.trim().is_empty())
}

fn code_error(stage: &str, response: &Value) -> anyhow::Error {
    match response["code"].as_i64() {
        Some(code @ (login_codes::SENT_TOO_MANY_CODES | login_codes::NEED_VERIFICATION)) => {
            let issue = if code == login_codes::SENT_TOO_MANY_CODES {
                LoginIssue::RateLimited
            } else {
                LoginIssue::VerificationRequired
            };
            let message = format!("{stage} ({code}): {issue}");
            anyhow!(issue).context(message)
        }
        Some(code) => match login_codes::error_message(code) {
            Some(message) => anyhow!("{stage} ({code}): {message}"),
            None => anyhow!("{stage}: Xiaomi error {code}"),
        },
        None => anyhow!("{stage}: invalid response"),
    }
}

fn signing_key(data: &Value) -> Result<Vec<u8>> {
    field(data, "ssecurity")
        .and_then(|value| BASE64.decode(value).ok())
        .filter(|bytes| !bytes.is_empty())
        .context("Missing or invalid ssecurity")
}

fn account_id(data: &Value, cookie_header: &str) -> Result<String> {
    let from_cookie = cookie(cookie_header, "userId")?;
    let id = match &data["userId"] {
        Value::String(id) => id.clone(),
        Value::Number(id) => id.to_string(),
        Value::Null => from_cookie.context("Missing userId")?.to_owned(),
        _ => bail!("Invalid userId"),
    };
    ensure!(valid_user_id(&id), "Invalid userId");
    ensure!(
        from_cookie.is_none_or(|value| value == id),
        "Mismatched userId"
    );
    Ok(id)
}

impl<'a, T: HttpTransport> Login<'a, T> {
    fn new(
        client: &'a MiCloudProtocol<T>,
        identity: Identity<'a>,
        handler: Option<&'a challenge::Handler<'a>>,
    ) -> Result<Self> {
        if let Identity::Named(name) | Identity::Renewal(name) = identity {
            ensure!(
                !name.is_empty() && !name.contains([';', '\r', '\n']),
                "Invalid username"
            );
        }
        let jar = T::Jar::default();
        jar.add_cookie(
            &format!("deviceId={}; Path=/", client.client_id),
            &Url::parse(ACCOUNT)?,
        );
        Ok(Self {
            client,
            jar,
            renewal_cookies: T::Jar::default(),
            identity,
            handler,
        })
    }

    async fn send(&self, mut req: HttpRequest, stage: &'static str) -> Result<HttpResponse> {
        let url = Url::parse(&req.url).map_err(|_| anyhow!("{stage}: invalid URL"))?;
        let mut cookies = self.jar.cookie_header(&url);
        // Keep the bootstrap userId out of the server jar. Otherwise a host-only
        // cookie coexists with Domain=.xiaomi.com and order depends on the jar.
        if let Identity::Named(username) = self.identity {
            if url.host_str() == Some("account.xiaomi.com") && cookie(&cookies, "userId")?.is_none()
            {
                if !cookies.is_empty() {
                    cookies.push_str("; ");
                }
                cookies.push_str("userId=");
                cookies.push_str(username);
            }
        }
        if !cookies.is_empty() {
            req = req.header("Cookie", cookies);
        }
        let response = self.client.send(req, stage).await?;
        check_availability(&response, stage)?;
        self.store_cookies(&url, &response);
        Ok(response)
    }

    // Never put a passToken in the outgoing jar, even on a same-host
    // redirect. Only successful account exchanges populate renewal_cookies.
    fn store_cookies(&self, url: &Url, response: &HttpResponse) {
        for (key, value) in &response.headers {
            if !key.eq_ignore_ascii_case("set-cookie") {
                continue;
            }
            let name = value.split_once('=').map(|(name, _)| name.trim());
            if name != Some("passToken") {
                self.jar.add_cookie(value, url);
            }
        }
    }

    async fn send_json(&self, request: HttpRequest, stage: &'static str) -> Result<Value> {
        json(&self.send(request, stage).await?, stage)
    }

    async fn captcha(&self, path: &str, submit_to: &Url, remaining: &mut usize) -> Result<String> {
        if *remaining == 0 {
            return Err(LoginIssue::TooManyAnswers).context("Too many CAPTCHA challenges");
        }
        let url = account_url(path)?;
        for _ in 0..=MAX_REFRESHES {
            let image = self.captcha_image(&url, submit_to).await?;
            match self.ask(Challenge::Captcha { image }).await? {
                Answer::Refresh => continue,
                Answer::Submit { code } if !code.trim().is_empty() => {
                    *remaining -= 1;
                    return Ok(code);
                }
                _ => bail!("Invalid CAPTCHA answer"),
            }
        }
        Err(LoginIssue::TooManyAnswers).context("Too many CAPTCHA refreshes")
    }

    async fn captcha_image(&self, url: &Url, submit_to: &Url) -> Result<String> {
        let response = self.send(HttpRequest::get(url.as_str()), "CAPTCHA").await?;
        ensure!(response.is_success(), "CAPTCHA: HTTP {}", response.status);
        ensure!(!response.body.is_empty(), "Empty CAPTCHA image");
        // Never pair the answer to a new image with a stale or out-of-scope ick.
        let issued = T::Jar::default();
        issued.store_response(url, &response);
        let fresh = issued.cookie_header(submit_to);
        let ick = cookie(&fresh, "ick")?.context("Missing CAPTCHA cookie")?;
        ensure!(
            cookie(&self.jar.cookie_header(submit_to), "ick")? == Some(ick),
            "Conflicting CAPTCHA cookie"
        );
        let mime = captcha_mime(&response)?;
        Ok(format!(
            "data:{mime};base64,{}",
            BASE64.encode(&response.body)
        ))
    }

    /// Return the fresh signature and whether this step solved a CAPTCHA.
    async fn sign(&self, remaining: &mut usize) -> Result<(String, bool)> {
        let url = account_url("/pass/serviceLogin")?;
        let mut answer: Option<String> = None;
        loop {
            let mut req = HttpRequest::get(url.as_str())
                .query("sid", "xiaomiio")
                .query("_json", "true")
                .query("_locale", "en_US");
            if let Some(code) = answer.as_deref() {
                req = req.query("captCode", code);
            }
            let data = self.send_json(req, "Login step 1").await?;
            if let Some(path) = field(&data, "captchaUrl") {
                answer = Some(self.captcha(path, &url, remaining).await?);
                continue;
            }
            let sign = field(&data, "_sign").context("Login step 1: missing _sign")?;
            return Ok((sign.to_owned(), answer.is_some()));
        }
    }

    async fn authenticate(&self, password: &str) -> Result<Session> {
        let Identity::Named(username) = self.identity else {
            bail!("Missing username");
        };
        let mut remaining = MAX_CAPTCHAS;
        let (mut sign, _) = self.sign(&mut remaining).await?;
        let url = account_url("/pass/serviceLoginAuth2")?;
        // Xiaomi's legacy login form requires the MD5 digest in uppercase hex.
        let hash = format!("{:X}", Md5::digest(password.as_bytes()));
        let mut answer: Option<String> = None;
        loop {
            let mut fields = vec![
                ("hash", hash.as_str()),
                ("_json", "true"),
                ("sid", "xiaomiio"),
                ("callback", STS),
                ("qs", "%3Fsid%3Dxiaomiio%26_json%3Dtrue"),
                ("_sign", sign.as_str()),
                ("user", username),
            ];
            if let Some(code) = answer.as_deref() {
                fields.push(("captCode", code));
            }
            let req = HttpRequest::post(url.as_str()).form(&fields);
            let response = self.send(req, "Login step 2").await?;
            let data = json(&response, "Login step 2")?;
            if let Some(path) = field(&data, "captchaUrl") {
                if let Some(new_sign) = field(&data, "_sign") {
                    sign = new_sign.to_owned();
                }
                answer = Some(self.captcha(path, &url, &mut remaining).await?);
                continue;
            }
            if let Some(notification) = field(&data, "notificationUrl") {
                return self.two_factor(notification).await;
            }
            match data["code"].as_i64() {
                Some(login_codes::INVALID_CREDENTIAL) => {
                    return Err(LoginIssue::InvalidCredentials).context("Login step 2");
                }
                Some(
                    code @ (login_codes::INVALID_CREDENTIAL_WITH_CAPTCHA
                    | login_codes::INVALID_CAPTCHA_CODE),
                ) => {
                    // One refresh distinguishes a new challenge from a wrong password.
                    let (new_sign, solved) = self.sign(&mut remaining).await?;
                    if !solved {
                        // Only the first code says anything about the password.
                        return Err(if code == login_codes::INVALID_CREDENTIAL_WITH_CAPTCHA {
                            LoginIssue::InvalidCredentials.into()
                        } else {
                            code_error("Login step 2", &data)
                        });
                    }
                    sign = new_sign;
                    answer = None;
                }
                Some(0) | None => {
                    let key = signing_key(&data)?;
                    let id = account_id(&data, &self.jar.cookie_header(&url))?;
                    let location =
                        field(&data, "location").context("Login step 2: missing location")?;
                    self.renewal_cookies.store_response(&url, &response);
                    return self.exchange_token(location, id, key, &data).await;
                }
                _ => return Err(code_error("Login step 2", &data)),
            }
        }
    }

    async fn follow(
        &self,
        mut url: Url,
        stage: &'static str,
        sts_user: Option<&str>,
    ) -> Result<Url> {
        for _ in 0..=MAX_REDIRECTS {
            if let Some(id) = sts_user {
                // The QR flow has no username or interactive redirect chain.
                if matches!(self.identity, Identity::Qr) {
                    ensure!(
                        url.path() == "/sts" && url.fragment().is_none(),
                        "Unexpected QR callback"
                    );
                }
                ensure!(
                    url.query_pairs()
                        .all(|(name, value)| name != "userId" || value == id)
                        && cookie(&self.jar.cookie_header(&url), "userId")?.is_none_or(|v| v == id),
                    "STS: mismatched userId"
                );
                ensure!(
                    url.query_pairs()
                        .all(|(name, value)| name != "sid" || value == "xiaomiio"),
                    "STS: mismatched service"
                );
            }
            let response = self.send(HttpRequest::get(url.as_str()), stage).await?;
            if let Identity::Renewal(id) = self.identity {
                check_renewal_sts(&response, &self.jar.cookie_header(&url), id)?;
            }
            if response.is_success() {
                return Ok(url);
            }
            ensure!(response.is_redirect(), "{stage}: HTTP {}", response.status);
            let target = response
                .header("location")
                .with_context(|| format!("{stage}: missing Location"))?;
            url = checked_url(&url, target)?;
        }
        bail!("{stage}: too many redirects")
    }

    async fn exchange_token(
        &self,
        location: &str,
        user_id: String,
        ssecurity: Vec<u8>,
        data: &Value,
    ) -> Result<Session> {
        let sts = checked_url(&Url::parse(STS)?, location)?;
        ensure!(sts.path() == "/sts", "Unexpected STS path");
        if matches!(self.identity, Identity::Qr) {
            ensure!(
                sts.as_str() == location && sts.query().is_some_and(|q| !q.is_empty()),
                "Unexpected QR callback"
            );
        }
        let final_url = self.follow(sts.clone(), "STS", Some(&user_id)).await?;
        // A bare cookie inherits the final URL's directory. Check both scopes
        // after redirects so an earlier /sts token is still subject to conflicts.
        let mut cookies = self.jar.cookie_header(&sts);
        if final_url.path() != sts.path() {
            cookies.push_str("; ");
            cookies.push_str(&self.jar.cookie_header(&final_url));
        }
        ensure!(
            cookie(&cookies, "userId")?.is_none_or(|value| value == user_id),
            "STS: mismatched userId"
        );
        let service_token = match cookie(&cookies, "serviceToken")? {
            Some(token) => token.to_owned(),
            None if matches!(self.identity, Identity::Renewal(_)) => {
                return Err(TransportError::Response.into())
            }
            None => bail!("STS: missing serviceToken"),
        };
        ensure!(cookie_value(&service_token), "Invalid serviceToken");
        // Only account cookies scoped to the renewal endpoint qualify. The jar
        // applies Path, Domain and expiry, including the 2FA /end redirect.
        let account = self
            .renewal_cookies
            .cookie_header(&account_url("/pass/serviceLogin")?);
        let pass_token = field(data, "passToken")
            .filter(|value| valid_pass_token(value))
            .or_else(|| {
                cookie(&account, "passToken")
                    .ok()
                    .flatten()
                    .filter(|v| valid_pass_token(v))
            })
            .map(str::to_owned);
        Ok(Session {
            pass_token,
            user_id,
            ssecurity,
            service_token,
        })
    }
}

#[derive(Debug)]
struct UnavailableStatus(&'static str, u16);

impl std::fmt::Display for UnavailableStatus {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: HTTP {}", self.0, self.1)
    }
}

// Preserve retryability when an intermediary or a rate limit interrupts STS.
fn check_availability(response: &HttpResponse, stage: &'static str) -> Result<()> {
    if matches!(response.status, 408 | 429 | 500..=599) {
        return Err(TransportError::Response).context(UnavailableStatus(stage, response.status));
    }
    Ok(())
}

fn allows_silent_login(data: &Value) -> bool {
    data.get("sid").is_none_or(|sid| sid == "xiaomiio")
        && data.get("securityStatus").is_none_or(|status| status == 0)
        && ["captchaUrl", "captchaURL", "notificationUrl"]
            .iter()
            .all(|&key| data[key].is_null() || data[key] == "")
}

// serviceLogin already accepted the passToken. An intermediary can block STS
// or replace its response without telling us anything about that credential.
fn check_renewal_sts(response: &HttpResponse, cookies: &str, id: &str) -> Result<()> {
    use login_codes::{INVALID_CREDENTIAL, INVALID_CREDENTIAL_WITH_CAPTCHA, NEED_VERIFICATION};
    let data = std::str::from_utf8(&response.body)
        .ok()
        .and_then(|text| parse_response_json(text).ok())
        .unwrap_or(Value::Null);
    if data.get("userId").is_some() || cookie(cookies, "userId")?.is_some() {
        ensure!(account_id(&data, cookies)? == id, "STS: mismatched userId");
    }
    let rejected = matches!(
        data["code"].as_i64(),
        Some(INVALID_CREDENTIAL | INVALID_CREDENTIAL_WITH_CAPTCHA | NEED_VERIFICATION)
    );
    ensure!(
        !rejected && data["message"] != "SERVICETOKEN_EXPIRED" && allows_silent_login(&data),
        "Interactive sign-in required"
    );
    if matches!(response.status, 403 | 404) {
        return Err(TransportError::Response.into());
    }
    Ok(())
}

impl<T: HttpTransport> MiCloudProtocol<T> {
    pub(super) async fn renew_session(&self, session: &Session) -> Result<Session> {
        let pass = session.pass_token.as_deref().context("Missing passToken")?;
        let login = Login::new(self, Identity::Renewal(&session.user_id), None)?;
        let url = account_url("/pass/serviceLogin")?;
        // Do not seed the response jar with the old userId or either token.
        // The server must independently confirm the account and issue both keys.
        let request = HttpRequest::get(url.as_str())
            .query("sid", "xiaomiio")
            .query("_json", "true")
            .header(
                "Cookie",
                format!(
                    "deviceId={}; userId={}; passToken={pass}",
                    self.client_id, session.user_id
                ),
            );
        let response = self.send(request, "Renewal").await?;
        check_availability(&response, "Renewal")?;
        // A proxy or captive portal may return HTML with HTTP 200. It tells
        // us nothing about whether the account credential was accepted.
        if !response.is_success() {
            return Err(TransportError::Response.into());
        }
        let data = json(&response, "Renewal").map_err(|_| TransportError::Response)?;
        if data.get("code").is_none_or(|code| code == 0)
            && allows_silent_login(&data)
            && ["userId", "location", "ssecurity"]
                .iter()
                .all(|key| data.get(key).is_none())
        {
            return Err(TransportError::Response.into());
        }
        ensure!(
            data.get("code").is_none_or(|code| code == 0) && allows_silent_login(&data),
            "Interactive sign-in required"
        );
        login.store_cookies(&url, &response);
        login.renewal_cookies.store_response(&url, &response);
        let cookies = login.jar.cookie_header(&url);
        let id = account_id(&data, &cookies)?;
        ensure!(
            id == session.user_id
                && data.get("deviceId").is_none_or(|v| v == &self.client_id)
                && cookie(&cookies, "deviceId")? == Some(self.client_id.as_str()),
            "Renewal identity mismatch"
        );
        let location = field(&data, "location").context("Renewal: missing location")?;
        let mut fresh = login
            .exchange_token(location, id, signing_key(&data)?, &data)
            .await?;
        if fresh.pass_token.is_none() {
            fresh.pass_token.clone_from(&session.pass_token);
        }
        Ok(fresh)
    }
}
