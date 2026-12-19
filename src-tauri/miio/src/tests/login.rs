use super::{fixtures::*, mock_transport::response};
use crate::{
    transport::HttpMethod::{Get, Post},
    HttpRequest, HttpResponse,
};
use serde_json::json;

// Known wire value for the dummy password, independent of the hash implementation.
const PASSWORD_HASH: &str = "36DFECB836CE4FF2F8AAEAC4DD9C036A";

pub(super) const WRONG_PASSWORD: &str = r#"&&&START&&&{"code":70016,"result":"error","_sign":"USER_SIGN","captchaUrl":null,"location":""}"#;

pub(super) fn assert_account_request(req: &HttpRequest) {
    assert_user_agent(req);
    assert_eq!(req.cookie("userId"), Some(USER));
    assert_eq!(req.cookie("deviceId"), Some("wb_test"));
    assert_eq!(req.cookie("pass_ua"), Some("web"));
    assert_eq!(req.cookie("uLocale"), Some("en_US"));
}

// Requests 1 and 2 are shared by the password, CAPTCHA and 2FA scenarios.
pub(super) fn assert_password_login(sent: &[HttpRequest]) {
    assert_eq!(sent[0].method, Get);
    assert_eq!(sent[0].url, "https://account.xiaomi.com/pass/serviceLogin");
    assert_user_agent(&sent[0]);
    assert_eq!(sent[0].cookie("userId"), Some(USER));
    assert_eq!(sent[0].cookie("deviceId"), Some("android_test"));
    assert_eq!(sent[1].method, Post);
    assert_eq!(
        sent[1].url,
        "https://account.xiaomi.com/pass/serviceLoginAuth2"
    );
    assert_account_request(&sent[1]);
    assert_eq!(sent[1].form_field("captCode"), None);
    for (key, value) in [("sid", "xiaomiio"), ("_json", "true"), ("_locale", "en_US")] {
        assert!(sent[0].query.contains(&(key.into(), value.into())));
    }
    for (key, value) in [
        ("hash", PASSWORD_HASH),
        ("user", USER),
        ("_json", "true"),
        ("sid", "xiaomiio"),
        ("callback", "https://sts.api.io.mi.com/sts"),
        ("qs", "%3Fsid%3Dxiaomiio%26_json%3Dtrue"),
        ("_sign", "sign-one"),
    ] {
        assert_eq!(sent[1].form_field(key), Some(value));
    }
}

#[tokio::test]
async fn final_sts_redirect_can_set_a_bare_token_at_a_nested_path() {
    let mut mi = client(vec![
        sign(),
        direct(),
        redirect("/login/complete"),
        response(200, "ok").set_cookie("serviceToken=final"),
    ]);
    mi.login(USER, PASSWORD).await.unwrap();
    assert_eq!(mi.session.unwrap().service_token, "final");
    let sent = mi.transport.finish();
    assert_eq!(sent.len(), 4);
    assert_eq!(sent[3].url, "https://sts.api.io.mi.com/login/complete");
}

#[tokio::test]
async fn sts_redirect_preserves_a_token_scoped_to_the_initial_path() {
    let mut mi = client(vec![
        sign(),
        direct(),
        redirect("/login/complete").set_cookie("serviceToken=first; Path=/sts"),
        response(200, "ok"),
    ]);
    mi.login(USER, PASSWORD).await.unwrap();
    assert_eq!(mi.session.unwrap().service_token, "first");
    let sent = mi.transport.finish();
    assert_eq!(sent.len(), 4);
    assert!(sent[3].headers.iter().all(|(key, _)| key != "Cookie"));
}

#[tokio::test]
async fn sts_redirect_checks_cookie_scope_and_account_at_both_paths() {
    for (first, last, expected) in [
        (
            redirect("/login/complete"),
            response(200, "ok").set_cookie("serviceToken=other; Path=/unrelated"),
            "STS: missing serviceToken",
        ),
        (
            redirect("/login/complete").set_cookie("userId=43; Path=/sts"),
            response(200, "ok").set_cookie("serviceToken=final"),
            "STS: mismatched userId",
        ),
        (
            redirect("/login/complete").set_cookie("serviceToken=first; Path=/sts"),
            response(200, "ok").set_cookie("userId=43"),
            "STS: mismatched userId",
        ),
        (
            redirect("/login/complete").set_cookie("serviceToken=first; Path=/sts"),
            response(200, "ok").set_cookie("serviceToken=final"),
            "Conflicting session cookies",
        ),
    ] {
        let mut mi = client(vec![sign(), direct(), first, last]);
        let err = mi.login(USER, PASSWORD).await.unwrap_err();
        assert_eq!(err.to_string(), expected);
        assert_eq!(mi.transport.finish().len(), 4);
        assert!(mi.session.is_none());
    }
}

async fn rejects_before_sts(auth: HttpResponse, expected: &str) {
    let mut mi = client(vec![sign(), auth]);
    let err = mi.login(USER, PASSWORD).await.unwrap_err();
    assert_eq!(err.to_string(), expected);
    assert_eq!(mi.transport.finish().len(), 2);
    assert!(mi.session.is_none());
}

#[tokio::test]
async fn direct_login_user_id_must_match_the_server_cookie() {
    rejects_before_sts(
        direct().set_cookie("userId=43; Domain=.xiaomi.com; Path=/"),
        "Mismatched userId",
    )
    .await;
}

#[tokio::test]
async fn duplicate_server_user_ids_must_agree_across_domains() {
    let auth = || direct().set_cookie("userId=42; Domain=.xiaomi.com; Path=/");
    let matching = auth().set_cookie("userId=42; Domain=.account.xiaomi.com; Path=/");
    let mut mi = client(vec![sign(), matching, token()]);
    mi.login(USER, PASSWORD).await.unwrap();
    assert_eq!(mi.session.unwrap().user_id, "42");
    assert_eq!(mi.transport.finish().len(), 3);

    let conflicting = auth().set_cookie("userId=43; Domain=.account.xiaomi.com; Path=/");
    rejects_before_sts(conflicting, "Conflicting session cookies").await;
}

#[tokio::test]
async fn sts_query_user_id_must_match_the_account() {
    rejects_before_sts(
        direct_to(&STS.replace("userId=42", "userId=43")),
        "STS: mismatched userId",
    )
    .await;
}

#[tokio::test]
async fn sts_origin_alone_does_not_authorize_another_path() {
    rejects_before_sts(
        direct_to("https://sts.api.io.mi.com/other"),
        "Unexpected STS path",
    )
    .await;
}

#[tokio::test]
async fn captcha_handler_receives_a_canonical_data_url_for_the_image_bytes() {
    const PNG: &str = concat!(
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVQI12NoAAAA",
        "ggCB3UNq9AAAAABJRU5ErkJggg==",
    );
    const GIF87: &str = "data:image/gif;base64,R0lGODdhAQABAPAAAICAgAAAACwAAAAAAQABAAACAkQBADs=";
    const GIF89: &str =
        "data:image/gif;base64,R0lGODlhAQABAPAAAICAgAAAACH5BAAAAAAALAAAAAABAAEAAAICRAEAOw==";
    for (expected, content_type) in [
        (IMAGE, Some("application/octet-stream")),
        (IMAGE, None),
        (IMAGE, Some("Image/JPEG; charset=binary")),
        (IMAGE, Some("image/jpg")),
        (PNG, None),
        (PNG, Some("image/png")),
        (GIF87, Some("Application/Octet-Stream; charset=binary")),
        (GIF89, Some("image/gif")),
    ] {
        let mut reply = image_body(expected).set_cookie("ick=fresh; Path=/");
        if let Some(mime) = content_type {
            reply = reply.with("Content-Type", mime);
        }
        let mut mi = client(vec![sign(), challenge(), reply]);
        let err = login(&mut mi, USER, &[(expected, "", None)])
            .await
            .unwrap_err();
        assert_eq!(err.to_string(), "Captcha cancelled by user");
        assert_eq!(mi.transport.finish().len(), 3);
        assert!(mi.session.is_none());
    }
}

#[tokio::test]
async fn invalid_captcha_types_or_bytes_stop_before_the_prompt() {
    for reply in [
        image_body(IMAGE).with("Content-Type", "text/html"),
        image_body(IMAGE).with("Content-Type", "image/svg+xml"),
        image_body(IMAGE).with("Content-Type", "image/webp"),
        image_body(IMAGE).with("Content-Type", "image/png"),
        response(200, "unknown"),
        response(200, "<html>").with("Content-Type", "application/octet-stream"),
        response(200, "<svg/>").with("Content-Type", "image/jpeg"),
        response(200, "PNG").with("Content-Type", "image/png"),
        response(200, "GIF").with("Content-Type", "image/gif"),
    ] {
        let mut mi = client(vec![
            sign(),
            challenge(),
            reply.set_cookie("ick=fresh; Path=/"),
        ]);
        let err = login(&mut mi, USER, &[]).await.unwrap_err();
        assert_eq!(err.to_string(), "Invalid CAPTCHA image type");
        assert_eq!(mi.transport.finish().len(), 3);
        assert!(mi.session.is_none());
    }
}

#[tokio::test]
async fn captcha_retries_use_the_new_ick_and_sign() {
    let mut mi = client(vec![
        sign(),
        challenge(),
        image("first"),
        response(
            200,
            r#"{"code":87001,"captchaUrl":"/pass/getCode","_sign":"sign-three"}"#,
        ),
        image("second"),
        direct(),
        token(),
    ]);
    login(
        &mut mi,
        USER,
        &[(IMAGE, "", Some("one")), (IMAGE, "", Some("two"))],
    )
    .await
    .unwrap();
    let sent = mi.transport.finish();
    for (index, ick, sign, answer) in [
        (3, "first", "sign-two", "one"),
        (5, "second", "sign-three", "two"),
    ] {
        assert_eq!(sent[index].method, Post);
        assert_eq!(sent[index].cookie("ick"), Some(ick));
        assert_eq!(sent[index].form_field("_sign"), Some(sign));
        assert_eq!(sent[index].form_field("captCode"), Some(answer));
    }
}

#[tokio::test]
async fn only_a_definite_rejection_is_reported_as_a_wrong_password() {
    for (replies, rejected) in [
        (vec![sign(), response(200, r#"{"code":70002}"#)], true),
        (vec![sign(), response(200, WRONG_PASSWORD), sign()], true),
        // A rejected CAPTCHA, an unknown code and a limit say nothing about it.
        (
            vec![sign(), response(200, r#"{"code":87001}"#), sign()],
            false,
        ),
        (vec![sign(), response(200, r#"{"code":20003}"#)], false),
        (vec![sign(), response(200, r#"{"code":70022}"#)], false),
        // Step 1 always answers 70016. Without a _sign it is only malformed.
        (vec![response(200, r#"{"code":70016}"#)], false),
    ] {
        let mut mi = client(replies);
        let error = mi.login(USER, PASSWORD).await.unwrap_err();
        assert_eq!(
            matches!(
                error.downcast_ref(),
                Some(crate::LoginIssue::InvalidCredentials)
            ),
            rejected,
            "{error:#}"
        );
        assert!(!format!("{error:#}").contains(PASSWORD));
        mi.transport.finish();
    }
}

#[tokio::test]
async fn captcha_during_refresh_retries_auth_with_fresh_sign() {
    let mut mi = client(vec![
        sign(),
        response(200, WRONG_PASSWORD),
        challenge(),
        image("fresh"),
        response(200, r#"{"_sign":"refreshed"}"#),
        direct(),
        token(),
    ]);
    login(&mut mi, USER, &[(IMAGE, "", Some("answer"))])
        .await
        .unwrap();
    let sent = mi.transport.finish();
    assert_eq!(sent[4].method, Get);
    assert!(sent[4]
        .query
        .contains(&("captCode".into(), "answer".into())));
    assert_eq!(sent[4].cookie("ick"), Some("fresh"));
    assert_eq!(sent[5].form_field("_sign"), Some("refreshed"));
    assert_eq!(sent[5].form_field("captCode"), None);
}

#[tokio::test]
async fn captcha_cancellation_and_repeated_challenges_are_bounded() {
    let mut mi = client(vec![sign(), challenge(), image("first")]);
    let err = login(&mut mi, USER, &[(IMAGE, "", None)])
        .await
        .unwrap_err();
    assert!(err.to_string().contains("cancelled"));
    assert_eq!(mi.transport.finish().len(), 3);
    for step_one in [true, false] {
        let mut responses = if step_one { vec![] } else { vec![sign()] };
        for _ in 0..3 {
            responses.extend([challenge(), image("dummy")]);
        }
        responses.push(challenge());
        let mut mi = client(responses);
        let err = login(&mut mi, USER, &[(IMAGE, "", Some("wrong")); 3])
            .await
            .unwrap_err();
        assert!(err.to_string().contains("Too many CAPTCHA"));
        assert_eq!(mi.transport.finish().len(), if step_one { 7 } else { 8 });
        assert!(mi.session.is_none());
    }
}

#[tokio::test]
async fn failed_new_login_keeps_the_complete_previous_session() {
    let mut mi = client(vec![
        sign(),
        direct(),
        token(),
        sign(),
        response(
            200,
            r#"{"code":0,"userId":43,"ssecurity":"ZGlmZmVyZW50","location":"https://sts.api.io.mi.com/sts"}"#,
        ),
        response(502, "failed").set_cookie("serviceToken=wrong"),
    ]);
    mi.login(USER, PASSWORD).await.unwrap();
    let err = mi
        .login("other@example.invalid", "other")
        .await
        .unwrap_err();
    assert!(err.to_string().contains("502"));
    let session = mi.session.unwrap();
    assert_eq!(session.user_id, "42");
    assert_eq!(session.ssecurity, b"test-secret-key!");
    assert_eq!(session.service_token, "test-token");
    let sent = mi.transport.finish();
    assert_eq!(sent[3].cookie("userId"), Some("other@example.invalid"));
    assert_eq!(sent[3].cookie("pass_ua"), None);
}

#[tokio::test]
async fn failed_end_request_after_wrong_password_is_a_separate_attempt() {
    let mut responses = vec![sign(), response(200, WRONG_PASSWORD), sign()];
    responses.extend(email_login().into_iter().take(7));
    let mut mi = client(responses);
    mi.transport.append_failure(crate::TransportError::Request);
    mi.login(USER, "wrong").await.unwrap_err();
    assert_eq!(mi.transport.count(), 3);
    let err = login(&mut mi, USER, &[EMAIL]).await.unwrap_err();
    assert!(err.to_string().contains("2FA end: network"));
    assert!(mi.session.is_none());
    let sent = mi.transport.finish();
    assert_eq!(sent.len(), 11);
    assert_eq!(sent[10].url, END);
    assert_eq!(sent[4].form_field("hash"), Some(PASSWORD_HASH));
    assert_ne!(sent[1].form_field("hash"), sent[4].form_field("hash"));
}

#[tokio::test]
async fn malformed_direct_signing_key_or_missing_token_never_publishes_a_session() {
    for key in [json!(null), json!(""), json!("invalid!")] {
        let body = json!({"code":0,"userId":42,"location":STS,"ssecurity":key}).to_string();
        let mut mi = client(vec![sign(), response(200, &body)]);
        let err = mi.login(USER, PASSWORD).await.unwrap_err();
        assert!(err.to_string().contains("ssecurity"));
        assert!(mi.session.is_none());
        assert_eq!(mi.transport.finish().len(), 2);
    }
    let mut mi = client(vec![sign(), direct(), response(200, "ok")]);
    let err = mi.login(USER, PASSWORD).await.unwrap_err();
    assert!(err.to_string().contains("serviceToken"));
    assert!(mi.session.is_none());
}

#[tokio::test]
async fn replaced_captcha_cannot_reuse_a_stale_cookie() {
    let mut mi = client(vec![
        sign(),
        challenge(),
        image("first"),
        challenge(),
        image_body(IMAGE),
    ]);
    let err = login(&mut mi, USER, &[(IMAGE, "", Some("answer"))])
        .await
        .unwrap_err();
    assert_eq!(err.to_string(), "Missing CAPTCHA cookie");
    assert_eq!(mi.transport.finish().len(), 5);
    assert!(mi.session.is_none());
}

#[tokio::test]
async fn replacement_captcha_rejects_conflicting_domain_and_host_cookies() {
    let mut mi = client(vec![
        sign(),
        challenge(),
        image_body(IMAGE).set_cookie("ick=first; Domain=.xiaomi.com; Path=/"),
        challenge(),
        image("second"),
    ]);
    let err = login(&mut mi, USER, &[(IMAGE, "", Some("answer"))])
        .await
        .unwrap_err();
    assert_eq!(err.to_string(), "Conflicting session cookies");
    assert_eq!(mi.transport.finish().len(), 5);
    assert!(mi.session.is_none());
}

#[tokio::test]
async fn network_failure_in_each_login_step_stops_the_attempt() {
    for index in 0..9 {
        let mut responses = email_login();
        responses.truncate(index);
        let mut mi = client(responses);
        mi.transport
            .append_failure(crate::TransportError::Connection);
        let prompts: &[_] = if index >= 5 { &[EMAIL] } else { &[] };
        let err = login(&mut mi, USER, prompts).await.unwrap_err();
        assert!(err.to_string().contains("connection failed"));
        assert!(!err.is::<crate::SessionExpired>());
        assert!(mi.session.is_none());
        assert_eq!(mi.transport.finish().len(), index + 1);
    }
}

#[tokio::test]
async fn refreshing_only_refetches_the_image_and_preserves_all_three_solves() {
    use crate::{Answer, Challenge};
    let mut mi = client(vec![
        sign(),
        challenge(),
        image("original"),
        image("fresh"),
        challenge(),
        image("second"),
        challenge(),
        image("third"),
        direct(),
        token(),
    ]);
    let answers = std::sync::Mutex::new([None, Some("a"), Some("b"), Some("c")].into_iter());
    mi.login_with_challenges(USER, PASSWORD, &|challenge, reply| {
        assert!(matches!(challenge, Challenge::Captcha { .. }));
        let answer = match answers.lock().unwrap().next().unwrap() {
            None => Answer::Refresh,
            Some(code) => Answer::Submit { code: code.into() },
        };
        assert!(reply.send(answer).is_ok());
    })
    .await
    .unwrap();
    let sent = mi.transport.finish();
    assert_eq!(sent[2].url, sent[3].url);
    assert_eq!(sent[3].method, Get);
    for (req, (ick, code)) in
        sent[4..]
            .iter()
            .step_by(2)
            .zip([("fresh", "a"), ("second", "b"), ("third", "c")])
    {
        assert_eq!(req.cookie("ick"), Some(ick));
        assert_eq!(req.form_field("captCode"), Some(code));
    }
}

#[tokio::test]
async fn captcha_refresh_is_bounded_and_requires_a_new_cookie() {
    let refresh = |_, reply: tokio::sync::oneshot::Sender<crate::Answer>| {
        assert!(reply.send(crate::Answer::Refresh).is_ok());
    };
    let mut mi = client(vec![sign(), challenge(), image("old"), image_body(IMAGE)]);
    let err = mi
        .login_with_challenges(USER, PASSWORD, &refresh)
        .await
        .unwrap_err();
    assert_eq!(err.to_string(), "Missing CAPTCHA cookie");
    assert_eq!(mi.transport.finish().len(), 4);

    let mut script = vec![sign(), challenge()];
    script.extend((0..6).map(|n| image(&n.to_string())));
    let mut mi = client(script);
    let err = mi
        .login_with_challenges(USER, PASSWORD, &refresh)
        .await
        .unwrap_err();
    assert!(err.to_string().contains("Too many CAPTCHA refreshes"));
    assert_eq!(mi.transport.finish().len(), 8);

    let mut mi = client(vec![sign(), challenge(), image("first")]);
    let err = login(&mut mi, USER, &[(IMAGE, "", Some(""))])
        .await
        .unwrap_err();
    assert_eq!(err.to_string(), "Invalid CAPTCHA answer");
    assert_eq!(mi.transport.finish().len(), 3);
}

#[tokio::test(start_paused = true)]
async fn an_abandoned_prompt_times_out_and_rejects_a_late_answer() {
    let mut mi = client(vec![sign(), challenge(), image("first")]);
    let held = std::sync::Mutex::new(None);
    let started = tokio::time::Instant::now();
    let err = mi
        .login_with_challenges(USER, PASSWORD, &|_, reply| {
            *held.lock().unwrap() = Some(reply);
        })
        .await
        .unwrap_err();
    assert_eq!(started.elapsed().as_secs(), 180);
    assert!(matches!(
        err.downcast_ref(),
        Some(crate::LoginIssue::TimedOut)
    ));
    assert!(held
        .into_inner()
        .unwrap()
        .unwrap()
        .send(crate::Answer::Refresh)
        .is_err());
    assert_eq!(mi.transport.finish().len(), 3);
}
