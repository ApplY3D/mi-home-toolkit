use super::{fixtures::*, mock_transport::ScriptedTransport};
use crate::{CookieJar, HttpTransport, ReqwestTransport};
use url::Url;

#[tokio::test]
async fn initial_cookies_reach_the_script_and_native_request() {
    let mut mi = client(vec![sign(), direct(), token()]);
    mi.login(USER, PASSWORD).await.unwrap();
    let mut sent = mi.transport.finish().into_iter();
    let first = sent.next().unwrap();
    assert_eq!(first.cookie("userId"), Some(USER));
    assert_eq!(first.cookie("deviceId"), Some("android_test"));

    // Inspect the native request just before dispatch. No socket is opened.
    let transport = ReqwestTransport::new().unwrap();
    let request = transport.prepare(first).build().unwrap();
    assert_eq!(request.url().path(), "/pass/serviceLogin");
    let cookies = request.headers()["cookie"]
        .to_str()
        .unwrap()
        .split("; ")
        .collect::<Vec<_>>();
    assert!(cookies.contains(&"deviceId=android_test"));
    assert!(cookies.contains(&"userId=sample@example.invalid"));
    assert_eq!(sent.next().unwrap().cookie("deviceId"), Some("wb_test"));
    assert!(!sent
        .next()
        .unwrap()
        .headers
        .iter()
        .any(|(k, _)| k == "Cookie"));
}

fn check_jar<J: CookieJar>() {
    let jar = J::default();
    let origin = Url::parse("https://account.xiaomi.com/identity/list").unwrap();
    let sibling = Url::parse("https://other.xiaomi.com/identity/list").unwrap();
    let unrelated = Url::parse("https://notxiaomi.com/identity/list").unwrap();
    jar.add_cookie("userId=hint; Path=/", &origin);
    jar.add_cookie("userId=42; Domain=.xiaomi.com; Path=/", &origin);
    assert_eq!(jar.cookie_header(&origin).matches("userId=").count(), 2);
    assert_eq!(jar.cookie_header(&sibling), "userId=42");
    assert_eq!(jar.cookie_header(&unrelated), "");
    jar.add_cookie("userId=; Max-Age=0; Path=/", &origin);
    assert_eq!(jar.cookie_header(&origin), "userId=42");
    jar.add_cookie("identity_session=value; Secure; Path=/identity", &origin);
    assert!(jar
        .cookie_header(&origin)
        .contains("identity_session=value"));
    for other in [
        "/identity2",
        "/pass/serviceLogin",
        "http://account.xiaomi.com/identity/list",
    ] {
        assert_eq!(jar.cookie_header(&origin.join(other).unwrap()), "userId=42");
    }
    jar.add_cookie("identity_session=; Max-Age=0; Path=/identity", &origin);
    assert_eq!(jar.cookie_header(&origin), "userId=42");
}

#[test]
fn cookie_scope_and_deletion_in_the_shared_reqwest_jar() {
    check_jar::<<ReqwestTransport as HttpTransport>::Jar>();
    check_jar::<<ScriptedTransport as HttpTransport>::Jar>();
}

#[tokio::test]
async fn numeric_login_hint_never_becomes_the_account_id() {
    for username in [USER, "5550100"] {
        let mut mi = client(email_login());
        login(&mut mi, username, &[EMAIL]).await.unwrap();
        assert_eq!(mi.session.as_ref().unwrap().user_id, "42");
        assert_eq!(mi.transport.finish()[0].cookie("userId"), Some(username));

        let mut responses = email_login();
        responses[7] =
            redirect(STS).with("extension-pragma", &format!(r#"{{"ssecurity":"{KEY}"}}"#));
        responses.pop();
        let mut mi = client(responses);
        let err = login(&mut mi, username, &[EMAIL]).await.unwrap_err();
        assert!(err.to_string().contains("userId"));
        assert!(mi.session.is_none());
    }
}

#[tokio::test]
async fn intermediate_redirects_set_and_rotate_scoped_cookies() {
    let mut responses = email_login();
    responses.insert(
        2,
        redirect("/identity/entry").set_cookie("flow=test; Path=/identity"),
    );
    responses[7] = redirect(END).set_cookie("userId=42; Domain=.xiaomi.com; Path=/");
    responses[8] = redirect(STS).with("extension-pragma", &format!(r#"{{"ssecurity":"{KEY}"}}"#));
    responses[9] = redirect("/done").set_cookie("serviceToken=intermediate; Path=/");
    responses.push(super::mock_transport::response(200, "ok"));
    let mut mi = client(responses);
    login(&mut mi, "5550100", &[EMAIL]).await.unwrap();
    let session = mi.session.unwrap();
    assert_eq!(session.user_id, "42");
    assert_eq!(session.service_token, "intermediate");
    let sent = mi.transport.finish();
    assert_eq!(sent[3].cookie("flow"), Some("test"));
    assert_eq!(sent[7].cookie("identity_session"), Some("verified"));
    assert_eq!(sent[8].cookie("userId"), Some("42"));
    assert_eq!(sent[8].cookie("flow"), None);
    assert_eq!(sent[10].cookie("serviceToken"), Some("intermediate"));
    assert_eq!(sent[10].cookie("userId"), None);
}
