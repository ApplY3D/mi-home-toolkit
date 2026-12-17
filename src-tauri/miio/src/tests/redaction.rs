use super::{fixtures::*, mock_transport::response};
use crate::{reqwest_transport::filter_http_logs, HttpRequest, HttpTransport, ReqwestTransport};
use log::{Log, Metadata, Record};
use std::sync::Mutex;

struct Capture(Mutex<Vec<String>>);
static LOG: Capture = Capture(Mutex::new(vec![]));

impl Log for Capture {
    fn enabled(&self, metadata: &Metadata) -> bool {
        filter_http_logs(metadata)
    }
    fn log(&self, record: &Record) {
        if self.enabled(record.metadata()) {
            self.0.lock().unwrap().push(record.args().to_string());
        }
    }
    fn flush(&self) {}
}

fn assert_safe(error: anyhow::Error, detail: &str) {
    assert!(error.to_string().contains(detail), "{error}");
    assert!(!format!("{error:#}\n{error:?}").contains("SENTINEL"));
}

#[tokio::test]
async fn login_and_cloud_errors_and_desktop_logs_do_not_leak_secrets() {
    log::set_logger(&LOG).unwrap();
    log::set_max_level(log::LevelFilter::Trace);
    log::debug!("capture active");
    log::debug!(target: "reqwest::redirect", "SENTINEL-url");
    let mut responses = email_login();
    responses[0] = response(200, r#"{"_sign":"SENTINEL-sign"}"#);
    responses[1] = response(
        200,
        r#"{"notificationUrl":"https://account.xiaomi.com/fe/service/identity/authStart?context=SENTINEL-context"}"#,
    );
    responses[7] = end().set_cookie("passToken=SENTINEL-pass; Path=/");
    responses[8] = response(200, "ok").set_cookie("serviceToken=SENTINEL-token; Path=/");
    responses.extend([
        response(426, r#"{"message":"SENTINEL-response"}"#),
        response(200, r#"{"error":{"message":"SENTINEL-error","code":3}}"#),
        response(
            200,
            r#"{"result":{"list":[{"adminFlag":"SENTINEL-device"}]}}"#,
        ),
    ]);
    let mut mi = client(responses);
    login(
        &mut mi,
        "SENTINEL@example.invalid",
        &[("8", "", Some("SENTINEL-ticket"))],
    )
    .await
    .unwrap();
    assert_safe(mi.get_devices(None, None).await.unwrap_err(), "426");
    assert_safe(
        mi.call_device("SENTINEL-did", "SENTINEL-command", None, None)
            .await
            .unwrap_err(),
        "error 3",
    );
    assert_safe(
        mi.get_devices(None, None).await.unwrap_err(),
        "Invalid device list",
    );
    mi.transport
        .append_failure(crate::TransportError::Connection);
    let renewal = mi
        .renew(&crate::SessionExpired, &mi, "cn", async |_| {
            panic!("unexpected publication")
        })
        .await;
    assert_eq!(renewal.unwrap_err(), crate::RenewalError::RetryLater);
    mi.transport.append_failure(crate::TransportError::Request);
    assert_safe(mi.get_devices(None, None).await.unwrap_err(), "network");

    for (step, reply, detail) in [
        (
            1,
            response(200, r#"{"code":999,"description":"SENTINEL-body"}"#),
            "999",
        ),
        (
            1,
            response(
                200,
                r#"{"notificationUrl":"https://example.invalid/?context=SENTINEL-url"}"#,
            ),
            "redirect",
        ),
        (
            4,
            response(200, r#"{"code":70022,"tips":"SENTINEL-tips"}"#),
            "70022",
        ),
        (
            5,
            response(200, r#"{"code":999,"message":"SENTINEL-verify"}"#),
            "999",
        ),
        (
            7,
            redirect(STS).with("extension-pragma", "SENTINEL-pragma"),
            "extension-pragma",
        ),
    ] {
        let mut script = email_login();
        script.truncate(step);
        script.push(reply);
        let mut mi = client(script);
        let prompts: &[_] = if step >= 5 { &[EMAIL] } else { &[] };
        assert_safe(login(&mut mi, USER, prompts).await.unwrap_err(), detail);
    }

    // The invalid port fails in the request builder, before any network I/O.
    let native = ReqwestTransport::new().unwrap();
    let invalid = HttpRequest::get("https://example.invalid:invalid/?code=SENTINEL-url");
    assert_safe(
        native.execute(invalid).await.err().unwrap().into(),
        "network",
    );

    let messages = LOG.0.lock().unwrap();
    assert!(messages.iter().any(|line| line == "capture active"));
    assert!(!messages.iter().any(|line| line.contains("SENTINEL")));
}
