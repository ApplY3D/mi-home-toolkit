// Integration test: full E2E happy path — login with 2FA, then device list and RPC calls.
//
// Scripted HTTP sequence (derived from real HAR capture, 2026-04-17, anonymized)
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
//
// The following forms show decoded data for readability. Each call signs its own
// nonce and sends the service token under both cookie names.
//
// Request 10 — POST /app/home/device_list (get all devices)
//
// POST /app/home/device_list HTTP/1.1
// Host: ru.api.io.mi.com
// User-Agent: Android-7.1.1-1.0.0-ONEPLUS A3010-136-AAAAAAAAAAAAA APP/xiaomi.smarthome APPV/62830
// x-xiaomi-protocal-flag-cli: PROTOCAL-HTTP2
// mishop-client-id: 180100041079
// Cookie: sdkVersion=accountsdk-18.8.15; deviceId=<client_id>; userId=1234567890;
//     serviceToken=TEST_SERVICE_TOKEN; yetAnotherServiceToken=TEST_SERVICE_TOKEN; locale=en;
//     channel=MI_APP_STORE
// Content-Type: application/x-www-form-urlencoded
//
// _nonce=<nonce>&data={"getHuamiDevices":0,"getVirtualModel":false}&signature=<sig>
//
// HTTP/1.1 200 OK
// Content-Type: text/plain; charset=utf-8
//
// {"code": 0, "message": "ok", "result": {"list": [
//   {
//     "did": "100000001", "token": "TEST_DEVICE_TOKEN_1", "longitude": "0.0", "latitude": "0.0",
//     "name": "Living Room Bulb", "pid": "0",
//     "localip": "192.0.2.10", "mac": "AA:BB:CC:DD:EE:01", "ssid": "TEST_NETWORK",
//     "bssid": "11:22:33:44:55:66",
//     "parent_id": "", "parent_model": "", "show_mode": 1,
//     "model": "yeelink.light.color5",
//     "adminFlag": 1, "shareFlag": 0, "permitLevel": 16,
//     "isOnline": true, "desc": "Device online ",
//     "extra": {
//       "isSetPincode": 0, "pincodeType": 0, "fw_version": "2.0.8_0022",
//       "needVerifyCode": 0, "isPasswordEncrypt": 0
//     },
//     "uid": 1234567890, "pd_id": 66851, "password": "", "p2p_id": "",
//     "rssi": -55, "family_id": 0, "reset_flag": 0, "internet_ip": "192.0.2.1"
//   },
//   {
//     "did": "100000002", "token": "TEST_DEVICE_TOKEN_2", "longitude": "0.0", "latitude": "0.0",
//     "name": "Bedroom Bulb", "pid": "0",
//     "localip": "192.0.2.11", "mac": "AA:BB:CC:DD:EE:02", "ssid": "TEST_NETWORK",
//     "bssid": "11:22:33:44:55:66",
//     "parent_id": "", "parent_model": "", "show_mode": 1,
//     "model": "yeelink.light.color5",
//     "adminFlag": 1, "shareFlag": 0, "permitLevel": 16,
//     "isOnline": true, "desc": "Device online ",
//     "extra": {
//       "isSetPincode": 0, "pincodeType": 0, "fw_version": "2.0.8_0022",
//       "needVerifyCode": 0, "isPasswordEncrypt": 0
//     },
//     "uid": 1234567890, "pd_id": 66851, "password": "", "p2p_id": "",
//     "rssi": -60, "family_id": 0, "reset_flag": 0, "internet_ip": "192.0.2.1"
//   },
//   {
//     "did": "100000003", "token": "TEST_DEVICE_TOKEN_3", "longitude": "0.0", "latitude": "0.0",
//     "name": "Kitchen Plug", "pid": "0",
//     "localip": "192.0.2.12", "mac": "AA:BB:CC:DD:EE:03", "ssid": "TEST_NETWORK",
//     "bssid": "11:22:33:44:55:66",
//     "parent_id": "", "parent_model": "", "show_mode": 1,
//     "model": "cuco.plug.cp5",
//     "adminFlag": 1, "shareFlag": 0, "permitLevel": 16,
//     "isOnline": false, "desc": "Device offline ",
//     "extra": {
//       "isSetPincode": 0, "pincodeType": 0, "fw_version": "1.0.5_0010",
//       "needVerifyCode": 0, "isPasswordEncrypt": 0
//     },
//     "uid": 1234567890, "pd_id": 12345, "password": "", "p2p_id": "",
//     "rssi": -70, "family_id": 0, "reset_flag": 0, "internet_ip": "192.0.2.1"
//   },
//   {
//     "did": "group.100000004", "token": "TEST_GROUP_TOKEN_1234", "longitude": "0.0", "latitude": "0.0",
//     "name": "All Lights", "pid": "17",
//     "localip": "", "mac": "", "ssid": "", "bssid": "",
//     "parent_id": "", "parent_model": "", "show_mode": 1,
//     "model": "mijia.light.group4",
//     "adminFlag": 1, "shareFlag": 0, "permitLevel": 16,
//     "isOnline": false, "desc": "Device offline ",
//     "extra": {
//       "isSetPincode": 0, "pincodeType": 0,
//       "member_list": {
//         "group_did": "group.100000004", "status": "1", "display_member_switch": 0,
//         "member_ship": {"100000001": "1", "100000002": "1"}, "is_physical": false
//       }
//     },
//     "uid": 1234567890, "pd_id": 68287, "password": "", "p2p_id": "",
//     "rssi": 0, "family_id": 0, "reset_flag": 0, "internet_ip": ""
//   }
// ]}}
//
// Expected: `get_devices(None, Some("ru"))` returns `Ok(vec)` with 4 devices.
//
// Request 11 — POST /app/home/rpc/100000001 (get_prop lan_ctrl on Living Room Bulb)
//
// POST /app/home/rpc/100000001 HTTP/1.1
// Host: ru.api.io.mi.com
// User-Agent: Android-7.1.1-1.0.0-ONEPLUS A3010-136-AAAAAAAAAAAAA APP/xiaomi.smarthome APPV/62830
// x-xiaomi-protocal-flag-cli: PROTOCAL-HTTP2
// mishop-client-id: 180100041079
// Cookie: sdkVersion=accountsdk-18.8.15; deviceId=<client_id>; userId=1234567890;
//     serviceToken=TEST_SERVICE_TOKEN; yetAnotherServiceToken=TEST_SERVICE_TOKEN; locale=en;
//     channel=MI_APP_STORE
// Content-Type: application/x-www-form-urlencoded
//
// _nonce=<nonce>&data={"method":"get_prop","params":["lan_ctrl"]}&signature=<sig>
//
// HTTP/1.1 200 OK
// Content-Type: text/plain; charset=utf-8
//
// {
//   "code": 0, "exe_time": 0, "id": 1001, "message": "ok", "net_cost": 0, "ot_cost": 0,
//   "otlocalts": 1776417224461069,
//   "result": ["1"]
// }
//
// Expected: `call_device("100000001", "get_prop", Some(json!(["lan_ctrl"])), Some("ru"))` returns `Ok(["1"])`.
//
// Request 12 — POST /app/home/rpc/100000002 (get_prop lan_ctrl on Bedroom Bulb)
//
// POST /app/home/rpc/100000002 HTTP/1.1
// Host: ru.api.io.mi.com
// User-Agent: Android-7.1.1-1.0.0-ONEPLUS A3010-136-AAAAAAAAAAAAA APP/xiaomi.smarthome APPV/62830
// x-xiaomi-protocal-flag-cli: PROTOCAL-HTTP2
// mishop-client-id: 180100041079
// Cookie: sdkVersion=accountsdk-18.8.15; deviceId=<client_id>; userId=1234567890;
//     serviceToken=TEST_SERVICE_TOKEN; yetAnotherServiceToken=TEST_SERVICE_TOKEN; locale=en;
//     channel=MI_APP_STORE
// Content-Type: application/x-www-form-urlencoded
//
// _nonce=<nonce>&data={"method":"get_prop","params":["lan_ctrl"]}&signature=<sig>
//
// HTTP/1.1 200 OK
// Content-Type: text/plain; charset=utf-8
//
// {
//   "code": 0, "exe_time": 10, "id": 1002, "message": "ok", "net_cost": 162, "ot_cost": 15,
//   "otlocalts": 1776417224825623,
//   "result": ["1"]
// }
//
// Expected: `call_device("100000002", "get_prop", Some(json!(["lan_ctrl"])), Some("ru"))` returns `Ok(["1"])`.

use super::{
    devices::{assert_request, device, inventory},
    fixtures::*,
    mock_transport::response,
    two_factor::assert_email_login,
};
use serde_json::json;

const DEVICE_ID_BULB_A: &str = "100000001";
const DEVICE_ID_BULB_B: &str = "100000002";

#[tokio::test]
async fn test_e2e_happy_path_login_devices_rpc() {
    let mut responses = email_login();
    responses.extend([
        inventory(vec![
            device(DEVICE_ID_BULB_A, "Living Room Bulb", "yeelink.light.color5", true),
            device(DEVICE_ID_BULB_B, "Bedroom Bulb", "yeelink.light.color5", true),
            device("100000003", "Kitchen Plug", "cuco.plug.cp5", false),
            device("group.100000004", "All Lights", "mijia.light.group4", false),
        ]),
        response(200, r#"{"code":0,"exe_time":0,"id":1001,"message":"ok","net_cost":0,"ot_cost":0,"otlocalts":1776417224461069,"result":["1"]}"#),
        response(200, r#"{"code":0,"exe_time":10,"id":1002,"message":"ok","net_cost":162,"ot_cost":15,"otlocalts":1776417224825623,"result":["1"]}"#),
    ]);
    let mut mi = client(responses);
    login(&mut mi, USER, &[EMAIL]).await.unwrap();
    let devices = mi.get_devices(None, Some("ru")).await.unwrap();
    assert_eq!(devices.len(), 4);

    // Keep the original device IDs so we can check both RPC targets even if
    // the server changes the order of the list.
    let by_id = |id: &str| devices.iter().find(|device| device.did == id).unwrap();
    let bulb_a = by_id(DEVICE_ID_BULB_A);
    assert_eq!(bulb_a.name, "Living Room Bulb");
    assert_eq!(bulb_a.model, "yeelink.light.color5");
    assert!(bulb_a.is_online);
    let bulb_b = by_id(DEVICE_ID_BULB_B);
    assert_eq!(bulb_b.name, "Bedroom Bulb");
    assert!(bulb_b.is_online);
    let plug = by_id("100000003");
    assert_eq!(plug.name, "Kitchen Plug");
    assert_eq!(plug.model, "cuco.plug.cp5");
    assert!(!plug.is_online);
    let group = by_id("group.100000004");
    assert_eq!(group.name, "All Lights");
    assert_eq!(group.model, "mijia.light.group4");
    assert!(!group.is_online);

    let serialized = serde_json::to_value(bulb_a).unwrap();
    assert_eq!(serialized["isOnline"], true);
    assert_eq!(serialized["adminFlag"], 1);
    assert_eq!(serialized["permitLevel"], 0);
    assert_eq!(serialized["shareFlag"], 0);
    assert!(!format!("{bulb_a:?}").contains("dummy-device-token"));

    for bulb in [bulb_a, bulb_b] {
        let result = mi
            .call_device(&bulb.did, "get_prop", Some(json!(["lan_ctrl"])), Some("ru"))
            .await
            .unwrap();
        assert_eq!(result, json!(["1"]));
    }
    let sent = mi.transport.finish();
    assert_eq!(sent.len(), 12);
    assert_email_login(&sent[..9]);
    assert_request(
        &mi,
        &sent[9],
        "/home/device_list",
        json!({"getVirtualModel":false,"getHuamiDevices":0}),
    );
    for (req, path) in sent[10..]
        .iter()
        .zip(["/home/rpc/100000001", "/home/rpc/100000002"])
    {
        assert_request(
            &mi,
            req,
            path,
            json!({"method":"get_prop","params":["lan_ctrl"]}),
        );
    }
}
