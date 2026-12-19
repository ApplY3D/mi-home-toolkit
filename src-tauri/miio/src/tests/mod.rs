mod compression;
mod cookies;
mod devices;
mod e2e_happy_path;
mod e2e_login_2fa_happy_path;
mod e2e_login_2fa_send_ticket_error;
mod e2e_login_no_2fa;
mod e2e_login_qr;
mod e2e_login_wrong_password_captcha;
mod e2e_login_wrong_password_no_captcha;
mod e2e_miot;
mod e2e_renewal;
mod e2e_yeelight;
mod fixtures;
mod login;
mod mock_transport;
mod redaction;
mod session_expiry;
mod two_factor;

use crate::*;
use mock_transport::ScriptedTransport;

#[test]
fn test_signed_nonce() {
    let mi = crate::MiCloudProtocol::new(ScriptedTransport::default());
    let result = mi
        .signed_nonce(b"test-secret-key!", "ZHVtbXktbm9uY2Uh")
        .unwrap();
    let expect = "LDO3NEBToZ6lCH6cEawSMRTGVg2f5dGvC87jh2X3CG4=";
    assert_eq!(result, expect);
}

#[test]
fn generate_signature() {
    let mi = MiCloudProtocol::new(ScriptedTransport::default());
    let result = mi
        .generate_signature(
            "/home/device_list",
            "LDO3NEBToZ6lCH6cEawSMRTGVg2f5dGvC87jh2X3CG4=",
            "ZHVtbXktbm9uY2Uh",
            &json!({"data": json!({"getVirtualModel":false,"getHuamiDevices":0})}),
        )
        .unwrap();
    let expect = "f7qgYDfWD+Txxvnli+UAr2jfDpV3/+6F6yuPxCWzcyQ=";
    assert_eq!(result, expect);
}

#[test]
fn parse_response_json() {
    let res = crate::parse_response_json("&&&START&&&{\"_nonce\":\"ZHVtbXktbm9uY2Uh\",\"data\":{\"getVirtualModel\":false,\"getHuamiDevices\":0}}").unwrap();
    assert_eq!(res["_nonce"], "ZHVtbXktbm9uY2Uh");
    assert_eq!(res["data"]["getVirtualModel"], false);
    assert_eq!(res["data"]["getHuamiDevices"], 0);
}

#[test]
fn serde_value_to_string() {
    let obj = json!({
        "string": "string",
        "bool": true,
        "number": 1
    });
    assert_eq!(crate::serde_value_to_string(&obj["string"]), "string");
    assert_eq!(crate::serde_value_to_string(&obj["bool"]), "true");
    assert_eq!(crate::serde_value_to_string(&obj["number"]), "1");
}

#[test]
fn object_to_query_string() {
    let obj = json!({
        "_nonce": "ZHVtbXktbm9uY2Uh",
        "data": json!({"getVirtualModel":false,"getHuamiDevices":0}),
        "signature": "f7qgYDfWD+Txxvnli+UAr2jfDpV3/+6F6yuPxCWzcyQ="
    });
    let result = crate::object_to_query_string(&obj);
    let expect = "_nonce=ZHVtbXktbm9uY2Uh&data=%7B%22getHuamiDevices%22%3A0%2C%22getVirtualModel%22%3Afalse%7D&signature=f7qgYDfWD%2BTxxvnli%2BUAr2jfDpV3%2F%2B6F6yuPxCWzcyQ%3D";
    assert_eq!(result, expect);
}
