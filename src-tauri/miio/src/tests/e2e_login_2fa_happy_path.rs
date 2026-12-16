// Integration test: full 2FA happy path — correct password, email 2FA completed, login succeeds.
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
//     Expires=Tue, 11-May-2027 15:19:46 GMT
// Set-Cookie: pass_ua=web; Domain=account.xiaomi.com; Max-Age=7689600; Path=/;
//     Expires=Tue, 14-Jul-2026 15:19:46 GMT
// Set-Cookie: uLocale=en_US; Max-Age=1296000;
//     Expires=Fri, 01 May 2026 15:19:46 GMT; Domain=.xiaomi.com; Path=/
//
// &&&START&&&{
//   "serviceParam": "{\"checkSafePhone\":false,\"checkSafeAddress\":false,\"lsrp_score\":0.0}",
//   "qs": "%3Fsid%3Dxiaomiio%26_json%3Dtrue%26_locale%3Den_US",
//   "code": 70016, "description": "登录验证失败", "securityStatus": 0,
//   "_sign": "USER_AUTH_SIGN", "sid": "xiaomiio",
//   "result": "error", "miDemo": 0, "captchaUrl": null,
//   "callback": "https://sts.api.io.mi.com/sts",
//   "location": "https://account.xiaomi.com/fe/service/login?_json=true&_locale=en_US&sid=xiaomiio
//       &qs=%253Fsid%253Dxiaomiio%2526_json%253Dtrue%2526_locale%253Den_US
//       &callback=https%3A%2F%2Fsts.api.io.mi.com%2Fsts&_sign=USER_AUTH_SIGN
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
// Cookie: userId=userEmail@example.com; pass_ua=web; deviceId=wb_DEVICE_ID_UUID; uLocale=en_US
// Content-Type: application/x-www-form-urlencoded
//
// hash=USER_PASSWORD_HASH&_json=true&sid=xiaomiio&callback=https%3A%2F%2Fsts.api.io.mi.com%2Fsts
//     &qs=%253Fsid%253Dxiaomiio%2526_json%253Dtrue&_sign=USER_AUTH_SIGN&user=userEmail%40example.com
//
// HTTP/1.1 200 OK
// Content-Type: application/json
// Set-Cookie: deviceId=wb_DEVICE_ID_UUID; Domain=account.xiaomi.com; Max-Age=33696000; Path=/;
//     Expires=Tue, 11-May-2027 15:19:47 GMT
// Set-Cookie: uLocale=en_US; Max-Age=1296000;
//     Expires=Fri, 01 May 2026 15:19:47 GMT; Domain=.xiaomi.com; Path=/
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
// Cookie: pass_ua=web; deviceId=wb_DEVICE_ID_UUID; userId=userEmail@example.com; uLocale=en_US
//
// HTTP/1.1 200 OK
// Content-Type: text/html; charset=utf-8
// Set-Cookie: uLocale=en_US; Max-Age=1296000;
//     Expires=Fri, 01 May 2026 15:19:47 GMT; Domain=.xiaomi.com; Path=/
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
// Cookie: pass_ua=web; deviceId=wb_DEVICE_ID_UUID; userId=userEmail@example.com; uLocale=en_US
//
// HTTP/1.1 200 OK
// Content-Type: text/plain;charset=UTF-8
// Set-Cookie: uLocale=en_US; Max-Age=1296000;
//     Expires=Fri, 01 May 2026 15:19:55 GMT; Domain=.xiaomi.com; Path=/
// Set-Cookie: identity_session=SESSION_TOKEN; Domain=account.xiaomi.com; Path=/identity
//
// &&&START&&&{
//   "code": 2, "flag": 8, "option": 8, "options": [8], "version": "v2",
//   "showFastUpdateEmailLink": false, "externalId": "1234567890", "retrieveType": "bind",
//   "trustCheckBox": false, "trustCheckBoxSelected": false, "directVerify": true
// }
//
// Request 5 — POST sendEmailTicket
//
// POST /identity/auth/sendEmailTicket?_dc=1776352795405 HTTP/1.1
// Host: account.xiaomi.com
// User-Agent: Android-7.1.1-1.0.0-ONEPLUS A3010-136-AAAAAAAAAAAAA APP/xiaomi.smarthome APPV/62830
// Cookie: pass_ua=web; deviceId=wb_DEVICE_ID_UUID; userId=userEmail@example.com;
//     identity_session=SESSION_TOKEN; uLocale=en_US
// Content-Type: application/x-www-form-urlencoded
//
// retry=0&icode=&_json=true
//
// HTTP/1.1 200 OK
// Content-Type: text/plain;charset=UTF-8
// Set-Cookie: uLocale=en_US; Max-Age=1296000;
//     Expires=Fri, 01 May 2026 15:19:55 GMT; Domain=.xiaomi.com; Path=/
//
// &&&START&&&{"code":0,"desc":"成功"}
//
// The original delivery form has three fields. The client also sends _flag=8
// for email, following hass-xiaomi-miot v1.1.6.
//
// The 2FA handler receives the prompt. The test supplies ticket "123456".
//
// Request 6 — POST verifyEmail
//
// POST /identity/auth/verifyEmail?_dc=1776352853916 HTTP/1.1
// Host: account.xiaomi.com
// User-Agent: Android-7.1.1-1.0.0-ONEPLUS A3010-136-AAAAAAAAAAAAA APP/xiaomi.smarthome APPV/62830
// Cookie: pass_ua=web; deviceId=wb_DEVICE_ID_UUID; userId=userEmail@example.com;
//     identity_session=SESSION_TOKEN; uLocale=en_US
// Content-Type: application/x-www-form-urlencoded
//
// _flag=8&ticket=123456&trust=false&_json=true
//
// HTTP/1.1 200 OK
// Content-Type: application/json;charset=UTF-8
// Set-Cookie: uLocale=en_US; Max-Age=1296000;
//     Expires=Fri, 01 May 2026 15:20:55 GMT; Domain=.xiaomi.com; Path=/
// Set-Cookie: identity_session=SESSION_TOKEN_UPDATED; Domain=account.xiaomi.com; Path=/identity
//
// &&&START&&&{
//   "code": 0,
//   "location": "https://account.xiaomi.com/identity/result/check
//       ?callback=https%3A%2F%2Faccount.xiaomi.com%2Fpass%2FserviceLoginAuth2%2Fend%3FuserId%3D1234567890
//       %26sid%3Dxiaomiio%26callback%3Dhttps%253A%252F%252Fsts.api.io.mi.com%252Fsts&userId=1234567890
//       &sid=xiaomiio&tokenType=pwdLogin&identityToken=TEST_IDENTITY_TOKEN&_sign=TEST_SIGN"
// }
//
// Request 7 — GET identity/result/check (no_redirects)
//
// GET /identity/result/check?callback=https%3A%2F%2Faccount.xiaomi.com%2Fpass%2FserviceLoginAuth2%2Fend
//     %3FuserId%3D1234567890%26sid%3Dxiaomiio%26callback%3Dhttps%253A%252F%252Fsts.api.io.mi.com%252Fsts
//     &userId=1234567890&sid=xiaomiio&tokenType=pwdLogin&identityToken=TEST_IDENTITY_TOKEN
//     &_sign=TEST_SIGN HTTP/1.1
// Host: account.xiaomi.com
// User-Agent: Android-7.1.1-1.0.0-ONEPLUS A3010-136-AAAAAAAAAAAAA APP/xiaomi.smarthome APPV/62830
// Cookie: pass_ua=web; deviceId=wb_DEVICE_ID_UUID; userId=userEmail@example.com;
//     identity_session=SESSION_TOKEN_UPDATED; uLocale=en_US
//
// HTTP/1.1 302 Found
// Content-Type: application/octet-stream
// Set-Cookie: uLocale=en_US; Max-Age=1296000;
//     Expires=Fri, 01 May 2026 15:20:57 GMT; Domain=.xiaomi.com; Path=/
// Location: https://account.xiaomi.com/pass/serviceLoginAuth2/end?userId=1234567890&sid=xiaomiio
//     &callback=https%3A%2F%2Fsts.api.io.mi.com%2Fsts&identityMask=8&_authenticationToken=TEST_AUTH_TOKEN
//     &_signature=TEST_SIGNATURE
//
// The original example includes identity_session in request 8. The test checks
// that the cookie jar omits it on /pass because its path is /identity.
// The client reads extension-pragma before following Location. The test also
// covers a numeric user ID supplied only by Set-Cookie.
//
// Request 8 — GET serviceLoginAuth2/end (no_redirects)
//
// GET /pass/serviceLoginAuth2/end?userId=1234567890&sid=xiaomiio
//     &callback=https%3A%2F%2Fsts.api.io.mi.com%2Fsts&identityMask=8&_authenticationToken=TEST_AUTH_TOKEN
//     &_signature=TEST_SIGNATURE HTTP/1.1
// Host: account.xiaomi.com
// User-Agent: Android-7.1.1-1.0.0-ONEPLUS A3010-136-AAAAAAAAAAAAA APP/xiaomi.smarthome APPV/62830
// Cookie: pass_ua=web; deviceId=wb_DEVICE_ID_UUID; userId=userEmail@example.com;
//     identity_session=SESSION_TOKEN_UPDATED; uLocale=en_US
//
// HTTP/1.1 302 Found
// Content-Type: application/octet-stream
// extension-pragma: {"ssecurity":"dGVzdC1zZWNyZXQta2V5IQ==","userId":1234567890}
// Location: https://sts.api.io.mi.com/sts?sid=xiaomiio&userId=1234567890&serviceToken=TEST_STS_REDIRECT
// Set-Cookie: userId=1234567890; Domain=account.xiaomi.com; Path=/
//
// Request 9 — GET STS URL
//
// GET /sts?sid=xiaomiio&userId=1234567890&serviceToken=TEST_STS_REDIRECT HTTP/1.1
// Host: sts.api.io.mi.com
// User-Agent: Android-7.1.1-1.0.0-ONEPLUS A3010-136-AAAAAAAAAAAAA APP/xiaomi.smarthome APPV/62830
//
// HTTP/1.1 200 OK
// Content-Type: application/json
// Set-Cookie: serviceToken=TEST_SERVICE_TOKEN; Domain=.mi.com; Path=/
//
// {}
//
// Expected: `login()` returns `Ok(())`.

use super::{
    fixtures::*,
    mock_transport::response,
    two_factor::{
        assert_delivery, assert_email_login, assert_login_redirects, assert_verification, RETRY,
        WRONG_CODE,
    },
};

#[tokio::test]
async fn test_2fa_happy_path_login_succeeds() {
    let mut mi = client(email_login());
    login(&mut mi, USER, &[EMAIL]).await.unwrap();
    assert_email_login(&mi.transport.finish());
}

// Scripted HTTP sequence for the retry scenario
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
//     Expires=Tue, 11-May-2027 15:19:46 GMT
// Set-Cookie: pass_ua=web; Domain=account.xiaomi.com; Max-Age=7689600; Path=/;
//     Expires=Tue, 14-Jul-2026 15:19:46 GMT
// Set-Cookie: uLocale=en_US; Max-Age=1296000;
//     Expires=Fri, 01 May 2026 15:19:46 GMT; Domain=.xiaomi.com; Path=/
//
// &&&START&&&{
//   "serviceParam": "{\"checkSafePhone\":false,\"checkSafeAddress\":false,\"lsrp_score\":0.0}",
//   "qs": "%3Fsid%3Dxiaomiio%26_json%3Dtrue%26_locale%3Den_US",
//   "code": 70016, "description": "登录验证失败", "securityStatus": 0,
//   "_sign": "USER_AUTH_SIGN", "sid": "xiaomiio",
//   "result": "error", "miDemo": 0, "captchaUrl": null,
//   "callback": "https://sts.api.io.mi.com/sts",
//   "location": "https://account.xiaomi.com/fe/service/login?_json=true&_locale=en_US&sid=xiaomiio
//       &qs=%253Fsid%253Dxiaomiio%2526_json%253Dtrue%2526_locale%253Den_US
//       &callback=https%3A%2F%2Fsts.api.io.mi.com%2Fsts&_sign=USER_AUTH_SIGN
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
// Cookie: userId=userEmail@example.com; pass_ua=web; deviceId=wb_DEVICE_ID_UUID; uLocale=en_US
// Content-Type: application/x-www-form-urlencoded
//
// hash=USER_PASSWORD_HASH&_json=true&sid=xiaomiio&callback=https%3A%2F%2Fsts.api.io.mi.com%2Fsts
//     &qs=%253Fsid%253Dxiaomiio%2526_json%253Dtrue&_sign=USER_AUTH_SIGN&user=userEmail%40example.com
//
// HTTP/1.1 200 OK
// Content-Type: application/json
// Set-Cookie: deviceId=wb_DEVICE_ID_UUID; Domain=account.xiaomi.com; Max-Age=33696000; Path=/;
//     Expires=Tue, 11-May-2027 15:19:47 GMT
// Set-Cookie: uLocale=en_US; Max-Age=1296000;
//     Expires=Fri, 01 May 2026 15:19:47 GMT; Domain=.xiaomi.com; Path=/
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
// Cookie: pass_ua=web; deviceId=wb_DEVICE_ID_UUID; userId=userEmail@example.com; uLocale=en_US
//
// HTTP/1.1 200 OK
// Content-Type: text/html; charset=utf-8
// Set-Cookie: uLocale=en_US; Max-Age=1296000;
//     Expires=Fri, 01 May 2026 15:19:47 GMT; Domain=.xiaomi.com; Path=/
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
// Cookie: pass_ua=web; deviceId=wb_DEVICE_ID_UUID; userId=userEmail@example.com; uLocale=en_US
//
// HTTP/1.1 200 OK
// Content-Type: text/plain;charset=UTF-8
// Set-Cookie: uLocale=en_US; Max-Age=1296000;
//     Expires=Fri, 01 May 2026 15:19:55 GMT; Domain=.xiaomi.com; Path=/
// Set-Cookie: identity_session=SESSION_TOKEN; Domain=account.xiaomi.com; Path=/identity
//
// &&&START&&&{
//   "code": 2, "flag": 8, "option": 8, "options": [8], "version": "v2",
//   "showFastUpdateEmailLink": false, "externalId": "1234567890", "retrieveType": "bind",
//   "trustCheckBox": false, "trustCheckBoxSelected": false, "directVerify": true
// }
//
// Request 5 — POST sendEmailTicket
//
// POST /identity/auth/sendEmailTicket?_dc=1776352795405 HTTP/1.1
// Host: account.xiaomi.com
// User-Agent: Android-7.1.1-1.0.0-ONEPLUS A3010-136-AAAAAAAAAAAAA APP/xiaomi.smarthome APPV/62830
// Cookie: pass_ua=web; deviceId=wb_DEVICE_ID_UUID; userId=userEmail@example.com;
//     identity_session=SESSION_TOKEN; uLocale=en_US
// Content-Type: application/x-www-form-urlencoded
//
// retry=0&icode=&_json=true
//
// HTTP/1.1 200 OK
// Content-Type: text/plain;charset=UTF-8
// Set-Cookie: uLocale=en_US; Max-Age=1296000;
//     Expires=Fri, 01 May 2026 15:19:55 GMT; Domain=.xiaomi.com; Path=/
//
// &&&START&&&{"code":0,"desc":"成功"}
//
// The original delivery form has three fields. The client also sends _flag=8
// for email, following hass-xiaomi-miot v1.1.6.
//
// The handler first supplies "000000". The archive shows one failed verification (70014).
//
// Request 6a — POST verifyEmail (wrong code "000000")
//
// POST /identity/auth/verifyEmail?_dc=1776506910293 HTTP/1.1
// Host: account.xiaomi.com
// User-Agent: Android-7.1.1-1.0.0-ONEPLUS A3010-136-AAAAAAAAAAAAA APP/xiaomi.smarthome APPV/62830
// Cookie: pass_ua=web; deviceId=wb_DEVICE_ID_UUID; userId=userEmail@example.com;
//     identity_session=SESSION_TOKEN; uLocale=en_US
// Content-Type: application/x-www-form-urlencoded
//
// _flag=8&ticket=000000&trust=false&_json=true
//
// HTTP/1.1 200 OK
// Content-Type: application/json;charset=UTF-8
// Set-Cookie: uLocale=en_US; Domain=.xiaomi.com; Path=/
//
// &&&START&&&{
//   "code": 70014, "action": "",
//   "title": "",
//   "tips": "Verification code error", "desc": "验证码错误"
// }
//
// The handler prompts again with "Incorrect code. Please try again."
// The following success is a simulated continuation in the same identity session.
//
// Request 6b — POST verifyEmail (correct code "123456")
//
// POST /identity/auth/verifyEmail?_dc=1776352853916 HTTP/1.1
// Host: account.xiaomi.com
// User-Agent: Android-7.1.1-1.0.0-ONEPLUS A3010-136-AAAAAAAAAAAAA APP/xiaomi.smarthome APPV/62830
// Cookie: pass_ua=web; deviceId=wb_DEVICE_ID_UUID; userId=userEmail@example.com;
//     identity_session=SESSION_TOKEN; uLocale=en_US
// Content-Type: application/x-www-form-urlencoded
//
// _flag=8&ticket=123456&trust=false&_json=true
//
// HTTP/1.1 200 OK
// Content-Type: application/json;charset=UTF-8
// Set-Cookie: uLocale=en_US; Max-Age=1296000;
//     Expires=Fri, 01 May 2026 15:20:55 GMT; Domain=.xiaomi.com; Path=/
// Set-Cookie: identity_session=SESSION_TOKEN_UPDATED; Domain=account.xiaomi.com; Path=/identity
//
// &&&START&&&{
//   "code": 0,
//   "location": "https://account.xiaomi.com/identity/result/check
//       ?callback=https%3A%2F%2Faccount.xiaomi.com%2Fpass%2FserviceLoginAuth2%2Fend%3FuserId%3D1234567890
//       %26sid%3Dxiaomiio%26callback%3Dhttps%253A%252F%252Fsts.api.io.mi.com%252Fsts&userId=1234567890
//       &sid=xiaomiio&tokenType=pwdLogin&identityToken=TEST_IDENTITY_TOKEN&_sign=TEST_SIGN"
// }
//
// Request 7 — GET identity/result/check (no_redirects)
//
// GET /identity/result/check?callback=https%3A%2F%2Faccount.xiaomi.com%2Fpass%2FserviceLoginAuth2%2Fend
//     %3FuserId%3D1234567890%26sid%3Dxiaomiio%26callback%3Dhttps%253A%252F%252Fsts.api.io.mi.com%252Fsts
//     &userId=1234567890&sid=xiaomiio&tokenType=pwdLogin&identityToken=TEST_IDENTITY_TOKEN
//     &_sign=TEST_SIGN HTTP/1.1
// Host: account.xiaomi.com
// User-Agent: Android-7.1.1-1.0.0-ONEPLUS A3010-136-AAAAAAAAAAAAA APP/xiaomi.smarthome APPV/62830
// Cookie: pass_ua=web; deviceId=wb_DEVICE_ID_UUID; userId=userEmail@example.com;
//     identity_session=SESSION_TOKEN_UPDATED; uLocale=en_US
//
// HTTP/1.1 302 Found
// Content-Type: application/octet-stream
// Set-Cookie: uLocale=en_US; Max-Age=1296000;
//     Expires=Fri, 01 May 2026 15:20:57 GMT; Domain=.xiaomi.com; Path=/
// Location: https://account.xiaomi.com/pass/serviceLoginAuth2/end?userId=1234567890&sid=xiaomiio
//     &callback=https%3A%2F%2Fsts.api.io.mi.com%2Fsts&identityMask=8&_authenticationToken=TEST_AUTH_TOKEN
//     &_signature=TEST_SIGNATURE
//
// The original example includes identity_session in request 8. The test checks
// that the cookie jar omits it on /pass because its path is /identity.
// The client reads extension-pragma before following Location. The test also
// covers a numeric user ID supplied only by Set-Cookie.
//
// Request 8 — GET serviceLoginAuth2/end (no_redirects)
//
// GET /pass/serviceLoginAuth2/end?userId=1234567890&sid=xiaomiio
//     &callback=https%3A%2F%2Fsts.api.io.mi.com%2Fsts&identityMask=8&_authenticationToken=TEST_AUTH_TOKEN
//     &_signature=TEST_SIGNATURE HTTP/1.1
// Host: account.xiaomi.com
// User-Agent: Android-7.1.1-1.0.0-ONEPLUS A3010-136-AAAAAAAAAAAAA APP/xiaomi.smarthome APPV/62830
// Cookie: pass_ua=web; deviceId=wb_DEVICE_ID_UUID; userId=userEmail@example.com;
//     identity_session=SESSION_TOKEN_UPDATED; uLocale=en_US
//
// HTTP/1.1 302 Found
// Content-Type: application/octet-stream
// extension-pragma: {"ssecurity":"dGVzdC1zZWNyZXQta2V5IQ==","userId":1234567890}
// Location: https://sts.api.io.mi.com/sts?sid=xiaomiio&userId=1234567890&serviceToken=TEST_STS_REDIRECT
// Set-Cookie: userId=1234567890; Domain=account.xiaomi.com; Path=/
//
// Request 9 — GET STS URL
//
// GET /sts?sid=xiaomiio&userId=1234567890&serviceToken=TEST_STS_REDIRECT HTTP/1.1
// Host: sts.api.io.mi.com
// User-Agent: Android-7.1.1-1.0.0-ONEPLUS A3010-136-AAAAAAAAAAAAA APP/xiaomi.smarthome APPV/62830
//
// HTTP/1.1 200 OK
// Content-Type: application/json
// Set-Cookie: serviceToken=TEST_SERVICE_TOKEN; Domain=.mi.com; Path=/
//
// {}
//
// Login succeeds after two prompts and a single delivery.
#[tokio::test]
async fn test_2fa_wrong_code_then_correct_code_login_succeeds() {
    let mut responses = email_login();
    responses.insert(5, response(200, WRONG_CODE));
    let mut mi = client(responses);
    login(
        &mut mi,
        USER,
        &[("8", "", Some("000000")), ("8", RETRY, Some("123456"))],
    )
    .await
    .unwrap();
    let sent = mi.transport.finish();
    assert_eq!(sent.len(), 10);
    assert_delivery(&sent);
    assert_verification(&sent[5], "000000");
    assert_verification(&sent[6], "123456");
    assert_login_redirects(&sent[7..]);
}

// Simulated login with a tips page before the final redirect.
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
//     Expires=Tue, 11-May-2027 15:19:46 GMT
// Set-Cookie: pass_ua=web; Domain=account.xiaomi.com; Max-Age=7689600; Path=/;
//     Expires=Tue, 14-Jul-2026 15:19:46 GMT
// Set-Cookie: uLocale=en_US; Max-Age=1296000;
//     Expires=Fri, 01 May 2026 15:19:46 GMT; Domain=.xiaomi.com; Path=/
//
// &&&START&&&{
//   "serviceParam": "{\"checkSafePhone\":false,\"checkSafeAddress\":false,\"lsrp_score\":0.0}",
//   "qs": "%3Fsid%3Dxiaomiio%26_json%3Dtrue%26_locale%3Den_US",
//   "code": 70016, "description": "登录验证失败", "securityStatus": 0,
//   "_sign": "USER_AUTH_SIGN", "sid": "xiaomiio",
//   "result": "error", "miDemo": 0, "captchaUrl": null,
//   "callback": "https://sts.api.io.mi.com/sts",
//   "location": "https://account.xiaomi.com/fe/service/login?_json=true&_locale=en_US&sid=xiaomiio
//       &qs=%253Fsid%253Dxiaomiio%2526_json%253Dtrue%2526_locale%253Den_US
//       &callback=https%3A%2F%2Fsts.api.io.mi.com%2Fsts&_sign=USER_AUTH_SIGN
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
// Cookie: userId=userEmail@example.com; pass_ua=web; deviceId=wb_DEVICE_ID_UUID; uLocale=en_US
// Content-Type: application/x-www-form-urlencoded
//
// hash=USER_PASSWORD_HASH&_json=true&sid=xiaomiio&callback=https%3A%2F%2Fsts.api.io.mi.com%2Fsts
//     &qs=%253Fsid%253Dxiaomiio%2526_json%253Dtrue&_sign=USER_AUTH_SIGN&user=userEmail%40example.com
//
// HTTP/1.1 200 OK
// Content-Type: application/json
// Set-Cookie: deviceId=wb_DEVICE_ID_UUID; Domain=account.xiaomi.com; Max-Age=33696000; Path=/;
//     Expires=Tue, 11-May-2027 15:19:47 GMT
// Set-Cookie: uLocale=en_US; Max-Age=1296000;
//     Expires=Fri, 01 May 2026 15:19:47 GMT; Domain=.xiaomi.com; Path=/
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
// Cookie: pass_ua=web; deviceId=wb_DEVICE_ID_UUID; userId=userEmail@example.com; uLocale=en_US
//
// HTTP/1.1 200 OK
// Content-Type: text/html; charset=utf-8
// Set-Cookie: uLocale=en_US; Max-Age=1296000;
//     Expires=Fri, 01 May 2026 15:19:47 GMT; Domain=.xiaomi.com; Path=/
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
// Cookie: pass_ua=web; deviceId=wb_DEVICE_ID_UUID; userId=userEmail@example.com; uLocale=en_US
//
// HTTP/1.1 200 OK
// Content-Type: text/plain;charset=UTF-8
// Set-Cookie: uLocale=en_US; Max-Age=1296000;
//     Expires=Fri, 01 May 2026 15:19:55 GMT; Domain=.xiaomi.com; Path=/
// Set-Cookie: identity_session=SESSION_TOKEN; Domain=account.xiaomi.com; Path=/identity
//
// &&&START&&&{
//   "code": 2, "flag": 8, "option": 8, "options": [8], "version": "v2",
//   "showFastUpdateEmailLink": false, "externalId": "1234567890", "retrieveType": "bind",
//   "trustCheckBox": false, "trustCheckBoxSelected": false, "directVerify": true
// }
//
// Request 5 — POST sendEmailTicket
//
// POST /identity/auth/sendEmailTicket?_dc=1776352795405 HTTP/1.1
// Host: account.xiaomi.com
// User-Agent: Android-7.1.1-1.0.0-ONEPLUS A3010-136-AAAAAAAAAAAAA APP/xiaomi.smarthome APPV/62830
// Cookie: pass_ua=web; deviceId=wb_DEVICE_ID_UUID; userId=userEmail@example.com;
//     identity_session=SESSION_TOKEN; uLocale=en_US
// Content-Type: application/x-www-form-urlencoded
//
// retry=0&icode=&_json=true
//
// HTTP/1.1 200 OK
// Content-Type: text/plain;charset=UTF-8
// Set-Cookie: uLocale=en_US; Max-Age=1296000;
//     Expires=Fri, 01 May 2026 15:19:55 GMT; Domain=.xiaomi.com; Path=/
//
// &&&START&&&{"code":0,"desc":"成功"}
//
// The original delivery form has three fields. The client also sends _flag=8
// for email, following hass-xiaomi-miot v1.1.6.
//
// The 2FA handler supplies ticket "123456".
//
// Request 6 — POST verifyEmail
//
// POST /identity/auth/verifyEmail?_dc=1776352853916 HTTP/1.1
// Host: account.xiaomi.com
// User-Agent: Android-7.1.1-1.0.0-ONEPLUS A3010-136-AAAAAAAAAAAAA APP/xiaomi.smarthome APPV/62830
// Cookie: pass_ua=web; deviceId=wb_DEVICE_ID_UUID; userId=userEmail@example.com;
//     identity_session=SESSION_TOKEN; uLocale=en_US
// Content-Type: application/x-www-form-urlencoded
//
// _flag=8&ticket=123456&trust=false&_json=true
//
// HTTP/1.1 200 OK
// Content-Type: application/json;charset=UTF-8
// Set-Cookie: uLocale=en_US; Max-Age=1296000;
//     Expires=Fri, 01 May 2026 15:20:55 GMT; Domain=.xiaomi.com; Path=/
// Set-Cookie: identity_session=SESSION_TOKEN_UPDATED; Domain=account.xiaomi.com; Path=/identity
//
// &&&START&&&{
//   "code": 0,
//   "location": "https://account.xiaomi.com/identity/result/check
//       ?callback=https%3A%2F%2Faccount.xiaomi.com%2Fpass%2FserviceLoginAuth2%2Fend%3FuserId%3D1234567890
//       %26sid%3Dxiaomiio%26callback%3Dhttps%253A%252F%252Fsts.api.io.mi.com%252Fsts&userId=1234567890
//       &sid=xiaomiio&tokenType=pwdLogin&identityToken=TEST_IDENTITY_TOKEN&_sign=TEST_SIGN"
// }
//
// Request 7 — GET identity/result/check (no_redirects)
//
// GET /identity/result/check?callback=https%3A%2F%2Faccount.xiaomi.com%2Fpass%2FserviceLoginAuth2%2Fend
//     %3FuserId%3D1234567890%26sid%3Dxiaomiio%26callback%3Dhttps%253A%252F%252Fsts.api.io.mi.com%252Fsts
//     &userId=1234567890&sid=xiaomiio&tokenType=pwdLogin&identityToken=TEST_IDENTITY_TOKEN
//     &_sign=TEST_SIGN HTTP/1.1
// Host: account.xiaomi.com
// User-Agent: Android-7.1.1-1.0.0-ONEPLUS A3010-136-AAAAAAAAAAAAA APP/xiaomi.smarthome APPV/62830
// Cookie: pass_ua=web; deviceId=wb_DEVICE_ID_UUID; userId=userEmail@example.com;
//     identity_session=SESSION_TOKEN_UPDATED; uLocale=en_US
//
// HTTP/1.1 302 Found
// Content-Type: application/octet-stream
// Set-Cookie: uLocale=en_US; Max-Age=1296000;
//     Expires=Fri, 01 May 2026 15:20:57 GMT; Domain=.xiaomi.com; Path=/
// Location: https://account.xiaomi.com/pass/serviceLoginAuth2/end?userId=1234567890&sid=xiaomiio
//     &callback=https%3A%2F%2Fsts.api.io.mi.com%2Fsts&identityMask=8&_authenticationToken=TEST_AUTH_TOKEN
//     &_signature=TEST_SIGNATURE
//
// The jar omits identity_session on /pass. The first response has no
// extension-pragma, so the client must retry with the new seen cookie.
//
// Request 8 — GET serviceLoginAuth2/end (no_redirects)
//
// GET /pass/serviceLoginAuth2/end?userId=1234567890&sid=xiaomiio
//     &callback=https%3A%2F%2Fsts.api.io.mi.com%2Fsts&identityMask=8&_authenticationToken=TEST_AUTH_TOKEN
//     &_signature=TEST_SIGNATURE HTTP/1.1
// Host: account.xiaomi.com
// User-Agent: Android-7.1.1-1.0.0-ONEPLUS A3010-136-AAAAAAAAAAAAA APP/xiaomi.smarthome APPV/62830
// Cookie: pass_ua=web; deviceId=wb_DEVICE_ID_UUID; userId=userEmail@example.com; uLocale=en_US
//
// HTTP/1.1 200 OK
// Content-Type: text/html;charset=UTF-8
// Set-Cookie: seen=yes; Path=/
//
// <html><head><title>Xiaomi Account - Tips</title></head></html>
//
// Request 8, retry — GET serviceLoginAuth2/end
//
// GET /pass/serviceLoginAuth2/end?userId=1234567890&sid=xiaomiio
//     &callback=https%3A%2F%2Fsts.api.io.mi.com%2Fsts&identityMask=8&_authenticationToken=TEST_AUTH_TOKEN
//     &_signature=TEST_SIGNATURE HTTP/1.1
// Host: account.xiaomi.com
// User-Agent: Android-7.1.1-1.0.0-ONEPLUS A3010-136-AAAAAAAAAAAAA APP/xiaomi.smarthome APPV/62830
// Cookie: pass_ua=web; deviceId=wb_DEVICE_ID_UUID; userId=userEmail@example.com; uLocale=en_US; seen=yes
//
// HTTP/1.1 302 Found
// Content-Type: application/octet-stream
// extension-pragma: {"ssecurity":"dGVzdC1zZWNyZXQta2V5IQ==","userId":1234567890}
// Location: https://sts.api.io.mi.com/sts?sid=xiaomiio&userId=1234567890&serviceToken=TEST_STS_REDIRECT
// Set-Cookie: userId=1234567890; Domain=account.xiaomi.com; Path=/
//
// Read extension-pragma and Location from the retry before continuing to STS.
//
// Request 9 — GET STS URL
//
// GET /sts?sid=xiaomiio&userId=1234567890&serviceToken=TEST_STS_REDIRECT HTTP/1.1
// Host: sts.api.io.mi.com
// User-Agent: Android-7.1.1-1.0.0-ONEPLUS A3010-136-AAAAAAAAAAAAA APP/xiaomi.smarthome APPV/62830
//
// HTTP/1.1 200 OK
// Content-Type: application/json
// Set-Cookie: serviceToken=TEST_SERVICE_TOKEN; Domain=.mi.com; Path=/
//
// {}
//
// Login succeeds after exactly one retry.
#[tokio::test]
async fn tips_page_retries_once_and_reads_extension_pragma_on_the_second_response() {
    let mut responses = email_login();
    responses.insert(
        7,
        response(
            200,
            "<html><head><title>Xiaomi Account - Tips</title></head></html>",
        )
        .set_cookie("seen=yes; Path=/"),
    );
    let mut mi = client(responses);
    login(&mut mi, USER, &[EMAIL]).await.unwrap();
    assert_eq!(mi.session.unwrap().ssecurity, b"test-secret-key!");
    let sent = mi.transport.finish();
    assert_eq!(sent.len(), 10);
    assert_eq!(sent[7].method, crate::transport::HttpMethod::Get);
    assert_eq!(sent[7].url, END);
    assert_eq!(sent[8].method, crate::transport::HttpMethod::Get);
    assert_eq!(sent[8].url, END);
    assert_eq!(sent[9].url, STS);
    assert_eq!(sent[7].cookie("seen"), None);
    assert_eq!(sent[8].cookie("seen"), Some("yes"));
}
