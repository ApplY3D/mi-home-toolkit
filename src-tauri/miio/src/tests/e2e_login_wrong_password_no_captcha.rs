// Integration test: wrong password, no captcha — must NOT loop.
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
// Request 2 — POST serviceLoginAuth2  ← WRONG PASSWORD, NO CAPTCHA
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
//   "qs": "%3Fsid%3Dxiaomiio%26_json%3Dtrue",
//   "code": 70016, "description": "登录验证失败", "securityStatus": 0,
//   "_sign": "USER_SIGN", "sid": "xiaomiio",
//   "result": "error", "miDemo": 0, "captchaUrl": null,
//   "callback": "https://sts.api.io.mi.com/sts",
//   "location": "",
//   "pwd": 0, "child": 0, "desc": "登录验证失败"
// }
//
// The client requests a fresh _sign once. Reposting the password when
// captchaUrl remained null used to cause an infinite loop.
//
// Request 3 — GET serviceLogin (fresh sign fetch after 70016 with no captcha)
//
// GET /pass/serviceLogin?sid=xiaomiio&_json=true&_locale=en_US HTTP/1.1
// Host: account.xiaomi.com
// User-Agent: Android-7.1.1-1.0.0-ONEPLUS A3010-136-AAAAAAAAAAAAA APP/xiaomi.smarthome APPV/62830
// Cookie: uLocale=en_US; pass_ua=web; userId=userEmail@example.com; deviceId=wb_DEVICE_ID_UUID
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
// The second null captchaUrl ends the attempt after exactly three HTTP requests.

use super::{
    fixtures::*,
    login::{assert_account_request, assert_password_login, WRONG_PASSWORD},
    mock_transport::response,
};
use crate::transport::HttpMethod::Get;

#[tokio::test]
async fn test_wrong_password_no_captcha_errors_immediately_without_looping() {
    let mut mi = client(vec![sign(), response(200, WRONG_PASSWORD), sign()]);
    let err = mi.login(USER, PASSWORD).await.unwrap_err();
    assert!(matches!(
        err.downcast_ref(),
        Some(crate::LoginIssue::InvalidCredentials)
    ));
    assert!(mi.session.is_none());
    let sent = mi.transport.finish();
    assert_eq!(sent.len(), 3);
    assert_password_login(&sent);
    assert_eq!(sent[2].method, Get);
    assert_eq!(sent[2].url, sent[0].url);
    assert_eq!(sent[2].query, sent[0].query);
    assert_account_request(&sent[2]);
}
