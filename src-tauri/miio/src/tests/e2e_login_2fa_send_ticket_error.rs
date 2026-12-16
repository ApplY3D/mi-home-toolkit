// Integration test: 2FA flow — `sendEmailTicket` returns a non-zero `code` with a `tips` field.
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
//     Expires=Tue, 11-May-2027 10:28:46 GMT
// Set-Cookie: pass_ua=web; Domain=account.xiaomi.com; Max-Age=7689600; Path=/;
//     Expires=Tue, 14-Jul-2026 10:28:46 GMT
// Set-Cookie: uLocale=en_US; Max-Age=1296000;
//     Expires=Fri, 01 May 2026 10:28:46 GMT; Domain=.xiaomi.com; Path=/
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
// Request 2 — POST serviceLoginAuth2
//
// POST /pass/serviceLoginAuth2 HTTP/1.1
// Host: account.xiaomi.com
// User-Agent: Android-7.1.1-1.0.0-ONEPLUS A3010-136-AAAAAAAAAAAAA APP/xiaomi.smarthome APPV/62830
// Cookie: uLocale=en_US; userId=userEmail@example.com; pass_ua=web; deviceId=wb_DEVICE_ID_UUID
// Content-Type: application/x-www-form-urlencoded
//
// hash=USER_PASSWORD_HASH&_json=true&sid=xiaomiio&callback=https%3A%2F%2Fsts.api.io.mi.com%2Fsts
//     &qs=%253Fsid%253Dxiaomiio%2526_json%253Dtrue&_sign=USER_SIGN&user=userEmail@example.com
//
// HTTP/1.1 200 OK
// Content-Type: application/json
// Set-Cookie: deviceId=wb_DEVICE_ID_UUID; Domain=account.xiaomi.com; Max-Age=33696000; Path=/;
//     Expires=Tue, 11-May-2027 10:28:47 GMT
// Set-Cookie: uLocale=en_US; Max-Age=1296000;
//     Expires=Fri, 01 May 2026 10:28:47 GMT; Domain=.xiaomi.com; Path=/
//
// &&&START&&&{
//   "notificationUrl": "https://account.xiaomi.com/fe/service/identity/authStart?sid=xiaomiio
//       &context=USER_AUTH_CONTEXT&_locale=en_US",
//   "result": "ok",
//   "code": 0, "miDemo": 0, "captchaUrl": null, "description": "成功",
//   "location": "", "securityStatus": 16,
//   "pwd": 0, "child": 0, "desc": "成功"
// }
//
// Request 3 — GET notificationUrl (authStart, session init)
//
// GET /fe/service/identity/authStart?sid=xiaomiio&context=USER_AUTH_CONTEXT&_locale=en_US HTTP/1.1
// Host: account.xiaomi.com
// User-Agent: Android-7.1.1-1.0.0-ONEPLUS A3010-136-AAAAAAAAAAAAA APP/xiaomi.smarthome APPV/62830
// Cookie: uLocale=en_US; userId=userEmail@example.com; deviceId=wb_DEVICE_ID_UUID; pass_ua=web
//
// HTTP/1.1 200 OK
// Content-Type: text/html; charset=utf-8
// Set-Cookie: uLocale=en_US; Max-Age=1296000;
//     Expires=Fri, 01 May 2026 10:28:47 GMT; Domain=.xiaomi.com; Path=/
//
// <html>auth page</html>
//
// The script uses a minimal HTML page. Login only needs the cookies.
//
// Request 4 — GET identity/list
//
// GET /identity/list?sid=xiaomiio&context=USER_AUTH_CONTEXT&supportedMask=0 HTTP/1.1
// Host: account.xiaomi.com
// User-Agent: Android-7.1.1-1.0.0-ONEPLUS A3010-136-AAAAAAAAAAAAA APP/xiaomi.smarthome APPV/62830
// Cookie: uLocale=en_US; userId=userEmail@example.com; deviceId=wb_DEVICE_ID_UUID; pass_ua=web
//
// HTTP/1.1 200 OK
// Content-Type: application/json
// Set-Cookie: uLocale=en_US; Max-Age=1296000;
//     Expires=Fri, 01 May 2026 10:28:48 GMT; Domain=.xiaomi.com; Path=/
// Set-Cookie: identity_session=SESSION_TOKEN; Domain=account.xiaomi.com; Path=/identity
//
// &&&START&&&{
//   "code": 2, "flag": 8, "option": 8, "options": [8], "version": "v2",
//   "showFastUpdateEmailLink": false, "externalId": "1234567890", "retrieveType": "bind",
//   "trustCheckBox": false, "trustCheckBoxSelected": false, "directVerify": true
// }
//
// Request 5 — POST sendEmailTicket  ← ERROR PATH UNDER TEST
//
// POST /identity/auth/sendEmailTicket?_dc=1776335328460 HTTP/1.1
// Host: account.xiaomi.com
// User-Agent: Android-7.1.1-1.0.0-ONEPLUS A3010-136-AAAAAAAAAAAAA APP/xiaomi.smarthome APPV/62830
// Cookie: uLocale=en_US; userId=userEmail@example.com; deviceId=wb_DEVICE_ID_UUID;
//     identity_session=SESSION_TOKEN; pass_ua=web
// Content-Type: application/x-www-form-urlencoded
//
// retry=0&icode=&_json=true
//
// HTTP/1.1 200 OK
// Content-Type: application/json
// Set-Cookie: uLocale=en_US; Max-Age=1296000;
//     Expires=Fri, 01 May 2026 10:28:48 GMT; Domain=.xiaomi.com; Path=/
//
// &&&START&&&{
//   "code": 70022, "desc": "发送验证码失败",
//   "tips": "Sent too many codes. Try again tomorrow.",
//   "title": "", "action": ""
// }
//
// The original delivery form has three fields. The client also sends _flag=8
// for email, following hass-xiaomi-miot v1.1.6.
//
// Stop before any prompt. The displayed text comes from the local message
// for 70022, since the server can put account details in tips.

use super::{fixtures::*, mock_transport::response, two_factor::assert_delivery};

#[tokio::test]
async fn delivery_rate_limit_returns_safe_tips_after_five_calls() {
    let mut responses = start(8);
    responses.push(response(
        200,
        r#"&&&START&&&{"code":70022,"desc":"发送验证码失败","tips":"Sent too many codes. Try again tomorrow.","title":"","action":""}"#,
    ));
    let mut mi = client(responses);
    let err = login(&mut mi, USER, &[]).await.unwrap_err();
    assert!(err.to_string().contains("70022"));
    assert!(err
        .to_string()
        .contains("Sent too many codes. Try again tomorrow."));
    assert!(mi.session.is_none());
    let sent = mi.transport.finish();
    assert_eq!(sent.len(), 5);
    assert_delivery(&sent);
}
