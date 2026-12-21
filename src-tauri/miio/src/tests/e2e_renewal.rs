// Synthetic continuation of the direct login in e2e_login_no_2fa.rs with
// "passToken":"demo-pass" in step 2. No recording demonstrates renewal.
// GET and cookie names follow Tasshack/dreame-vacuum v2.0.4 protocol.py
// and Kosztyk/xiaomi_camera_native v0.3.20 cloud.py. The 426 marker was
// observed separately. Rotation and inventory responses here are invented.
// Nonces and signatures below are placeholders. The test checks the actual
// signature with the new key. Join wrapped lines without adding a newline.
//
// Request 1 - expired inventory
//
// POST /app/home/device_list HTTP/1.1
// Host: ru.api.io.mi.com
// User-Agent: Android-7.1.1-1.0.0-ONEPLUS A3010-136-AAAAAAAAAAAAA APP/xiaomi.smarthome APPV/62830
// x-xiaomi-protocal-flag-cli: PROTOCAL-HTTP2
// mishop-client-id: 180100041079
// Cookie: sdkVersion=accountsdk-18.8.15; deviceId=android_test; userId=42;
//   serviceToken=test-token; yetAnotherServiceToken=test-token; locale=en; channel=MI_APP_STORE
// Content-Type: application/x-www-form-urlencoded
//
// _nonce=OLD_NONCE&data=%7B%22getHuamiDevices%22%3A0%2C%22getVirtualModel%22%3Afalse%7D
//   &signature=OLD_SIGNATURE
//
// HTTP/1.1 426 Upgrade Required
// Content-Type: application/json
//
// {"code":0,"message":"SERVICETOKEN_EXPIRED"}
//
// Request 2 - token login, with the numeric account ID returned by Xiaomi
//
// GET /pass/serviceLogin?sid=xiaomiio&_json=true HTTP/1.1
// Host: account.xiaomi.com
// User-Agent: Android-7.1.1-1.0.0-ONEPLUS A3010-136-AAAAAAAAAAAAA APP/xiaomi.smarthome APPV/62830
// Cookie: deviceId=android_test; userId=42; passToken=demo-pass
//
// HTTP/1.1 200 OK
// Content-Type: application/json
// Set-Cookie: passToken=rotated; Path=/pass; Secure; HttpOnly
//
// &&&START&&&{"code":0,"userId":42,"ssecurity":"bmV3LWtleQ==",
//   "location":"https://sts.api.io.mi.com/sts?userId=42&ticket=demo"}
//
// Request 3 - STS exchange, without the account cookies
//
// GET /sts?userId=42&ticket=demo HTTP/1.1
// Host: sts.api.io.mi.com
// User-Agent: Android-7.1.1-1.0.0-ONEPLUS A3010-136-AAAAAAAAAAAAA APP/xiaomi.smarthome APPV/62830
//
// HTTP/1.1 200 OK
// Content-Type: application/json
// Set-Cookie: serviceToken=fresh; Domain=.mi.com; Path=/
//
// {}
//
// Request 4 - verify both new credentials in the original region
//
// POST /app/home/device_list HTTP/1.1
// Host: ru.api.io.mi.com
// User-Agent: Android-7.1.1-1.0.0-ONEPLUS A3010-136-AAAAAAAAAAAAA APP/xiaomi.smarthome APPV/62830
// x-xiaomi-protocal-flag-cli: PROTOCAL-HTTP2
// mishop-client-id: 180100041079
// Cookie: sdkVersion=accountsdk-18.8.15; deviceId=android_test; userId=42;
//   serviceToken=fresh; yetAnotherServiceToken=fresh; locale=en; channel=MI_APP_STORE
// Content-Type: application/x-www-form-urlencoded
//
// _nonce=NEW_NONCE&data=%7B%22getHuamiDevices%22%3A0%2C%22getVirtualModel%22%3Afalse%7D
//   &signature=NEW_SIGNATURE
//
// HTTP/1.1 200 OK
// Content-Type: application/json
//
// {"code":0,"result":{"list":[]}}

use super::{devices::inventory, fixtures::*, mock_transport::response};
use crate::{
    transport::{HttpBody, HttpMethod},
    HttpResponse, RenewalError, SessionExpired, TransportError,
};
use serde_json::{json, Value};
use url::form_urlencoded;

const TARGET: &str = "https://sts.api.io.mi.com/sts?userId=42&ticket=demo";
const EXPIRED: &str = r#"{"code":0,"message":"SERVICETOKEN_EXPIRED"}"#;

fn credentials() -> Value {
    json!({"code":0,"userId":42,"ssecurity":"bmV3LWtleQ==","location":TARGET})
}

fn fresh_token() -> HttpResponse {
    response(200, "{}").set_cookie("serviceToken=fresh; Domain=.mi.com; Path=/")
}

async fn expired_client(steps: Vec<HttpResponse>) -> Client {
    let mut script = vec![
        sign(),
        response(
            200,
            &json!({"code":0,"userId":42,"ssecurity":KEY,"location":STS,"passToken":"demo-pass"})
                .to_string(),
        ),
        token(),
        response(426, EXPIRED),
    ];
    script.extend(steps);
    let mut mi = client(script);
    mi.login(USER, PASSWORD).await.unwrap();
    mi
}

async fn renew(mi: &Client) -> Result<Client, RenewalError> {
    let error = mi.get_devices(None, Some("ru")).await.unwrap_err();
    let mut published = None;
    let devices = mi
        .renew(
            error.downcast_ref::<SessionExpired>().unwrap(),
            mi,
            "ru",
            async |fresh| {
                published = Some(fresh);
                true
            },
        )
        .await;
    if devices.is_err() {
        assert!(published.is_none());
    }
    assert!(devices?.is_empty());
    Ok(published.unwrap())
}

#[tokio::test]
async fn token_login_verifies_the_fresh_pair_and_rotates_only_the_optional_cookie() {
    for (cookie, expected) in [
        ("passToken=rotated; Path=/pass; Secure; HttpOnly", "rotated"),
        ("passToken=ignored; Path=/elsewhere", "demo-pass"),
        ("passToken=ignored; Domain=mi.com", "demo-pass"),
        ("passToken=deleted; Path=/", "demo-pass"),
        ("passToken=gone; Path=/; Max-Age=0", "demo-pass"),
        ("passToken=; Path=/", "demo-pass"),
        ("other=unrelated", "demo-pass"),
    ] {
        let mi = expired_client(vec![
            response(200, &format!("&&&START&&&{}", credentials())).set_cookie(cookie),
            fresh_token(),
            inventory(vec![]),
        ])
        .await;
        let fresh = renew(&mi).await.unwrap();
        let session = fresh.session.as_ref().unwrap();
        assert_eq!(session.pass_token.as_deref(), Some(expected));
        assert_eq!(session.service_token, "fresh");
        assert_eq!(session.ssecurity, b"new-key");
        assert_eq!(fresh.country, "ru");
        assert_eq!(fresh.client_id, mi.client_id);
        assert_eq!(fresh.user_agent, mi.user_agent);
        assert_eq!(mi.session.as_ref().unwrap().service_token, "test-token");
        let requests = mi.transport.finish();
        assert_eq!(requests.len(), 7);
        let login = &requests[4];
        assert_eq!(login.method, HttpMethod::Get);
        assert_eq!(login.url, "https://account.xiaomi.com/pass/serviceLogin");
        assert_eq!(
            login.query,
            [
                ("sid".into(), "xiaomiio".into()),
                ("_json".into(), "true".into())
            ]
        );
        assert!(matches!(login.body, HttpBody::None));
        assert_eq!(
            login.header_value("Cookie"),
            "deviceId=android_test; userId=42; passToken=demo-pass"
        );
        assert_eq!(requests[5].url, TARGET);
        assert!(!requests[5].headers.iter().any(|(name, _)| name == "Cookie"));
        for (i, req) in requests.iter().enumerate() {
            assert_eq!(req.header_value("User-Agent"), mi.user_agent);
            assert!(!req.url.contains("demo-pass"));
            if i != 4 {
                assert!(req.headers.iter().all(|(_, v)| !v.contains("passToken")));
            }
        }
        let verify = &requests[6];
        assert_eq!(verify.url, "https://ru.api.io.mi.com/app/home/device_list");
        assert_eq!(verify.cookie("serviceToken"), Some("fresh"));
        let HttpBody::Raw { data, .. } = &verify.body else {
            panic!()
        };
        let values = form_urlencoded::parse(data.as_bytes())
            .into_owned()
            .collect::<std::collections::HashMap<_, _>>();
        let nonce = &values["_nonce"];
        let signed = mi.signed_nonce(b"new-key", nonce).unwrap();
        let signature = mi
            .generate_signature(
                "/home/device_list",
                &signed,
                nonce,
                &json!({"data":{"getVirtualModel":false,"getHuamiDevices":0}}),
            )
            .unwrap();
        assert_eq!(signature, values["signature"]);
    }
}

#[tokio::test]
async fn verification_redirect_supplies_a_scoped_cookie_and_json_can_rotate_it() {
    let mut script = email_login();
    script[7] = end().set_cookie("passToken=redirect; Domain=.xiaomi.com; Path=/");
    let mut data = credentials();
    data["passToken"] = json!("next");
    script.extend([
        response(426, EXPIRED),
        response(200, &data.to_string()).set_cookie("passToken=deleted; Max-Age=0"),
        fresh_token(),
        inventory(vec![]),
    ]);
    let mut mi = client(script);
    login(&mut mi, USER, &[EMAIL]).await.unwrap();
    let fresh = renew(&mi).await.unwrap();
    assert_eq!(fresh.session.unwrap().pass_token.as_deref(), Some("next"));
    assert_eq!(
        mi.transport.finish()[10].cookie("passToken"),
        Some("redirect")
    );
}

#[tokio::test]
async fn unusable_or_missing_optional_tokens_do_not_block_login_or_attempt_renewal() {
    for value in [
        json!(""),
        json!("deleted"),
        json!("a".repeat(4097)),
        json!("bad; extra=cookie"),
        json!("bad\nheader"),
        json!(23),
        Value::Null,
    ] {
        let mut data = credentials();
        data["passToken"] = value;
        let mut mi = client(vec![
            sign().set_cookie("passToken=bootstrap; Path=/"),
            response(200, &data.to_string()),
            token(),
            response(426, EXPIRED),
        ]);
        mi.login(USER, PASSWORD).await.unwrap();
        assert!(mi.session.as_ref().unwrap().pass_token.is_none());
        assert_eq!(renew(&mi).await.err(), Some(RenewalError::SignIn));
        assert_eq!(mi.transport.finish().len(), 4);
    }
}

#[tokio::test]
async fn rejected_or_interactive_login_does_not_follow_a_link_or_submit_credentials() {
    for (key, value) in [
        ("code", json!(70002)),
        ("code", json!("0")),
        ("sid", json!("other")),
        ("securityStatus", json!(16)),
        ("userId", Value::Null),
        ("userId", json!(43)),
        ("userId", json!("+42")),
        ("deviceId", json!("android_other")),
        ("ssecurity", json!("")),
        ("ssecurity", json!("!")),
        ("notificationUrl", json!("/identity/check")),
        ("captchaUrl", json!("/pass/getCode")),
        ("location", json!("https://other.invalid/sts")),
        (
            "location",
            json!("https://sts.api.io.mi.com/sts?userId=42&userId=43"),
        ),
        (
            "location",
            json!("https://sts.api.io.mi.com/sts?passToken=SENTINEL"),
        ),
    ] {
        let mut data = credentials();
        data[key] = value;
        let mi = expired_client(vec![response(200, &data.to_string())]).await;
        assert_eq!(renew(&mi).await.err(), Some(RenewalError::SignIn));
        assert_eq!(mi.transport.finish().len(), 5);
    }
}

#[tokio::test]
async fn failures_at_each_exchange_leave_old_credentials_untouched_and_never_recurse() {
    use RenewalError::*;
    let ok = || response(200, &credentials().to_string());
    for (script, expected) in [
        (vec![ok().set_cookie("userId=43; Path=/")], SignIn),
        (
            vec![ok().set_cookie("deviceId=android_other; Path=/")],
            SignIn,
        ),
        (vec![response(403, "")], RetryLater),
        (vec![response(302, "redirect")], RetryLater),
        (vec![response(407, "intermediary")], RetryLater),
        (vec![response(200, "{}")], RetryLater),
        (vec![ok(), response(200, "{}")], RetryLater),
        (
            vec![ok(), response(200, "<html>Network login</html>")],
            RetryLater,
        ),
        (vec![ok(), response(403, "Forbidden")], RetryLater),
        (vec![ok(), response(404, "Not found")], RetryLater),
        (vec![ok(), redirect("/done"), response(200, "")], RetryLater),
        (vec![ok(), response(401, "")], SignIn),
        (vec![ok(), response(403, r#"{"code":70002}"#)], SignIn),
        (
            vec![ok(), response(200, r#"{"securityStatus":16}"#)],
            SignIn,
        ),
        (vec![ok(), response(200, EXPIRED)], SignIn),
        (vec![ok(), response(404, r#"{"userId":43}"#)], SignIn),
        (
            vec![ok(), response(200, "{}").set_cookie("userId=43")],
            SignIn,
        ),
        (vec![ok(), fresh_token().set_cookie("userId=43")], SignIn),
        (vec![ok(), redirect("https://other.invalid/")], SignIn),
        (vec![ok(), fresh_token(), response(426, EXPIRED)], SignIn),
        (
            vec![ok(), fresh_token(), response(426, "Upgrade")],
            RetryLater,
        ),
        (
            vec![
                ok(),
                fresh_token(),
                response(200, r#"{"code":1,"result":{"list":[]}}"#),
            ],
            RetryLater,
        ),
        (vec![ok(), fresh_token(), response(200, "{}")], RetryLater),
        (vec![ok(), response(503, "SENTINEL")], RetryLater),
        (vec![response(502, "SENTINEL")], RetryLater),
    ] {
        let mi = expired_client(script).await;
        assert_eq!(renew(&mi).await.err(), Some(expected));
        assert_eq!(mi.session.as_ref().unwrap().service_token, "test-token");
        mi.transport.finish();
    }
    for steps in [vec![], vec![ok()], vec![ok(), fresh_token()]] {
        let mi = expired_client(steps).await;
        mi.transport.append_failure(TransportError::Connection);
        assert_eq!(renew(&mi).await.err(), Some(RetryLater));
        mi.transport.finish();
    }
}
