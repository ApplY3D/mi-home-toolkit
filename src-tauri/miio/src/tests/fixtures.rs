//! Shared responses for requests 1–9 in e2e_happy_path.rs. Each login scenario
//! documents its alternate exchanges alongside the test.

use super::mock_transport::{response, ScriptedTransport};
use crate::{HttpRequest, HttpResponse, MiCloudProtocol, BASE64};
use anyhow::Result;
use base64::Engine;
use serde_json::json;
use std::time::Duration;
use tokio::sync::mpsc;

pub(super) type Client = MiCloudProtocol<ScriptedTransport>;
pub(super) const USER: &str = "sample@example.invalid";
pub(super) const PASSWORD: &str = "dummy-password";
pub(super) const KEY: &str = "dGVzdC1zZWNyZXQta2V5IQ==";
pub(super) const START: &str = "https://account.xiaomi.com/fe/service/identity/authStart?sid=xiaomiio&context=sample%2Bcontext&_locale=en_US";
pub(super) const CHECK: &str = concat!(
    "https://account.xiaomi.com/identity/result/check",
    "?callback=https%3A%2F%2Faccount.xiaomi.com%2Fpass%2FserviceLoginAuth2%2Fend%3FuserId%3D42",
    "%26sid%3Dxiaomiio%26callback%3Dhttps%253A%252F%252Fsts.api.io.mi.com%252Fsts",
    "&userId=42&sid=xiaomiio&tokenType=pwdLogin&identityToken=TEST_IDENTITY_TOKEN&_sign=TEST_SIGN",
);
pub(super) const END: &str = concat!(
    "https://account.xiaomi.com/pass/serviceLoginAuth2/end?userId=42&sid=xiaomiio",
    "&callback=https%3A%2F%2Fsts.api.io.mi.com%2Fsts&identityMask=8",
    "&_authenticationToken=TEST_AUTH_TOKEN&_signature=TEST_SIGNATURE",
);
pub(super) const STS: &str =
    "https://sts.api.io.mi.com/sts?sid=xiaomiio&userId=42&serviceToken=TEST_STS_REDIRECT";

// A synthetic 1x1 grayscale JFIF JPEG, also the exact data URL the handler should see.
pub(super) const IMAGE: &str = concat!(
    "data:image/jpeg;base64,",
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkS",
    "Ew8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAAB",
    "AAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAAP/EABQQAQAAAAAAAAAAAAAAAAAA",
    "AAD/2gAIAQEAAD8AP//Z",
);

pub(super) fn client(responses: Vec<HttpResponse>) -> Client {
    let mut mi = Client::new(ScriptedTransport::new(responses));
    mi.client_id = "android_test".into();
    mi
}

pub(super) fn assert_user_agent(req: &HttpRequest) {
    let agent = req.header_value("User-Agent");
    assert!(agent.starts_with("Android-7.1.1-1.0.0-ONEPLUS"));
    assert!(agent.contains("APP/xiaomi.smarthome"));
}

pub(super) fn sign() -> HttpResponse {
    response(
        200,
        r#"&&&START&&&{"code":70016,"_sign":"sign-one","captchaUrl":null}"#,
    )
    .set_cookie("deviceId=wb_test; Domain=account.xiaomi.com; Path=/")
    .set_cookie("pass_ua=web; Domain=account.xiaomi.com; Path=/")
    .set_cookie("uLocale=en_US; Domain=.xiaomi.com; Path=/")
}

pub(super) fn direct() -> HttpResponse {
    direct_to(STS)
}

pub(super) fn direct_to(location: &str) -> HttpResponse {
    response(
        200,
        &json!({"code":0,"ssecurity":KEY,"userId":42,"location":location}).to_string(),
    )
}

pub(super) fn token() -> HttpResponse {
    response(200, "{}").set_cookie("serviceToken=test-token; Domain=.mi.com; Path=/")
}

pub(super) fn challenge() -> HttpResponse {
    response(
        200,
        r#"{"code":87001,"captchaUrl":"/pass/getCode?icodeType=login","_sign":"sign-two"}"#,
    )
}

pub(super) fn image_body(data_url: &str) -> HttpResponse {
    let (_, encoded) = data_url.split_once(',').unwrap();
    HttpResponse {
        status: 200,
        headers: vec![],
        body: BASE64.decode(encoded).unwrap(),
    }
}

pub(super) fn image(ick: &str) -> HttpResponse {
    image_body(IMAGE)
        .with("Content-Type", "application/octet-stream")
        .set_cookie(&format!("ick={ick}; Path=/"))
}

pub(super) fn options(flag: i64) -> HttpResponse {
    response(
        200,
        &json!({"code":2,"flag":flag,"option":flag,"options":[flag]}).to_string(),
    )
    .set_cookie("identity_session=first; Path=/identity")
}

pub(super) fn start(flag: i64) -> Vec<HttpResponse> {
    vec![
        sign(),
        response(200, &json!({
            "code":0, "notificationUrl":START, "location":"", "captchaUrl":null, "securityStatus":16
        }).to_string()),
        response(200, "<html>auth page</html>"),
        options(flag),
    ]
}

pub(super) fn sent() -> HttpResponse {
    response(200, r#"&&&START&&&{"code":0}"#)
}

pub(super) fn verified() -> HttpResponse {
    response(200, &json!({"code":0, "location":CHECK}).to_string())
        .set_cookie("identity_session=verified; Path=/identity")
}

pub(super) fn redirect(target: &str) -> HttpResponse {
    response(302, "").with("Location", target)
}

pub(super) fn end() -> HttpResponse {
    redirect(STS)
        .with("Extension-Pragma", &json!({"ssecurity":KEY}).to_string())
        .set_cookie("userId=42; Domain=.xiaomi.com; Path=/")
}

pub(super) fn email_login() -> Vec<HttpResponse> {
    let mut responses = start(8);
    responses.extend([sent(), verified(), redirect(END), end(), token()]);
    responses
}

pub(super) const EMAIL: (&str, &str, Option<&str>) = ("8", "", Some("123456"));

/// Each expected prompt has a payload, error text and answer (None cancels).
/// A handler signals only after its pending answer channel is installed.
pub(super) async fn login(
    mi: &mut Client,
    user: &str,
    prompts: &[(&str, &str, Option<&str>)],
) -> Result<()> {
    let (tx, mut rx) = mpsc::unbounded_channel();
    let captcha_tx = tx.clone();
    mi._set_captcha_handler(Box::new(move |image| {
        captcha_tx.send((image, String::new())).unwrap();
    }));
    mi._set_two_factor_handler(Box::new(move |flag, error| {
        tx.send((flag, error)).unwrap();
    }));
    let captcha = mi.captcha_state_handle();
    let ticket = mi.two_factor_state_handle();
    let mut expected = prompts.iter();
    let result = tokio::time::timeout(Duration::from_secs(3), async {
        let login = mi.login(user, PASSWORD);
        tokio::pin!(login);
        loop {
            tokio::select! {
                result = &mut login => break result,
                prompt = rx.recv() => {
                    let (payload, error) = prompt.unwrap();
                    let &(want, message, answer) = expected.next().expect("unexpected prompt");
                    assert_eq!((payload.as_str(), error.as_str()), (want, message));
                    let state = if payload.starts_with("data:") { &captcha } else { &ticket };
                    match answer {
                        Some(code) => state.solve(code.to_owned()).await,
                        None => state.cancel().await,
                    }
                }
            }
        }
    })
    .await
    .expect("login stalled");
    assert!(expected.next().is_none(), "missing prompt");
    result
}

pub(super) fn authenticated(responses: Vec<HttpResponse>) -> Client {
    let mut mi = client(responses);
    mi.session = Some(crate::Session {
        user_id: "42".into(),
        service_token: "test-token".into(),
        ssecurity: b"test-secret-key!".to_vec(),
    });
    mi
}
