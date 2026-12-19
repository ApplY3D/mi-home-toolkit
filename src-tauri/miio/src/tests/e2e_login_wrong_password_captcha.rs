// Integration test: wrong password → captcha requested.
//
// Scripted HTTP sequence (derived from real HAR capture, 2026-04-16, anonymized)
// The examples retain the original dummy fields. The shared scripts use shorter values
// and seed deviceId on the first GET. Expires dates belong to the historical examples.
// Wrapped URLs and form values continue on the next line without a space.
//
// Request 1 — GET serviceLogin
//
// GET /pass/serviceLogin?sid=xiaomiio&_json=true&_locale=en_US HTTP/1.1
// Host: account.xiaomi.com
// User-Agent: Android-7.1.1-1.0.0-ONEPLUS A3010-136-AAAAAAAAAAAAA APP/xiaomi.smarthome APPV/62830
// Cookie: userId=userEmail@example.com
//
// HTTP/1.1 200 OK
// Content-Type: application/json
// Set-Cookie: deviceId=wb_DEVICE_ID_UUID; Domain=account.xiaomi.com; Max-Age=33696000; Path=/;
//     Expires=Tue, 11-May-2027 12:20:29 GMT
// Set-Cookie: pass_ua=web; Domain=account.xiaomi.com; Max-Age=7689600; Path=/;
//     Expires=Tue, 14-Jul-2026 12:20:29 GMT
// Set-Cookie: uLocale=en_US; Max-Age=1296000;
//     Expires=Fri, 01 May 2026 12:20:29 GMT; Domain=.xiaomi.com; Path=/
//
// &&&START&&&{
//   "serviceParam": "{\"checkSafePhone\":false,\"checkSafeAddress\":false,\"lsrp_score\":0.0}",
//   "qs": "%3Fsid%3Dxiaomiio%26_json%3Dtrue%26_locale%3Den_US",
//   "code": 70016, "description": "登录验证失败", "securityStatus": 0,
//   "_sign": "USER_SIGN", "sid": "xiaomiio",
//   "result": "error", "miDemo": 0, "captchaUrl": null,
//   "callback": "https://sts.api.io.mi.com/sts",
//   "location": "https://account.xiaomi.com/fe/service/login?_json=true&_locale=en_US&sid=xiaomiio
//       &qs=%253Fsid%253Dxiaomiio%2526_json%253Dtrue%2526_locale%253Den_US
//       &callback=https%3A%2F%2Fsts.api.io.mi.com%2Fsts&_sign=USER_SIGN
//       &serviceParam=%7B%22checkSafePhone%22%3Afalse%2C%22checkSafeAddress%22%3Afalse
//       %2C%22lsrp_score%22%3A0.0%7D&showActiveX=false&theme=&needTheme=false&bizDeviceType=",
//   "pwd": 0, "child": 0, "desc": "登录验证失败"
// }
//
// The initial 70016 still supplies the _sign for the password form.
//
// Request 2 — POST serviceLoginAuth2  ← WRONG PASSWORD, CAPTCHA REQUESTED
//
// POST /pass/serviceLoginAuth2 HTTP/1.1
// Host: account.xiaomi.com
// User-Agent: Android-7.1.1-1.0.0-ONEPLUS A3010-136-AAAAAAAAAAAAA APP/xiaomi.smarthome APPV/62830
// Cookie: uLocale=en_US; pass_ua=web; userId=userEmail@example.com; deviceId=wb_DEVICE_ID_UUID
// Content-Type: application/x-www-form-urlencoded
//
// hash=USER_PASSWORD_HASH&_json=true&sid=xiaomiio&callback=https%3A%2F%2Fsts.api.io.mi.com%2Fsts
//     &qs=%253Fsid%253Dxiaomiio%2526_json%253Dtrue&_sign=USER_SIGN&user=userEmail%40example.com
//
// HTTP/1.1 200 OK
// Content-Type: application/json
// Set-Cookie: deviceId=wb_DEVICE_ID_UUID; Domain=account.xiaomi.com; Max-Age=33696000; Path=/;
//     Expires=Tue, 11-May-2027 12:20:29 GMT
// Set-Cookie: uLocale=en_US; Max-Age=1296000;
//     Expires=Fri, 01 May 2026 12:20:29 GMT; Domain=.xiaomi.com; Path=/
//
// &&&START&&&{
//   "code": 87001, "desc": "验证码输入错误", "captchaUrl": "/pass/getCode?icodeType=login&0.12345678905549955",
//   "type": "manMachine"
// }
//
// Request 3 — GET /pass/getCode (captcha image fetch)
//
// GET /pass/getCode?icodeType=login&0.12345678905549955 HTTP/1.1
// Host: account.xiaomi.com
// User-Agent: Android-7.1.1-1.0.0-ONEPLUS A3010-136-AAAAAAAAAAAAA APP/xiaomi.smarthome APPV/62830
// Cookie: uLocale=en_US; userId=userEmail@example.com; deviceId=wb_DEVICE_ID_UUID; pass_ua=web
//
// HTTP/1.1 200 OK
// Content-Type: application/octet-stream
// Set-Cookie: uLocale=en_US; Max-Age=1296000;
//     Expires=Fri, 01 May 2026 12:20:30 GMT; Domain=.xiaomi.com; Path=/
// Set-Cookie: ick=CAPTCHA_ICK_TOKEN; Domain=account.xiaomi.com; Path=/
//
// /9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkS
// Ew8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAAB
// AAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAAP/EABQQAQAAAAAAAAAAAAAAAAAA
// AAD/2gAIAQEAAD8AP//Z
//
// The body above shows the synthetic one-pixel JPEG in base64. The response
// carries binary bytes. After fetching the image, login reports
// "Captcha required but no captcha handler is configured".

use super::{
    fixtures::*,
    login::{assert_account_request, assert_password_login, WRONG_PASSWORD},
    mock_transport::response,
};
use crate::transport::HttpMethod::{Get, Post};

#[tokio::test]
async fn test_wrong_password_triggers_captcha_fetch_and_errors_without_handler() {
    let challenge = response(
        200,
        r#"&&&START&&&{"code":87001,"desc":"验证码输入错误","captchaUrl":"/pass/getCode?icodeType=login&0.12345678905549955","type":"manMachine"}"#,
    );
    let mut mi = client(vec![sign(), challenge, image("CAPTCHA_ICK_TOKEN")]);
    let err = mi.login(USER, PASSWORD).await.unwrap_err();
    assert_eq!(
        err.to_string(),
        "Captcha required but no captcha handler is configured"
    );
    assert!(mi.session.is_none());
    let sent = mi.transport.finish();
    assert_eq!(sent.len(), 3);
    assert_password_login(&sent);
    assert_eq!(sent[2].method, Get);
    assert_eq!(
        sent[2].url,
        "https://account.xiaomi.com/pass/getCode?icodeType=login&0.12345678905549955"
    );
    assert_account_request(&sent[2]);
}

// Simulated login with a solved CAPTCHA and a wrong password. The recording
// ends at the image fetch. In this scenario the challenge rotates _sign.
//
// Request 1 — GET serviceLogin
//
// GET /pass/serviceLogin?sid=xiaomiio&_json=true&_locale=en_US HTTP/1.1
// Host: account.xiaomi.com
// User-Agent: Android-7.1.1-1.0.0-ONEPLUS A3010-136-AAAAAAAAAAAAA APP/xiaomi.smarthome APPV/62830
// Cookie: userId=userEmail@example.com
//
// HTTP/1.1 200 OK
// Content-Type: application/json
// Set-Cookie: deviceId=wb_DEVICE_ID_UUID; Domain=account.xiaomi.com; Max-Age=33696000; Path=/;
//     Expires=Tue, 11-May-2027 12:20:29 GMT
// Set-Cookie: pass_ua=web; Domain=account.xiaomi.com; Max-Age=7689600; Path=/;
//     Expires=Tue, 14-Jul-2026 12:20:29 GMT
// Set-Cookie: uLocale=en_US; Max-Age=1296000;
//     Expires=Fri, 01 May 2026 12:20:29 GMT; Domain=.xiaomi.com; Path=/
//
// &&&START&&&{
//   "serviceParam": "{\"checkSafePhone\":false,\"checkSafeAddress\":false,\"lsrp_score\":0.0}",
//   "qs": "%3Fsid%3Dxiaomiio%26_json%3Dtrue%26_locale%3Den_US",
//   "code": 70016, "description": "登录验证失败", "securityStatus": 0,
//   "_sign": "USER_SIGN", "sid": "xiaomiio",
//   "result": "error", "miDemo": 0, "captchaUrl": null,
//   "callback": "https://sts.api.io.mi.com/sts",
//   "location": "https://account.xiaomi.com/fe/service/login?_json=true&_locale=en_US&sid=xiaomiio
//       &qs=%253Fsid%253Dxiaomiio%2526_json%253Dtrue%2526_locale%253Den_US
//       &callback=https%3A%2F%2Fsts.api.io.mi.com%2Fsts&_sign=USER_SIGN
//       &serviceParam=%7B%22checkSafePhone%22%3Afalse%2C%22checkSafeAddress%22%3Afalse
//       %2C%22lsrp_score%22%3A0.0%7D&showActiveX=false&theme=&needTheme=false&bizDeviceType=",
//   "pwd": 0, "child": 0, "desc": "登录验证失败"
// }
//
// The initial 70016 still supplies the _sign for the password form.
//
// Request 2 — POST serviceLoginAuth2  ← WRONG PASSWORD, CAPTCHA REQUESTED
//
// POST /pass/serviceLoginAuth2 HTTP/1.1
// Host: account.xiaomi.com
// User-Agent: Android-7.1.1-1.0.0-ONEPLUS A3010-136-AAAAAAAAAAAAA APP/xiaomi.smarthome APPV/62830
// Cookie: uLocale=en_US; pass_ua=web; userId=userEmail@example.com; deviceId=wb_DEVICE_ID_UUID
// Content-Type: application/x-www-form-urlencoded
//
// hash=USER_PASSWORD_HASH&_json=true&sid=xiaomiio&callback=https%3A%2F%2Fsts.api.io.mi.com%2Fsts
//     &qs=%253Fsid%253Dxiaomiio%2526_json%253Dtrue&_sign=USER_SIGN&user=userEmail%40example.com
//
// HTTP/1.1 200 OK
// Content-Type: application/json
// Set-Cookie: deviceId=wb_DEVICE_ID_UUID; Domain=account.xiaomi.com; Max-Age=33696000; Path=/;
//     Expires=Tue, 11-May-2027 12:20:29 GMT
// Set-Cookie: uLocale=en_US; Max-Age=1296000;
//     Expires=Fri, 01 May 2026 12:20:29 GMT; Domain=.xiaomi.com; Path=/
//
// &&&START&&&{
//   "code": 87001, "desc": "验证码输入错误", "captchaUrl": "/pass/getCode?icodeType=login",
//   "type": "manMachine", "_sign": "sign-two"
// }
//
// Request 3 — GET /pass/getCode (captcha image fetch)
//
// GET /pass/getCode?icodeType=login HTTP/1.1
// Host: account.xiaomi.com
// User-Agent: Android-7.1.1-1.0.0-ONEPLUS A3010-136-AAAAAAAAAAAAA APP/xiaomi.smarthome APPV/62830
// Cookie: uLocale=en_US; userId=userEmail@example.com; deviceId=wb_DEVICE_ID_UUID; pass_ua=web
//
// HTTP/1.1 200 OK
// Content-Type: application/octet-stream
// Set-Cookie: uLocale=en_US; Max-Age=1296000;
//     Expires=Fri, 01 May 2026 12:20:30 GMT; Domain=.xiaomi.com; Path=/
// Set-Cookie: ick=CAPTCHA_ICK_TOKEN; Domain=account.xiaomi.com; Path=/
//
// /9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkS
// Ew8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAAB
// AAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAAP/EABQQAQAAAAAAAAAAAAAAAAAA
// AAD/2gAIAQEAAD8AP//Z
//
// The body above shows the synthetic JPEG in base64. The handler receives
// the image as a data URL and supplies "USER_CAPTCHA_CODE".
//
// Request 4 — POST serviceLoginAuth2 with the answer
//
// POST /pass/serviceLoginAuth2 HTTP/1.1
// Host: account.xiaomi.com
// User-Agent: Android-7.1.1-1.0.0-ONEPLUS A3010-136-AAAAAAAAAAAAA APP/xiaomi.smarthome APPV/62830
// Cookie: uLocale=en_US; pass_ua=web; userId=userEmail@example.com; deviceId=wb_DEVICE_ID_UUID;
//     ick=CAPTCHA_ICK_TOKEN
// Content-Type: application/x-www-form-urlencoded
//
// hash=USER_PASSWORD_HASH&_json=true&sid=xiaomiio&callback=https%3A%2F%2Fsts.api.io.mi.com%2Fsts
//     &qs=%253Fsid%253Dxiaomiio%2526_json%253Dtrue&_sign=sign-two&user=userEmail%40example.com
//     &captCode=USER_CAPTCHA_CODE
//
// HTTP/1.1 200 OK
// Content-Type: application/json
//
// &&&START&&&{
//   "qs": "%3Fsid%3Dxiaomiio%26_json%3Dtrue",
//   "code": 70016, "description": "登录验证失败", "securityStatus": 0,
//   "_sign": "USER_SIGN", "sid": "xiaomiio",
//   "result": "error", "miDemo": 0, "captchaUrl": null,
//   "callback": "https://sts.api.io.mi.com/sts",
//   "location": "",
//   "pwd": 0, "child": 0, "desc": "登录验证失败"
// }
//
// Request 5 — GET serviceLogin with no further challenge
//
// GET /pass/serviceLogin?sid=xiaomiio&_json=true&_locale=en_US HTTP/1.1
// Host: account.xiaomi.com
// User-Agent: Android-7.1.1-1.0.0-ONEPLUS A3010-136-AAAAAAAAAAAAA APP/xiaomi.smarthome APPV/62830
// Cookie: uLocale=en_US; pass_ua=web; userId=userEmail@example.com; deviceId=wb_DEVICE_ID_UUID;
//     ick=CAPTCHA_ICK_TOKEN
//
// HTTP/1.1 200 OK
// Content-Type: application/json
// Set-Cookie: deviceId=wb_DEVICE_ID_UUID; Domain=account.xiaomi.com; Max-Age=33696000; Path=/;
//     Expires=Tue, 11-May-2027 12:20:29 GMT
// Set-Cookie: pass_ua=web; Domain=account.xiaomi.com; Max-Age=7689600; Path=/;
//     Expires=Tue, 14-Jul-2026 12:20:29 GMT
// Set-Cookie: uLocale=en_US; Max-Age=1296000;
//     Expires=Fri, 01 May 2026 12:20:29 GMT; Domain=.xiaomi.com; Path=/
//
// &&&START&&&{
//   "serviceParam": "{\"checkSafePhone\":false,\"checkSafeAddress\":false,\"lsrp_score\":0.0}",
//   "qs": "%3Fsid%3Dxiaomiio%26_json%3Dtrue%26_locale%3Den_US",
//   "code": 70016, "description": "登录验证失败", "securityStatus": 0,
//   "_sign": "USER_SIGN", "sid": "xiaomiio",
//   "result": "error", "miDemo": 0, "captchaUrl": null,
//   "callback": "https://sts.api.io.mi.com/sts",
//   "location": "https://account.xiaomi.com/fe/service/login?_json=true&_locale=en_US&sid=xiaomiio
//       &qs=%253Fsid%253Dxiaomiio%2526_json%253Dtrue%2526_locale%253Den_US
//       &callback=https%3A%2F%2Fsts.api.io.mi.com%2Fsts&_sign=USER_SIGN
//       &serviceParam=%7B%22checkSafePhone%22%3Afalse%2C%22checkSafeAddress%22%3Afalse
//       %2C%22lsrp_score%22%3A0.0%7D&showActiveX=false&theme=&needTheme=false&bizDeviceType=",
//   "pwd": 0, "child": 0, "desc": "登录验证失败"
// }
#[tokio::test]
async fn test_captcha_solved_but_wrong_password_errors_after_captcha() {
    let mut mi = client(vec![
        sign(),
        challenge(),
        image("CAPTCHA_ICK_TOKEN"),
        response(200, WRONG_PASSWORD),
        sign(),
    ]);
    let err = login(&mut mi, USER, &[(IMAGE, "", Some("USER_CAPTCHA_CODE"))])
        .await
        .unwrap_err();
    assert!(matches!(
        err.downcast_ref(),
        Some(crate::LoginIssue::InvalidCredentials)
    ));
    assert!(mi.session.is_none());
    let sent = mi.transport.finish();
    assert_eq!(sent.len(), 5);
    assert_password_login(&sent);
    assert_eq!(sent[2].method, Get);
    assert_eq!(
        sent[2].url,
        "https://account.xiaomi.com/pass/getCode?icodeType=login"
    );
    assert_account_request(&sent[2]);
    assert_eq!(sent[3].method, Post);
    assert_eq!(sent[3].url, sent[1].url);
    assert_eq!(sent[3].cookie("ick"), Some("CAPTCHA_ICK_TOKEN"));
    assert_eq!(sent[3].form_field("_sign"), Some("sign-two"));
    assert_eq!(sent[3].form_field("captCode"), Some("USER_CAPTCHA_CODE"));
    assert_eq!(sent[4].method, Get);
    assert_eq!(sent[4].url, sent[0].url);
}
