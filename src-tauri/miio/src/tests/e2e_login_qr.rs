// Entirely synthetic, never captured from a Xiaomi account. The xiaomiio
// request, local rendering of loginUrl, poll and credentials follow
// merdok/homebridge-miot db51612 (lib/protocol/MiCloud.js and cli/commands/cloud/login.js).
// Do1e/mijia-api 2cc61f2 uses a different service (mijia). Its QR flow and
// eyaeya/xiaomi-central-hub-gateway-cli#216 corroborate the long-poll sequence.
// Ticket shapes, timings, cookies and error cases are assumptions.
// Join wrapped lines without a newline. Timestamps, nonce and signature stand
// in for generated values. The test verifies the actual signature.
//
// Request 1 - issue a ticket, without a username or saved credentials
//
// GET /longPolling/loginUrl?_qrsize=480&qs=%3Fsid%3Dxiaomiio%26_json%3Dtrue
//   &callback=https%3A%2F%2Fsts.api.io.mi.com%2Fsts&_hasLogo=false&sid=xiaomiio
//   &serviceParam=&_locale=en_US&_dc=1700000000000 HTTP/1.1
// Host: account.xiaomi.com
// User-Agent: Android-7.1.1-1.0.0-ONEPLUS A3010-136-AAAAAAAAAAAAA APP/xiaomi.smarthome APPV/62830
// Cookie: deviceId=android_test
//
// HTTP/1.1 200 OK
// Content-Type: application/json
// Set-Cookie: flow=dummy; Domain=.account.xiaomi.com; Path=/lp; Secure
//
// &&&START&&&{"code":0,"timeout":120,"timeInterval":3,
//   "qr":"https://account.xiaomi.com/pass/qr/login?ticket=demo&dc=c3&sid=xiaomiio",
//   "loginUrl":"https://c3.account.xiaomi.com/longPolling/login?ticket=demo&dc=c3&sid=xiaomiio&ts=42",
//   "lp":"https://c3.lp.account.xiaomi.com/lp/s?k=dummy%2Bkey"}
//
// Request 2 - render loginUrl locally and hold one GET open for confirmation
//
// GET /lp/s?k=dummy%2Bkey&_=1700000000001 HTTP/1.1
// Host: c3.lp.account.xiaomi.com
// User-Agent: Android-7.1.1-1.0.0-ONEPLUS A3010-136-AAAAAAAAAAAAA APP/xiaomi.smarthome APPV/62830
// Cookie: flow=dummy
//
// HTTP/1.1 200 OK
// Content-Type: application/json
//
// &&&START&&&{"code":0,"userId":42,"ssecurity":"dGVzdC1zZWNyZXQta2V5IQ==",
//   "passToken":"demo-pass","location":"https://sts.api.io.mi.com/sts?userId=42&ticket=demo"}
//
// Request 3 - exchange the approved ticket
//
// GET /sts?userId=42&ticket=demo HTTP/1.1
// Host: sts.api.io.mi.com
// User-Agent: Android-7.1.1-1.0.0-ONEPLUS A3010-136-AAAAAAAAAAAAA APP/xiaomi.smarthome APPV/62830
//
// HTTP/1.1 200 OK
// Content-Type: application/json
// Set-Cookie: serviceToken=test-token; Domain=.mi.com; Path=/
//
// {}
//
// Request 4 - verify in the selected region before publication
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
// _nonce=DUMMY_NONCE&data=%7B%22getHuamiDevices%22%3A0%2C%22getVirtualModel%22%3Afalse%7D
//   &signature=DUMMY_SIGNATURE
//
// HTTP/1.1 200 OK
// Content-Type: application/json
//
// {"code":0,"result":{"list":[]}}

use super::{
    devices::{assert_request, inventory},
    fixtures::*,
    mock_transport::response,
};
use crate::{
    transport::HttpMethod, HttpResponse, LoginIssue, ReqwestTransport, TransportError, BASE64,
};
use base64::Engine;
use serde_json::{json, Value};
use std::{cell::RefCell, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    time::Instant,
};

const SCAN: &str =
    "https://c3.account.xiaomi.com/longPolling/login?ticket=demo&dc=c3&sid=xiaomiio&ts=42";
const POLL: &str = "https://c3.lp.account.xiaomi.com/lp/s?k=dummy%2Bkey";
const LOCATION: &str = "https://sts.api.io.mi.com/sts?userId=42&ticket=demo";

fn issued() -> Value {
    json!({"code":0, "timeout":120, "timeInterval":3, "loginUrl":SCAN, "lp":POLL,
        "qr":"https://account.xiaomi.com/pass/qr/login?ticket=demo&dc=c3&sid=xiaomiio"})
}

fn approved() -> Value {
    json!({"code":0, "userId":42, "ssecurity":KEY, "passToken":"demo-pass", "location":LOCATION})
}

fn reply(data: Value) -> HttpResponse {
    response(200, &format!("&&&START&&&{data}"))
}

#[tokio::test]
async fn qr_sign_in_renders_only_the_scan_url_and_verifies_the_approved_pair() {
    let mut mi = client(vec![
        reply(issued()).set_cookie("flow=dummy; Domain=.account.xiaomi.com; Path=/lp; Secure"),
        reply(approved()),
        token(),
        inventory(vec![]),
    ]);
    let events = RefCell::new(Vec::new());
    let devices = mi
        .login_qr("ru", |event| {
            events
                .borrow_mut()
                .push(serde_json::to_value(event).unwrap());
            true
        })
        .await
        .unwrap();
    assert!(devices.is_empty());
    let svg = qrcode::QrCode::new(SCAN)
        .unwrap()
        .render::<qrcode::render::svg::Color>()
        .build();
    assert_eq!(
        events.into_inner(),
        [
            json!({"kind":"Scan","image":format!("data:image/svg+xml;base64,{}", BASE64.encode(svg))}),
            json!({"kind":"Verifying"}),
        ]
    );
    assert_eq!(
        mi.session.as_ref().unwrap().pass_token.as_deref(),
        Some("demo-pass")
    );
    let sent = mi.transport.finish();
    assert_eq!(sent.len(), 4);
    for req in &sent[..3] {
        assert_eq!(req.method, HttpMethod::Get);
        assert_user_agent(req);
    }
    assert_eq!(
        sent[0].url,
        "https://account.xiaomi.com/longPolling/loginUrl"
    );
    assert_eq!(sent[0].header_value("Cookie"), "deviceId=android_test");
    assert_eq!(sent[0].query.len(), 8);
    let params: Vec<_> = sent[0].query[..7]
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    assert_eq!(
        params,
        [
            ("_qrsize", "480"),
            ("qs", "?sid=xiaomiio&_json=true"),
            ("callback", "https://sts.api.io.mi.com/sts"),
            ("_hasLogo", "false"),
            ("sid", "xiaomiio"),
            ("serviceParam", ""),
            ("_locale", "en_US")
        ]
    );
    assert_eq!(sent[1].url, POLL);
    assert_eq!(sent[1].header_value("Cookie"), "flow=dummy");
    assert_eq!(sent[1].query.len(), 1);
    for (req, key) in [(&sent[0], "_dc"), (&sent[1], "_")] {
        let (name, stamp) = req.query.last().unwrap();
        assert_eq!(name, key);
        assert!(stamp.parse::<u64>().is_ok());
    }
    assert_eq!(sent[2].url, LOCATION);
    assert_eq!(sent[2].headers.len(), 1);
    assert_request(
        &mi,
        &sent[3],
        "/home/device_list",
        json!({"getVirtualModel":false,"getHuamiDevices":0}),
    );
    assert_eq!(sent[3].cookie("passToken"), None);
}

async fn fails(script: Vec<HttpResponse>) -> anyhow::Error {
    let mut mi = client(script);
    let err = mi.login_qr("cn", |_| true).await.unwrap_err();
    assert!(!format!("{err:#} {err:?}").contains("SENTINEL"));
    assert!(mi.session.is_none());
    mi.transport.finish();
    err
}

fn regional_ticket(dc: &str) -> Value {
    json!({"loginUrl": SCAN.replace("c3", dc), "lp": POLL.replace("c3", dc)})
}

// The eu and ru scan hosts appear in public reports (see recordings.md).
// The paired poll hosts, keys and approvals here are synthetic.
#[tokio::test]
async fn qr_poll_follows_the_scan_region_and_preserves_the_device_server() {
    for dc in ["eu", "ru", "a", "a123456789abcdef"] {
        let mut mi = client(vec![
            reply(regional_ticket(dc)),
            reply(approved()),
            token(),
            inventory(vec![]),
        ]);
        mi.login_qr("us", |_| true).await.unwrap();
        let sent = mi.transport.finish();
        assert_eq!(sent[1].url, POLL.replace("c3", dc));
        assert_eq!(sent[1].method, HttpMethod::Get);
        assert_eq!(sent[3].url, "https://us.api.io.mi.com/app/home/device_list");
    }
}

#[tokio::test]
async fn invalid_data_centre_labels_fail_even_when_both_hosts_match() {
    for dc in [
        "",
        "e.u",
        "EU",
        "1eu",
        "eu-",
        "eu_1",
        "xn--bcher-kva",
        "é",
        "a123456789abcdefg",
    ] {
        let mut mi = client(vec![reply(regional_ticket(dc))]);
        mi.login_qr("us", |_| panic!("unexpected display"))
            .await
            .unwrap_err();
        assert_eq!(mi.transport.finish().len(), 1);
    }
}

#[tokio::test]
async fn untrusted_or_ambiguous_tickets_never_reach_display_or_poll() {
    for (key, value) in [
        ("lp", POLL.replace("https:", "http:")),
        ("lp", POLL.replace("c3.", "ak.")),
        ("lp", POLL.replace("c3.", "C3.")),
        ("lp", POLL.replace(".lp.", ".lp-")),
        ("lp", POLL.replace("com/", "com.evil.invalid/")),
        ("lp", POLL.replace("/lp/s", "/pass/serviceLogin")),
        ("lp", POLL.replace("k=", "k=SENTINEL&k=")),
        ("lp", format!("{POLL}&passToken=SENTINEL")),
        ("lp", format!("{POLL}#SENTINEL")),
        ("lp", POLL.replace("com/", "com:444/")),
        ("lp", POLL.replace("com/", "com:443/")),
        ("loginUrl", SCAN.replace("com/", "com.evil.invalid/")),
        ("loginUrl", SCAN.replace("c3.", "SENTINEL@c3.")),
        ("loginUrl", SCAN.replace("c3.", "evil.")),
        ("loginUrl", SCAN.replace("xiaomiio", "mijia")),
        ("loginUrl", SCAN.replace("dc=c3", "dc=ak")),
        ("loginUrl", SCAN.replace("/login?", "/other?")),
        ("loginUrl", format!("{SCAN}&sid=xiaomiio")),
        ("loginUrl", format!("{SCAN}&ticket=other")),
        ("loginUrl", format!("{SCAN}&dc=c3")),
        ("loginUrl", format!("{SCAN}&callback=SENTINEL")),
        ("loginUrl", SCAN.replace("demo", "")),
        ("loginUrl", "javascript:SENTINEL".into()),
        ("timeout", "abc".into()),
    ] {
        let mut ticket = issued();
        ticket[key] = json!(value);
        let mut mi = client(vec![reply(ticket)]);
        let err = mi
            .login_qr("ru", |_| panic!("unexpected display"))
            .await
            .unwrap_err();
        assert!(!format!("{err:#}").contains("SENTINEL"));
        assert_eq!(mi.transport.finish().len(), 1);
    }
    fails(vec![redirect(POLL)]).await;
    fails(vec![reply(issued()), redirect(POLL)]).await;
    let mut mi = client(vec![reply(issued())]);
    assert!(mi.login_qr("cn", |_| false).await.is_err());
    assert_eq!(mi.transport.finish().len(), 1);
}

#[tokio::test]
async fn approval_requires_a_consistent_identity_valid_key_and_trusted_callback() {
    for (key, value) in [
        (
            "location",
            json!("https://example.invalid/sts?ticket=SENTINEL"),
        ),
        (
            "location",
            json!("https://sts.api.io.mi.com/other?ticket=SENTINEL"),
        ),
        ("location", json!(format!("{LOCATION}&passToken=SENTINEL"))),
        ("location", json!(format!("{LOCATION}&sid=mijia"))),
        ("location", json!(format!("{LOCATION}&userId=41"))),
        ("sid", json!("mijia")),
        ("deviceId", json!("SENTINEL")),
        ("userId", json!("042")),
        ("userId", Value::Null),
        ("ssecurity", json!("SENTINEL!")),
        ("ssecurity", Value::Null),
        ("code", json!(12345)),
        ("result", json!("error")),
        ("status", json!("pending")),
    ] {
        let mut data = approved();
        data[key] = value;
        fails(vec![reply(issued()), reply(data)]).await;
    }
    fails(vec![
        reply(issued()).set_cookie("deviceId=other; Path=/"),
        reply(approved()),
    ])
    .await;
    for target in [
        "/elsewhere",
        "/sts?sid=mijia",
        "/sts?userId=43",
        "https://example.invalid/sts",
    ] {
        fails(vec![reply(issued()), reply(approved()), redirect(target)]).await;
    }
    fails(vec![
        reply(issued()),
        reply(approved()).set_cookie("userId=43; Path=/"),
    ])
    .await;
    fails(vec![
        reply(issued()),
        reply(approved()),
        token().set_cookie("userId=43; Path=/"),
    ])
    .await;
    fails(vec![
        reply(issued()),
        reply(approved()),
        response(200, "{}"),
    ])
    .await;
    fails(vec![reply(issued()), response(200, "<html>SENTINEL")]).await;
}

#[tokio::test]
async fn no_remote_image_or_stale_renewal_cookie_and_no_replacement_on_failed_verification() {
    let mut issue = issued();
    issue["qr"] = json!("https://example.invalid/SENTINEL.svg");
    let mut data = approved();
    data["passToken"] = Value::Null;
    let mut mi = client(vec![
        reply(issue).set_cookie("passToken=untrusted; Domain=.xiaomi.com; Path=/"),
        reply(data).set_cookie("passToken=wrong-scope; Path=/"),
        redirect("/sts?ticket=second"),
        token(),
        inventory(vec![]),
        reply(issued()),
        reply(approved()),
        response(200, "").set_cookie("serviceToken=other"),
        response(426, r#"{"code":0,"message":"SERVICETOKEN_EXPIRED"}"#),
    ]);
    mi.login_qr("ru", |_| true).await.unwrap();
    assert!(!mi.can_renew());
    assert!(mi.login_qr("cn", |_| true).await.is_err());
    assert_eq!(mi.country, "ru");
    assert_eq!(mi.session.as_ref().unwrap().service_token, "test-token");
    assert!(!mi.can_renew());
    let sent = mi.transport.finish();
    assert_eq!(sent[1].url, POLL);
    assert_eq!(sent[1].headers.len(), 1);
}

#[tokio::test]
async fn denial_expiry_and_verification_are_terminal_even_with_usable_looking_credentials() {
    for (key, value, kind) in [
        (
            "notificationUrl",
            json!("https://example.invalid/SENTINEL"),
            "verification",
        ),
        ("captchaUrl", json!("/SENTINEL"), "verification"),
        ("securityStatus", json!(1), "verification"),
        ("code", json!(81003), "verification"),
        ("status", json!("denied"), "denied"),
        ("status", json!("expired"), "expired"),
    ] {
        let mut data = approved();
        data[key] = value;
        let err = fails(vec![reply(issued()), reply(data)]).await;
        let issue = err.downcast_ref::<LoginIssue>().unwrap();
        assert!(matches!(
            (kind, issue),
            ("verification", LoginIssue::VerificationRequired)
                | ("expired", LoginIssue::QrExpired)
                | ("denied", LoginIssue::QrRejected)
        ));
    }
}

#[tokio::test(start_paused = true)]
async fn pending_and_temporary_errors_wait_between_serial_polls_without_extending_expiry() {
    let mut issue = issued();
    issue["timeout"] = json!(5);
    issue["timeInterval"] = json!(0);
    let mut mi = client(vec![reply(issue), reply(json!({"status":"pending"}))]);
    mi.transport.append_failure(TransportError::Timeout);
    mi.transport.append_failure(TransportError::Connection);
    let start = Instant::now();
    let error = mi.login_qr("cn", |_| true).await.unwrap_err();
    assert!(matches!(error.downcast_ref(), Some(LoginIssue::QrExpired)));
    assert_eq!(start.elapsed().as_secs(), 5);
    assert_eq!(mi.transport.finish().len(), 4);
    let mut defaults = issued();
    defaults["timeInterval"] = Value::Null;
    defaults["timeout"] = Value::Null;
    let mut mi = client(vec![
        reply(defaults),
        reply(json!({"status":"waiting"})),
        reply(approved()),
        token(),
        inventory(vec![]),
    ]);
    let start = Instant::now();
    mi.login_qr("cn", |_| true).await.unwrap();
    assert_eq!(start.elapsed().as_secs(), 3);
    assert_eq!(mi.transport.finish().len(), 5);
}

#[tokio::test]
async fn malformed_qr_timings_never_fall_back_to_defaults() {
    for key in ["timeInterval", "timeout"] {
        for invalid in [json!(false), json!(""), json!(-1), json!(1.5), json!("5s")] {
            let mut data = issued();
            data[key] = invalid;
            fails(vec![reply(data)]).await;
        }
    }
}

#[tokio::test(start_paused = true)]
async fn transient_poll_errors_keep_the_same_ticket_and_do_not_repeat_approval() {
    for status in [408, 502, 503, 504] {
        let mut mi = client(vec![reply(issued()), response(status, "offline")]);
        mi.transport.append_failure(TransportError::Request);
        mi.transport.append_response(reply(approved()));
        mi.transport.append_response(token());
        mi.transport.append_response(inventory(vec![]));
        mi.login_qr("cn", |_| true).await.unwrap();
        let calls = mi.transport.finish();
        assert_eq!(calls.len(), 6);
        assert!(calls[1..4].iter().all(|c| c.url.starts_with(POLL)));
    }
}

#[tokio::test(start_paused = true)]
async fn connection_failures_have_a_retry_limit_and_a_new_attempt_uses_a_clean_jar() {
    let mut mi =
        client(vec![reply(issued()).set_cookie(
            "flow=SENTINEL; Domain=.account.xiaomi.com; Path=/",
        )]);
    for _ in 0..3 {
        mi.transport.append_failure(TransportError::Connection);
    }
    let start = Instant::now();
    let error = mi.login_qr("cn", |_| true).await.unwrap_err();
    assert!(matches!(
        error.downcast_ref(),
        Some(TransportError::Connection)
    ));
    assert_eq!(start.elapsed().as_secs(), 6);
    assert_eq!(mi.transport.finish().len(), 4);
    mi.transport.append_failure(TransportError::Request);
    assert!(mi.login_qr("ru", |_| true).await.is_err());
    let fresh = mi.transport.finish();
    assert_eq!(fresh[0].header_value("Cookie"), "deviceId=android_test");
}

#[tokio::test]
async fn renewal_cookie_must_come_from_the_approved_poll_and_match_the_account_scope() {
    let mut data = approved();
    data["passToken"] = Value::Null;
    let mut mi = client(vec![
        reply(issued()),
        reply(data).set_cookie("passToken=renew; Domain=.account.xiaomi.com; Path=/pass; Secure"),
        token(),
        inventory(vec![]),
    ]);
    mi.login_qr("ru", |_| true).await.unwrap();
    assert_eq!(
        mi.session.as_ref().unwrap().pass_token.as_deref(),
        Some("renew")
    );
    assert_eq!(mi.transport.finish().len(), 4);
}

#[tokio::test]
async fn a_poll_cookie_cannot_supply_or_leak_into_the_sts_exchange() {
    let mut mi = client(vec![
        reply(issued()).set_cookie("flow=SENTINEL; Domain=COM; Path=/sts"),
        reply(approved()).set_cookie("serviceToken=injected; Domain=.com; Path=/"),
        response(200, "{}"),
    ]);
    let error = mi.login_qr("ru", |_| true).await.unwrap_err();
    assert!(error.to_string().contains("missing serviceToken"));
    let sent = mi.transport.finish();
    assert!(sent[2].headers.iter().all(|(k, _)| k != "Cookie"));
    assert!(mi.session.is_none());
}

// Return only after reqwest has parsed HTTP 200. The missing final chunk
// stalls the body while the peer stays open. Closing it causes a decode error.
async fn unfinished_body() -> (reqwest::Response, TcpStream) {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut lines = BufReader::new(&mut stream).lines();
        while let Some(line) = lines.next_line().await.unwrap() {
            if line.is_empty() {
                break;
            }
        }
        stream
            .write_all(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n1\r\n{\r\n")
            .await
            .unwrap();
        stream
    });
    let response = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(2))
        .build()
        .unwrap()
        .get(format!("http://{address}/lp/s"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    (response, server.await.unwrap())
}

#[tokio::test]
async fn stalled_native_body_times_out_and_qr_polls_again_before_expiry() {
    let (response, _peer) = unfinished_body().await;
    // Use real I/O for the headers, then let Tokio advance the body deadline.
    tokio::time::pause();
    let Err(error) =
        tokio::time::timeout(Duration::from_secs(3), ReqwestTransport::receive(response))
            .await
            .unwrap()
    else {
        panic!("unexpected complete response");
    };
    assert!(matches!(error, TransportError::Timeout), "{error}");

    let mut mi = client(vec![reply(issued())]);
    mi.transport.append_failure(error);
    mi.transport.append_response(reply(approved()));
    mi.transport.append_response(token());
    mi.transport.append_response(inventory(vec![]));
    let started = Instant::now();
    mi.login_qr("ru", |_| true).await.unwrap();
    assert_eq!(started.elapsed().as_secs(), 3);
    let sent = mi.transport.finish();
    assert_eq!(sent.len(), 5);
    assert_eq!(sent[1].url, POLL);
    assert_eq!(sent[2].url, POLL);
}

#[tokio::test]
async fn truncated_native_body_is_still_a_response_error() {
    let (response, peer) = unfinished_body().await;
    drop(peer);
    assert!(matches!(
        ReqwestTransport::receive(response).await,
        Err(TransportError::Response)
    ));
}
