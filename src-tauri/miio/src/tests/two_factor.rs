use super::{
    fixtures::*,
    login::{assert_account_request, assert_password_login},
    mock_transport::response,
};
use crate::{
    transport::HttpMethod::{Get, Post},
    HttpRequest, HttpResponse,
};

pub(super) const RETRY: &str = "Incorrect code. Please try again.";
pub(super) const WRONG_CODE: &str = r#"&&&START&&&{"code":70014,"action":"","title":"","tips":"Verification code error","desc":"验证码错误"}"#;

pub(super) fn assert_delivery(sent: &[HttpRequest]) {
    assert_password_login(sent);
    let endpoints = [
        (Get, START),
        (Get, "https://account.xiaomi.com/identity/list"),
        (
            Post,
            "https://account.xiaomi.com/identity/auth/sendEmailTicket",
        ),
    ];
    for (req, (method, url)) in sent[2..].iter().zip(endpoints) {
        assert_eq!(req.method, method);
        assert_eq!(req.url, url);
        assert_account_request(req);
    }
    for (key, value) in [
        ("sid", "xiaomiio"),
        ("context", "sample+context"),
        ("supportedMask", "0"),
    ] {
        assert!(sent[3].query.contains(&(key.into(), value.into())));
    }
    assert_eq!(sent[4].cookie("identity_session"), Some("first"));
    assert_eq!(sent[4].query[0].0, "_dc");
    for (key, value) in [
        ("retry", "0"),
        ("icode", ""),
        ("_json", "true"),
        ("_flag", "8"),
    ] {
        assert_eq!(sent[4].form_field(key), Some(value));
    }
}

pub(super) fn assert_verification(req: &HttpRequest, ticket: &str) {
    assert_eq!(req.method, Post);
    assert_eq!(
        req.url,
        "https://account.xiaomi.com/identity/auth/verifyEmail"
    );
    assert_eq!(req.query[0].0, "_dc");
    assert_eq!(req.cookie("identity_session"), Some("first"));
    assert_account_request(req);
    for (key, value) in [
        ("_flag", "8"),
        ("ticket", ticket),
        ("trust", "false"),
        ("_json", "true"),
    ] {
        assert_eq!(req.form_field(key), Some(value));
    }
}

// See the request and response pairs for steps 1–9 in e2e_happy_path.rs.
pub(super) fn assert_email_login(sent: &[HttpRequest]) {
    assert_eq!(sent.len(), 9);
    assert_delivery(sent);
    assert_verification(&sent[5], "123456");
    assert_login_redirects(&sent[6..]);
}

pub(super) fn assert_login_redirects(redirects: &[HttpRequest]) {
    assert_eq!(redirects.len(), 3);
    assert_account_request(&redirects[0]);
    assert_account_request(&redirects[1]);
    assert_user_agent(&redirects[2]);
    assert!(redirects[2]
        .headers
        .iter()
        .all(|(key, _)| !key.eq_ignore_ascii_case("cookie")));
    for (req, url) in redirects.iter().zip([CHECK, END, STS]) {
        assert_eq!(req.method, Get);
        assert_eq!(req.url, url);
    }
    assert_eq!(redirects[0].cookie("identity_session"), Some("verified"));
    assert_eq!(redirects[1].cookie("identity_session"), None);
}

#[tokio::test]
async fn rotation_after_send_and_wrong_code_applies_to_the_next_request() {
    let mut responses = email_login();
    responses[4] = sent().set_cookie("identity_session=sent; Path=/identity");
    responses.insert(
        5,
        response(200, WRONG_CODE).set_cookie("identity_session=retry; Path=/identity"),
    );
    let mut mi = client(responses);
    login(
        &mut mi,
        USER,
        &[("8", "", Some("wrong")), ("8", RETRY, Some("correct"))],
    )
    .await
    .unwrap();
    let sent = mi.transport.finish();
    for (req, session) in sent[4..].iter().zip(["first", "sent", "retry", "verified"]) {
        assert_eq!(req.cookie("identity_session"), Some(session));
    }
}

#[tokio::test]
async fn cancelled_second_prompt_does_not_resend_or_verify() {
    let mut responses = start(8);
    responses.extend([sent(), response(200, WRONG_CODE)]);
    let mut mi = client(responses);
    let err = login(&mut mi, USER, &[EMAIL, ("8", RETRY, None)])
        .await
        .unwrap_err();
    assert!(err.to_string().contains("cancelled"));
    assert!(mi.session.is_none());
    assert_eq!(mi.transport.finish().len(), 6);
}

#[tokio::test]
async fn incorrect_codes_are_bounded_even_if_the_server_keeps_prompting() {
    let mut responses = start(8);
    responses.push(sent());
    responses.extend((0..5).map(|_| response(200, WRONG_CODE)));
    let mut mi = client(responses);
    let mut prompts = [("8", RETRY, Some("wrong")); 5];
    prompts[0].1 = "";
    let err = login(&mut mi, USER, &prompts).await.unwrap_err();
    assert!(err.to_string().contains("Too many incorrect"));
    assert_eq!(mi.transport.finish().len(), 10);
}

#[tokio::test]
async fn delivery_captcha_retries_in_the_same_verification_session() {
    let mut responses = email_login();
    responses.splice(4..4, [challenge(), image("delivery")]);
    let mut mi = client(responses);
    login(&mut mi, USER, &[(IMAGE, "", Some("answer")), EMAIL])
        .await
        .unwrap();
    let sent = mi.transport.finish();
    assert_eq!(sent.len(), 11);
    assert_delivery(&sent);
    assert!(sent[5].url.contains("/pass/getCode"));
    assert_eq!(sent[6].url, sent[4].url);
    assert_eq!(sent[6].cookie("identity_session"), Some("first"));
    assert_eq!(sent[6].cookie("ick"), Some("delivery"));
    assert_eq!(sent[6].form_field("icode"), Some("answer"));
    assert_eq!(sent[6].form_field("captCode"), None);
    assert_verification(&sent[7], "123456");
}

#[tokio::test]
async fn delivery_captcha_cancels_or_stops_at_the_limit() {
    let mut responses = start(8);
    responses.extend([challenge(), image("delivery")]);
    let mut mi = client(responses);
    let err = login(&mut mi, USER, &[(IMAGE, "", None)])
        .await
        .unwrap_err();
    assert!(err.to_string().contains("cancelled"));
    assert_eq!(mi.transport.finish().len(), 6);

    let mut responses = start(8);
    for _ in 0..3 {
        responses.extend([challenge(), image("delivery")]);
    }
    responses.push(challenge());
    let mut mi = client(responses);
    let err = login(&mut mi, USER, &[(IMAGE, "", Some("wrong")); 3])
        .await
        .unwrap_err();
    assert!(err.to_string().contains("Too many CAPTCHA"));
    assert_eq!(mi.transport.finish().len(), 11);
}

#[tokio::test]
async fn unsupported_or_missing_channel_stops_before_delivery() {
    for (body, expected) in [
        (
            r#"{"flag":4,"options":[8]}"#,
            "2FA: unavailable verification channel",
        ),
        (
            r#"{"flag":8,"options":[]}"#,
            "2FA: unavailable verification channel",
        ),
        (
            r#"{"flag":16,"options":[16]}"#,
            "2FA: unsupported verification channel",
        ),
        (r#"{"options":[8]}"#, "2FA: missing flag"),
    ] {
        let mut responses = start(8);
        responses[3] = response(200, body).set_cookie("identity_session=first; Path=/identity");
        let mut mi = client(responses);
        let err = login(&mut mi, USER, &[]).await.unwrap_err();
        assert_eq!(err.to_string(), expected);
        assert!(matches!(
            err.downcast_ref(),
            Some(crate::LoginIssue::VerificationRequired)
        ));
        assert_eq!(mi.transport.finish().len(), 4);
        assert!(mi.session.is_none());
    }
}

#[tokio::test]
async fn missing_or_deleted_identity_session_stops_before_prompting() {
    for after_delivery in [false, true] {
        let mut responses = start(8);
        if after_delivery {
            responses.push(sent().set_cookie("identity_session=; Path=/identity; Max-Age=0"));
        } else {
            responses[3] = response(200, r#"{"flag":8,"options":[8]}"#);
        }
        let mut mi = client(responses);
        let err = login(&mut mi, USER, &[]).await.unwrap_err();
        assert!(err.to_string().contains("verification session"));
        assert_eq!(
            mi.transport.finish().len(),
            if after_delivery { 5 } else { 4 }
        );
    }
}

#[tokio::test]
async fn phone_delivery_and_optional_confirmation_page() {
    let mut responses = email_login();
    responses[3] = options(4);
    responses[6] = redirect(&format!(
        "/fe/service/verifyPhone?skipUrl={}",
        urlencoding::encode(END)
    ));
    responses.insert(
        7,
        response(200, "<html></html>").set_cookie("phone=test; Path=/"),
    );
    let mut mi = client(responses);
    login(&mut mi, USER, &[("4", "", Some("answer"))])
        .await
        .unwrap();
    let sent = mi.transport.finish();
    assert!(sent[4].url.ends_with("/sendPhoneTicket"));
    assert!(sent[5].url.ends_with("/verifyPhone"));
    assert_eq!(sent[5].form_field("_flag"), Some("4"));
    assert_eq!(sent[8].url, END);
    assert_eq!(sent[8].cookie("phone"), Some("test"));
}

#[tokio::test]
async fn verification_without_location_checks_the_same_session() {
    let mut responses = email_login();
    responses[5] = sent().set_cookie("identity_session=changed; Path=/identity");
    let mut mi = client(responses);
    login(&mut mi, USER, &[EMAIL]).await.unwrap();
    let sent = mi.transport.finish();
    assert!(sent[6]
        .url
        .contains("/identity/result/check?sid=xiaomiio&context=sample%2Bcontext"));
    assert_eq!(sent[6].cookie("identity_session"), Some("changed"));
}

async fn fails_at(index: usize, failure: HttpResponse, message: &str) {
    let mut responses = email_login();
    responses.truncate(index);
    responses.push(failure);
    let mut mi = client(responses);
    let prompts: &[_] = if index >= 5 { &[EMAIL] } else { &[] };
    let err = login(&mut mi, USER, prompts).await.unwrap_err();
    assert!(
        format!("{err:#}").contains(message),
        "step {index}: {err:#}"
    );
    assert!(mi.session.is_none());
    assert_eq!(mi.transport.finish().len(), index + 1);
}

#[tokio::test]
async fn missing_location_after_result_check_stops_before_end() {
    fails_at(6, response(302, ""), "missing Location").await;
}

#[tokio::test]
async fn proxy_failure_at_end_is_an_http_error() {
    fails_at(7, response(502, "Bad Gateway"), "2FA end: HTTP 502").await;
}

#[tokio::test]
async fn failed_http_steps_ignore_success_fields_and_cookies() {
    for index in 0..9 {
        let mut failed = email_login().swap_remove(index);
        failed.status = 503;
        fails_at(index, failed, "HTTP 503").await;
    }
}

#[tokio::test]
async fn end_query_user_id_must_match_the_server_cookie() {
    let mut responses = email_login();
    responses[6] = redirect(&END.replace("userId=42", "userId=41"));
    responses.truncate(8);
    let mut mi = client(responses);
    let err = login(&mut mi, USER, &[EMAIL]).await.unwrap_err();
    assert_eq!(err.to_string(), "2FA end: mismatched userId");
    let sent = mi.transport.finish();
    assert_eq!(sent.len(), 8);
    assert!(sent[7].url.contains("userId=41"));
    assert!(mi.session.is_none());
}

#[tokio::test]
async fn invalid_extension_pragma_or_signing_key_stops_before_sts() {
    fails_at(7, redirect(STS), "missing extension-pragma").await;
    fails_at(
        7,
        redirect(STS).with("extension-pragma", "{"),
        "invalid extension-pragma",
    )
    .await;
    for header in [
        "{}",
        r#"{"ssecurity":1}"#,
        r#"{"ssecurity":""}"#,
        r#"{"ssecurity":"!!!"}"#,
    ] {
        fails_at(
            7,
            redirect(STS).with("extension-pragma", header),
            "ssecurity",
        )
        .await;
    }
}

#[tokio::test]
async fn short_unterminated_sts_fallback_does_not_panic_or_send() {
    let invalid = response(200, "link: https://sts.api.io.mi.com/sts?x").with(
        "extension-pragma",
        &format!(r#"{{"ssecurity":"{KEY}","userId":42}}"#),
    );
    fails_at(7, invalid, "missing STS redirect").await;
}

#[tokio::test]
async fn missing_or_deleted_sts_cookie_does_not_publish_credentials() {
    fails_at(8, response(200, "ok"), "missing serviceToken").await;
    fails_at(
        8,
        token().set_cookie("serviceToken=; Max-Age=0; Domain=.mi.com; Path=/"),
        "missing serviceToken",
    )
    .await;
    fails_at(
        8,
        response(200, "").set_cookie("serviceToken=; Path=/"),
        "missing serviceToken",
    )
    .await;
    fails_at(
        8,
        token().set_cookie("userId=43; Path=/"),
        "mismatched userId",
    )
    .await;
}

#[tokio::test]
async fn untrusted_redirects_and_required_phone_confirmation_stop_cleanly() {
    fails_at(
        6,
        redirect("https://example.invalid/untrusted"),
        "Unexpected redirect",
    )
    .await;
    fails_at(
        8,
        redirect("http://sts.api.io.mi.com/sts"),
        "Unexpected redirect",
    )
    .await;
    for target in [
        "/fe/service/verifyPhone",
        "/fe/service/verifyPhone?skipUrl=https%3A%2F%2Fexample.invalid",
    ] {
        let mut responses = email_login();
        responses.truncate(6);
        responses.extend([redirect(target), response(200, "")]);
        let mut mi = client(responses);
        let err = login(&mut mi, USER, &[EMAIL]).await.unwrap_err();
        assert!(matches!(
            err.downcast_ref(),
            Some(crate::LoginIssue::VerificationRequired)
        ));
        assert_eq!(mi.transport.finish().len(), 8);
        assert!(mi.session.is_none());
    }
}

#[tokio::test]
async fn delivery_without_a_usable_challenge_never_resends() {
    fails_at(4, response(200, r#"{"code":87001}"#), "missing CAPTCHA").await;
    fails_at(
        4,
        response(200, r#"{"code":70022,"captchaUrl":"/pass/getCode"}"#),
        "70022",
    )
    .await;
    let mut responses = start(8);
    responses.extend([
        challenge(),
        image_body(IMAGE).set_cookie("ick=wrong-path; Path=/pass"),
    ]);
    let mut mi = client(responses);
    let err = login(&mut mi, USER, &[]).await.unwrap_err();
    assert_eq!(err.to_string(), "Missing CAPTCHA cookie");
    assert_eq!(mi.transport.finish().len(), 6);
    assert!(mi.session.is_none());
}

#[tokio::test]
async fn quoted_sts_body_and_verification_header_fallbacks_work() {
    let mut responses = email_login();
    responses[5] = sent().with("Location", CHECK);
    responses[7] = response(200, &format!(r#"location="{STS}""#)).with(
        "extension-pragma",
        &format!(r#"{{"ssecurity":"{KEY}","userId":42}}"#),
    );
    let mut mi = client(responses);
    login(&mut mi, USER, &[EMAIL]).await.unwrap();
    assert_eq!(mi.transport.finish()[8].url, STS);
}

#[tokio::test]
async fn repeated_tips_page_and_sts_redirects_are_bounded() {
    let mut responses = email_login();
    responses.truncate(7);
    responses.extend((0..2).map(|_| response(200, "Xiaomi Account - Tips")));
    let mut mi = client(responses);
    let err = login(&mut mi, USER, &[EMAIL]).await.unwrap_err();
    assert!(err.to_string().contains("extension-pragma"));
    assert_eq!(mi.transport.finish().len(), 9);

    let mut responses = vec![sign(), direct()];
    responses.extend((0..6).map(|_| redirect(STS)));
    let mut mi = client(responses);
    let err = mi.login(USER, PASSWORD).await.unwrap_err();
    assert!(err.to_string().contains("too many redirects"));
    assert_eq!(mi.transport.finish().len(), 8);
}

#[tokio::test]
async fn choose_an_offered_delivery_method_before_sending_one_ticket() {
    use crate::{Answer, Challenge, Delivery};
    for (preferred, chosen, name, flag) in [
        (Delivery::Email, Delivery::Sms, "Phone", "4"),
        (Delivery::Sms, Delivery::Email, "Email", "8"),
    ] {
        let mut script = email_login();
        let default_flag = if preferred == Delivery::Sms { 4 } else { 8 };
        script[3] = response(
            200,
            &format!(r#"{{"flag":{default_flag},"options":[4,8,16]}}"#),
        )
        .set_cookie("identity_session=first; Path=/identity");
        let mut mi = client(script);
        mi.login_with_challenges(USER, PASSWORD, &|challenge, reply| {
            let answer = match challenge {
                Challenge::ChooseDelivery { default, options } => {
                    assert_eq!(options, [Delivery::Sms, Delivery::Email]);
                    assert_eq!(default, Some(preferred));
                    Answer::Select { channel: chosen }
                }
                Challenge::Verification {
                    channel,
                    retry: false,
                } => {
                    assert_eq!(channel, chosen);
                    Answer::Submit {
                        code: "123456".into(),
                    }
                }
                _ => panic!("unexpected prompt"),
            };
            assert!(reply.send(answer).is_ok());
        })
        .await
        .unwrap();
        let sent = mi.transport.finish();
        assert_eq!(sent.len(), 9);
        assert!(sent[4].url.ends_with(&format!("/send{name}Ticket")));
        assert!(sent[5].url.ends_with(&format!("/verify{name}")));
        assert_eq!(sent[4].form_field("_flag"), Some(flag));
        assert_eq!(sent[5].form_field("_flag"), Some(flag));
    }
}

#[tokio::test]
async fn refresh_during_delivery_does_not_resend_until_solved() {
    use crate::{Answer, Challenge};
    let mut script = email_login();
    script.splice(4..4, [challenge(), image("first"), image("replacement")]);
    let mut mi = client(script);
    let first = std::sync::atomic::AtomicBool::new(true);
    mi.login_with_challenges(USER, PASSWORD, &|challenge, reply| {
        let answer = match challenge {
            Challenge::Captcha { .. }
                if first.swap(false, std::sync::atomic::Ordering::Relaxed) =>
            {
                Answer::Refresh
            }
            Challenge::Captcha { .. } => Answer::Submit { code: "abc".into() },
            Challenge::Verification { .. } => Answer::Submit {
                code: "123456".into(),
            },
            _ => panic!("unexpected prompt"),
        };
        assert!(reply.send(answer).is_ok());
    })
    .await
    .unwrap();
    let sent = mi.transport.finish();
    assert_eq!(sent[5].url, sent[6].url);
    assert_eq!(sent[6].method, Get);
    assert_eq!(sent[7].url, sent[4].url);
    assert_eq!(sent[7].cookie("ick"), Some("replacement"));
    assert_eq!(sent[7].form_field("icode"), Some("abc"));
    assert_verification(&sent[8], "123456");
}

#[tokio::test]
async fn unsupported_default_never_sends_to_an_unoffered_channel() {
    use crate::{Answer, Challenge, Delivery};
    let mut script = start(8);
    script[3] = response(200, r#"{"flag":16,"options":[16,8]}"#)
        .set_cookie("identity_session=first; Path=/identity");
    let mut mi = client(script);
    let err = mi
        .login_with_challenges(USER, PASSWORD, &|prompt, reply| {
            let Challenge::ChooseDelivery { options, default } = prompt else {
                panic!("unexpected prompt")
            };
            assert_eq!(options, [Delivery::Email]);
            assert_eq!(default, None);
            assert!(reply
                .send(Answer::Select {
                    channel: Delivery::Sms
                })
                .is_ok());
        })
        .await
        .unwrap_err();
    assert_eq!(err.to_string(), "Invalid verification channel");
    assert_eq!(mi.transport.finish().len(), 4);
}
