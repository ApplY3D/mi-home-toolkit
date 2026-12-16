// Integration test: correct password, no 2FA — step 2 returns `ssecurity` directly.
//
// Simulated direct login. The password response supplies the key and numeric userId
// directly, so the next GET goes straight to STS. The shared test script uses
// shorter values and seeds deviceId on the first GET.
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
// Set-Cookie: deviceId=wb_DEVICE_ID_UUID; Domain=account.xiaomi.com; Path=/
//
// &&&START&&&{
//   "qs": "%3Fsid%3Dxiaomiio%26_json%3Dtrue",
//   "code": 70016,
//   "_sign": "USER_SIGN", "sid": "xiaomiio",
//   "result": "error", "captchaUrl": null,
//   "callback": "https://sts.api.io.mi.com/sts",
//   "location": ""
// }
//
// Request 2 — POST serviceLoginAuth2
//
// POST /pass/serviceLoginAuth2 HTTP/1.1
// Host: account.xiaomi.com
// User-Agent: Android-7.1.1-1.0.0-ONEPLUS A3010-136-AAAAAAAAAAAAA APP/xiaomi.smarthome APPV/62830
// Cookie: userId=userEmail@example.com; deviceId=wb_DEVICE_ID_UUID
// Content-Type: application/x-www-form-urlencoded
//
// hash=USER_PASSWORD_HASH&_json=true&sid=xiaomiio&callback=https%3A%2F%2Fsts.api.io.mi.com%2Fsts
//     &qs=%253Fsid%253Dxiaomiio%2526_json%253Dtrue&_sign=USER_SIGN&user=userEmail%40example.com
//
// HTTP/1.1 200 OK
// Content-Type: application/json
//
// &&&START&&&{
//   "qs": "%3Fsid%3Dxiaomiio%26_json%3Dtrue", "ssecurity": "dGVzdC1zZWNyZXQta2V5IQ==",
//   "code": 0, "userId": 1234567890,
//   "result": "ok", "captchaUrl": null,
//   "location": "https://sts.api.io.mi.com/sts?d=TEST_DEVICE&ticket=0"
// }
//
// Request 3 — GET `location`
//
// GET /sts?d=TEST_DEVICE&ticket=0 HTTP/1.1
// Host: sts.api.io.mi.com
// User-Agent: Android-7.1.1-1.0.0-ONEPLUS A3010-136-AAAAAAAAAAAAA APP/xiaomi.smarthome APPV/62830
//
// HTTP/1.1 200 OK
// Content-Type: application/json
// Set-Cookie: userId=1234567890
// Set-Cookie: serviceToken=TEST_SERVICE_TOKEN
//
// ok
//
// A Set-Cookie value without attributes or a trailing semicolon is valid.
// The client must still find and store the service token.

use super::{fixtures::*, login::assert_password_login, mock_transport::response};
use crate::transport::HttpMethod::Get;

#[tokio::test]
async fn test_no_2fa_login_reads_service_token_without_cookie_attributes() {
    const LOCATION: &str = "https://sts.api.io.mi.com/sts?d=TEST_DEVICE&ticket=0";
    let mut mi = client(vec![
        sign(),
        direct_to(LOCATION),
        response(200, "ok")
            .set_cookie("userId=42")
            .set_cookie("serviceToken=test-token"),
    ]);
    mi.login(USER, PASSWORD).await.unwrap();
    let session = mi.session.unwrap();
    assert_eq!(session.user_id, "42");
    assert_eq!(session.ssecurity, b"test-secret-key!");
    assert_eq!(session.service_token, "test-token");
    let sent = mi.transport.finish();
    assert_eq!(sent.len(), 3);
    assert_password_login(&sent);
    assert_eq!(sent[2].method, Get);
    assert_eq!(sent[2].url, LOCATION);
}
