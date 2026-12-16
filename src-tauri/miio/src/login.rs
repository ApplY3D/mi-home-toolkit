//! Fetch Xiaomi's `_sign`, submit it with the password hash, then complete
//! any requested verification. Both direct and two-factor logins use the STS
//! redirect to obtain a service token before publishing the session.

use crate::{
    parse_response_json, CookieJar, HttpRequest, HttpResponse, HttpTransport, MiCloudProtocol,
    Session, BASE64,
};
use anyhow::{anyhow, bail, ensure, Context, Result};
use base64::Engine;
use md5::{Digest, Md5};
use serde_json::Value;
use url::Url;

mod challenge;
mod two_factor;
pub use challenge::{Answer, Challenge, Delivery};

/// Reasons a caller can act on without inspecting server text.
#[derive(Debug)]
pub enum LoginIssue {
    VerificationRequired,
    RateLimited,
    TimedOut,
    TooManyAnswers,
}

impl std::fmt::Display for LoginIssue {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::VerificationRequired => "Account verification required",
            Self::RateLimited => "Sent too many codes. Try again tomorrow.",
            Self::TimedOut => "Verification timed out",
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
            INVALID_CREDENTIAL => Some("Login failed: Please verify your credentials."),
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

/// All login material is local to one attempt. In particular, a typed phone
/// number is a login hint, never proof of the numeric Xiaomi account ID.
struct Login<'a, T: HttpTransport> {
    client: &'a MiCloudProtocol<T>,
    jar: T::Jar,
    username: &'a str,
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
        let login = Login::new(self, username, handler)?;
        self.session = Some(login.authenticate(password).await?);
        Ok(())
    }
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
    ensure!(id.parse::<u64>().is_ok_and(|n| n > 0), "Invalid userId");
    ensure!(
        from_cookie.is_none_or(|value| value == id),
        "Mismatched userId"
    );
    Ok(id)
}

impl<'a, T: HttpTransport> Login<'a, T> {
    fn new(
        client: &'a MiCloudProtocol<T>,
        username: &'a str,
        handler: Option<&'a challenge::Handler<'a>>,
    ) -> Result<Self> {
        ensure!(
            !username.is_empty() && !username.contains([';', '\r', '\n']),
            "Invalid username"
        );
        let jar = T::Jar::default();
        jar.add_cookie(
            &format!("deviceId={}; Path=/", client.client_id),
            &Url::parse(ACCOUNT)?,
        );
        Ok(Self {
            client,
            jar,
            username,
            handler,
        })
    }

    async fn send(&self, mut req: HttpRequest, stage: &'static str) -> Result<HttpResponse> {
        let url = Url::parse(&req.url).map_err(|_| anyhow!("{stage}: invalid URL"))?;
        let mut cookies = self.jar.cookie_header(&url);
        // Keep the bootstrap userId out of the server jar. Otherwise a host-only
        // cookie coexists with Domain=.xiaomi.com and order depends on the jar.
        if url.host_str() == Some("account.xiaomi.com") && cookie(&cookies, "userId")?.is_none() {
            if !cookies.is_empty() {
                cookies.push_str("; ");
            }
            cookies.push_str("userId=");
            cookies.push_str(self.username);
        }
        if !cookies.is_empty() {
            req = req.header("Cookie", cookies);
        }
        let response = self.client.send(req, stage).await?;
        self.jar.store_response(&url, &response);
        Ok(response)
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
                ("user", self.username),
            ];
            if let Some(code) = answer.as_deref() {
                fields.push(("captCode", code));
            }
            let req = HttpRequest::post(url.as_str()).form(&fields);
            let data = self.send_json(req, "Login step 2").await?;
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
                Some(
                    login_codes::INVALID_CREDENTIAL_WITH_CAPTCHA
                    | login_codes::INVALID_CAPTCHA_CODE,
                ) => {
                    // One refresh distinguishes a new challenge from a wrong password.
                    let (new_sign, solved) = self.sign(&mut remaining).await?;
                    ensure!(solved, "Login failed: Please verify your credentials.");
                    sign = new_sign;
                    answer = None;
                }
                Some(0) | None => {
                    let key = signing_key(&data)?;
                    let id = account_id(&data, &self.jar.cookie_header(&url))?;
                    let location =
                        field(&data, "location").context("Login step 2: missing location")?;
                    return self.exchange_token(location, id, key).await;
                }
                _ => return Err(code_error("Login step 2", &data)),
            }
        }
    }

    async fn follow(&self, mut url: Url, stage: &'static str) -> Result<Url> {
        for _ in 0..=MAX_REDIRECTS {
            let response = self.send(HttpRequest::get(url.as_str()), stage).await?;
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
    ) -> Result<Session> {
        let sts = checked_url(&Url::parse(STS)?, location)?;
        ensure!(sts.path() == "/sts", "Unexpected STS path");
        ensure!(
            parameter(&sts, "userId").is_none_or(|value| value == user_id),
            "STS: mismatched userId"
        );
        let final_url = self.follow(sts.clone(), "STS").await?;
        // A bare cookie inherits the final URL's directory. Check both scopes
        // after redirects so an earlier /sts token is still subject to conflicts.
        let mut cookies = self.jar.cookie_header(&sts);
        if final_url.path() != sts.path() {
            cookies.push_str("; ");
            cookies.push_str(&self.jar.cookie_header(&final_url));
        }
        let service_token = cookie(&cookies, "serviceToken")?
            .context("STS: missing serviceToken")?
            .to_owned();
        ensure!(
            cookie(&cookies, "userId")?.is_none_or(|value| value == user_id),
            "STS: mismatched userId"
        );
        Ok(Session {
            user_id,
            ssecurity,
            service_token,
        })
    }
}
