use super::*;
use regex::Regex;
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_VERIFICATIONS: usize = 5;

fn timestamp() -> Result<String> {
    Ok(SystemTime::now()
        .duration_since(UNIX_EPOCH)?
        .as_millis()
        .to_string())
}

impl<T: HttpTransport> Login<'_, T> {
    /// A notificationUrl starts email or phone verification. Deliver once,
    /// then re-prompt for incorrect codes within that same identity session.
    pub(super) async fn two_factor(&self, notification: &str) -> Result<Session> {
        let start = account_url(notification)?;
        let context = parameter(&start, "context").context("2FA: missing context")?;
        self.follow(start, "2FA start").await?;

        let req = HttpRequest::get(account_url("/identity/list")?.as_str())
            .query("sid", "xiaomiio")
            .query("context", &context)
            .query("supportedMask", "0");
        let options = self.send_json(req, "2FA options").await?;
        let channel = self.choose_delivery(&options).await?;
        let (name, flag) = match channel {
            Delivery::Sms => ("Phone", "4"),
            Delivery::Email => ("Email", "8"),
        };
        self.send_ticket(name, flag).await?;

        let verify = account_url(&format!("/identity/auth/verify{name}"))?;
        for attempt in 0..MAX_VERIFICATIONS {
            self.require_identity(&verify)?;
            let code = match self
                .ask(Challenge::Verification {
                    channel,
                    retry: attempt > 0,
                })
                .await?
            {
                Answer::Submit { code } if !code.trim().is_empty() => code,
                _ => bail!("Invalid verification code"),
            };
            let req = HttpRequest::post(verify.as_str())
                .query("_dc", timestamp()?)
                .form(&[
                    ("_flag", flag),
                    ("ticket", &code),
                    ("trust", "false"),
                    ("_json", "true"),
                ]);
            let response = self.send(req, "2FA verification").await?;
            let data = json(&response, "2FA verification")?;
            match data["code"].as_i64() {
                Some(login_codes::INVALID_TICKET) => continue,
                Some(0) => return self.finish(&context, &response, &data).await,
                _ => return Err(code_error("2FA verification", &data)),
            }
        }
        Err(LoginIssue::TooManyAnswers).context("Too many incorrect verification codes")
    }

    async fn choose_delivery(&self, options: &Value) -> Result<Delivery> {
        let flag = options["flag"]
            .as_i64()
            .ok_or(LoginIssue::VerificationRequired)
            .context("2FA: missing flag")?;
        let offered = |id: i64| {
            options["options"]
                .as_array()
                .is_some_and(|values| values.iter().any(|v| v == id))
        };
        if !offered(flag) {
            return Err(LoginIssue::VerificationRequired)
                .context("2FA: unavailable verification channel");
        }
        let choices: Vec<_> = [(4, Delivery::Sms), (8, Delivery::Email)]
            .into_iter()
            .filter_map(|(id, channel)| offered(id).then_some(channel))
            .collect();
        if choices.is_empty() {
            return Err(LoginIssue::VerificationRequired)
                .context("2FA: unsupported verification channel");
        }
        self.handler
            .context("2FA required but no handler is configured")?;
        let default = match flag {
            4 => Some(Delivery::Sms),
            8 => Some(Delivery::Email),
            _ => None,
        };
        // Keep automatic delivery for a single supported default. If Xiaomi
        // prefers an unsupported method, let the user opt into an offered one.
        if let (Some(channel), [_]) = (default, choices.as_slice()) {
            return Ok(channel);
        }
        let prompt = Challenge::ChooseDelivery {
            options: choices.clone(),
            default,
        };
        match self.ask(prompt).await? {
            Answer::Select { channel } if choices.contains(&channel) => Ok(channel),
            _ => bail!("Invalid verification channel"),
        }
    }

    fn require_identity(&self, url: &Url) -> Result<()> {
        ensure!(
            cookie(&self.jar.cookie_header(url), "identity_session")?.is_some(),
            "2FA: missing verification session"
        );
        Ok(())
    }

    async fn send_ticket(&self, channel: &str, flag: &str) -> Result<()> {
        let url = account_url(&format!("/identity/auth/send{channel}Ticket"))?;
        let mut answer = String::new();
        let mut remaining = MAX_CAPTCHAS;
        loop {
            self.require_identity(&url)?;
            let req = HttpRequest::post(url.as_str())
                .query("_dc", timestamp()?)
                .form(&[
                    ("_flag", flag),
                    ("retry", "0"),
                    ("icode", &answer),
                    ("_json", "true"),
                ]);
            let data = self.send_json(req, "2FA delivery").await?;
            match (data["code"].as_i64(), field(&data, "captchaUrl")) {
                (Some(0), _) => return Ok(()),
                (Some(login_codes::INVALID_CAPTCHA_CODE), Some(path)) => {
                    answer = self.captcha(path, &url, &mut remaining).await?;
                }
                (Some(login_codes::INVALID_CAPTCHA_CODE), None) => {
                    bail!("2FA delivery (87001): missing CAPTCHA challenge")
                }
                _ => return Err(code_error("2FA delivery", &data)),
            }
        }
    }

    fn result_url(&self, context: &str, verified: &HttpResponse, data: &Value) -> Result<Url> {
        if let Some(target) = field(data, "location").or_else(|| verified.header("location")) {
            return account_url(target);
        }
        // Some responses omit location but embed the result link in a message.
        let pattern = Regex::new(r#"https://account\.xiaomi\.com/identity/result/check\?[^"']+"#)?;
        let body = String::from_utf8_lossy(&verified.body);
        if let Some(target) = pattern.find(&body) {
            return account_url(target.as_str());
        }
        let mut url = account_url("/identity/result/check")?;
        self.require_identity(&url)?;
        url.query_pairs_mut()
            .append_pair("sid", "xiaomiio")
            .append_pair("context", context)
            .append_pair("_locale", "en_US");
        Ok(url)
    }

    async fn finish(
        &self,
        context: &str,
        verified: &HttpResponse,
        data: &Value,
    ) -> Result<Session> {
        let mut next = self.result_url(context, verified, data)?;

        for _ in 0..MAX_REDIRECTS {
            match next.path() {
                "/identity/result/check" => {
                    let response = self
                        .send(HttpRequest::get(next.as_str()), "2FA result/check")
                        .await?;
                    ensure!(
                        response.is_redirect(),
                        "2FA result/check: HTTP {}",
                        response.status
                    );
                    next = checked_url(
                        &next,
                        response
                            .header("location")
                            .context("2FA result/check: missing Location")?,
                    )?;
                }
                "/fe/service/verifyPhone" => {
                    let page = self
                        .send(HttpRequest::get(next.as_str()), "Phone confirmation")
                        .await?;
                    ensure!(
                        page.is_success(),
                        "Phone confirmation: HTTP {}",
                        page.status
                    );
                    let skip = parameter(&next, "skipUrl")
                        .ok_or(LoginIssue::VerificationRequired)
                        .context("Phone confirmation required")?;
                    next = account_url(&skip).context(LoginIssue::VerificationRequired)?;
                    if !matches!(
                        next.path(),
                        "/identity/result/check" | "/pass/serviceLoginAuth2/end"
                    ) {
                        return Err(LoginIssue::VerificationRequired)
                            .context("Unexpected phone confirmation target");
                    }
                }
                "/pass/serviceLoginAuth2/end" => return self.end(&next).await,
                _ => bail!("Unexpected 2FA redirect"),
            }
        }
        bail!("Too many 2FA redirects")
    }

    /// The redirect itself carries the signing key in extension-pragma.
    /// Xiaomi may first show a tips page, which allows a single repeat GET.
    async fn end(&self, url: &Url) -> Result<Session> {
        let request = || self.send(HttpRequest::get(url.as_str()), "2FA end");
        let mut response = request().await?;
        if response.is_success()
            && String::from_utf8_lossy(&response.body).contains("Xiaomi Account - Tips")
        {
            response = request().await?;
        }
        ensure!(
            response.is_redirect() || response.is_success(),
            "2FA end: HTTP {}",
            response.status
        );
        let header = response
            .header("extension-pragma")
            .context("2FA end: missing extension-pragma")?;
        let data: Value = serde_json::from_str(header)
            .map_err(|_| anyhow!("2FA end: invalid extension-pragma"))?;
        let key = signing_key(&data)?;
        let id = account_id(&data, &self.jar.cookie_header(url))?;
        ensure!(
            parameter(url, "userId").is_none_or(|value| value == id),
            "2FA end: mismatched userId"
        );
        let body = String::from_utf8_lossy(&response.body);
        let location = response
            .header("location")
            .or_else(|| {
                // A short or unterminated body must not produce a guessed slice.
                let start = body.find(STS)?;
                let (url, _) = body.get(start..)?.split_once('"')?;
                Some(url)
            })
            .context("2FA end: missing STS redirect")?;
        self.exchange_token(location, id, key).await
    }
}
