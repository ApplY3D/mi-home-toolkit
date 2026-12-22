use super::{fixtures::*, mock_transport::response};
use crate::{
    transport::{HttpBody, HttpMethod},
    HttpRequest, HttpResponse, BASE64,
};
use base64::Engine;
use serde_json::{json, Value};
use url::form_urlencoded;

const READ: &str = r#"{"code":0,"result":["1"]}"#;
const WRITE: &str = r#"{"code":0,"result":["ok"]}"#;

pub(super) fn device(id: &str, name: &str, model: &str, online: bool) -> Value {
    json!({
        "did":id, "name":name, "model":model, "isOnline":online,
        "adminFlag":1, "bssid":"", "desc":"", "extra":{}, "family_id":0,
        "latitude":"", "longitude":"", "localip":"", "mac":"", "p2p_id":"",
        "parent_id":"", "parent_model":"", "password":"", "pd_id":0,
        "permitLevel":0, "pid":"0", "reset_flag":0, "rssi":0, "shareFlag":0,
        "show_mode":0, "ssid":"", "token":"dummy-device-token", "uid":42
    })
}

pub(super) fn inventory(devices: Vec<Value>) -> HttpResponse {
    response(
        200,
        &json!({"code":0, "result":{"list":devices}}).to_string(),
    )
}

pub(super) fn assert_request(mi: &Client, req: &HttpRequest, path: &str, expected: Value) {
    assert_eq!(req.method, HttpMethod::Post);
    assert_eq!(req.url, format!("https://ru.api.io.mi.com/app{path}"));
    assert_user_agent(req);
    assert_eq!(
        req.header_value("x-xiaomi-protocal-flag-cli"),
        "PROTOCAL-HTTP2"
    );
    assert_eq!(req.header_value("mishop-client-id"), "180100041079");
    assert_eq!(req.cookie("sdkVersion"), Some("accountsdk-18.8.15"));
    assert_eq!(req.cookie("deviceId"), Some("android_test"));
    assert_eq!(req.cookie("userId"), Some("42"));
    assert_eq!(req.cookie("serviceToken"), Some("test-token"));
    assert_eq!(req.cookie("yetAnotherServiceToken"), Some("test-token"));
    assert_eq!(req.cookie("channel"), Some("MI_APP_STORE"));
    let HttpBody::Raw { content_type, data } = &req.body else {
        panic!("expected a signed body")
    };
    assert_eq!(content_type, "application/x-www-form-urlencoded");
    let fields = form_urlencoded::parse(data.as_bytes())
        .into_owned()
        .collect::<Vec<_>>();
    assert_eq!(fields.len(), 3);
    let field = |name| {
        fields
            .iter()
            .find(|(key, _)| key == name)
            .unwrap()
            .1
            .as_str()
    };
    assert_eq!(
        serde_json::from_str::<Value>(field("data")).unwrap(),
        expected
    );
    let nonce = field("_nonce");
    assert_eq!(BASE64.decode(nonce).unwrap().len(), 12);
    let signed = mi.signed_nonce(b"test-secret-key!", nonce).unwrap();
    let signature = mi
        .generate_signature(path, &signed, nonce, &json!({"data":expected}))
        .unwrap();
    assert_eq!(field("signature"), signature);
}

#[tokio::test]
async fn list_refresh_and_toggle_lan_control_once_each_way() {
    let bulb = device("1", "Bulb", "test.light", true);
    let mut mi = authenticated(vec![
        inventory(vec![bulb.clone()]),
        response(200, READ),
        // A server that ignores the filter must not refresh the wrong device.
        inventory(vec![device("2", "Lamp", "test.light", true), bulb]),
        response(200, READ),
        response(200, WRITE),
        response(200, WRITE),
    ]);
    mi.set_country("ru");
    let list = mi.get_devices(None, None).await.unwrap();
    let did = &list[0].did;
    for refresh in [false, true] {
        if refresh {
            let fresh = mi.get_device(did, None).await.unwrap();
            assert_eq!(fresh.len(), 1);
            assert_eq!(&fresh[0].did, did);
        }
        let status = mi
            .call_device(did, "get_prop", Some(json!(["lan_ctrl"])), None)
            .await
            .unwrap();
        assert_eq!(status, json!(["1"]));
    }
    for value in ["0", "1"] {
        let result = mi
            .call_device(did, "set_ps", Some(json!(["cfg_lan_ctrl", value])), None)
            .await
            .unwrap();
        assert_eq!(result, json!(["ok"]));
    }
    let sent = mi.transport.finish();
    assert_eq!(sent.len(), 6);
    let list = "/home/device_list";
    let rpc = "/home/rpc/1";
    assert_request(
        &mi,
        &sent[0],
        list,
        json!({"getVirtualModel":false, "getHuamiDevices":0}),
    );
    assert_request(&mi, &sent[2], list, json!({"dids":["1"]}));
    for req in [&sent[1], &sent[3]] {
        assert_request(
            &mi,
            req,
            rpc,
            json!({"method":"get_prop","params":["lan_ctrl"]}),
        );
    }
    for (req, value) in sent[4..].iter().zip(["0", "1"]) {
        assert_request(
            &mi,
            req,
            rpc,
            json!({"method":"set_ps","params":["cfg_lan_ctrl",value]}),
        );
    }
}

#[tokio::test]
async fn transient_inventory_failures_allow_three_explicit_reads_in_one_session() {
    let mut responses = email_login();
    responses.extend([
        response(502, "Bad Gateway"),
        response(502, "Bad Gateway"),
        inventory(vec![]),
    ]);
    let mut mi = client(responses);
    login(&mut mi, USER, &[EMAIL]).await.unwrap();
    for count in [10, 11] {
        let err = mi.get_devices(None, Some("ru")).await.unwrap_err();
        assert!(!err.is::<crate::SessionExpired>());
        assert!(err.to_string().contains("502"));
        assert_eq!(mi.transport.count(), count);
    }
    assert!(mi.get_devices(None, Some("ru")).await.unwrap().is_empty());
    let sent = mi.transport.finish();
    assert_eq!(sent.len(), 12);
    for req in &sent[9..] {
        assert_request(
            &mi,
            req,
            "/home/device_list",
            json!({"getVirtualModel":false, "getHuamiDevices":0}),
        );
    }
}

#[test]
fn only_private_ipv4() {
    assert!(crate::local_address("192.168.1.20").is_some());
    for bad in [
        "",
        "8.8.8.8",
        "127.0.0.1",
        "169.254.1.1",
        "0xc0.168.1.1",
        "192.168.01.1",
        "192.168.1",
        "192.168.1.20:80",
        "::1",
        "bulb.local",
    ] {
        assert_eq!(crate::local_address(bad), None, "{bad}");
    }
}

#[tokio::test]
async fn local_candidates_match_on_the_direct_list_and_snapshot() {
    let mut valid = device("1", "Bulb", "yeelink.light.color5", false);
    valid["localip"] = json!("192.168.1.20");
    valid["token"] = json!("aA".repeat(16));
    let mut missing = valid.clone();
    missing["did"] = json!("2");
    missing.as_object_mut().unwrap().remove("localip");
    let mut bad = valid.clone();
    bad["did"] = json!("3");
    bad["token"] = json!("0".repeat(32));
    let mi = authenticated(vec![inventory(vec![valid, missing, bad])]);
    let list = mi.get_devices(None, Some("ru")).await.unwrap();
    for rows in [list, mi.inventory_snapshot("ru").devices] {
        assert_eq!(rows.len(), 3);
        for (index, row) in rows.iter().enumerate() {
            assert_eq!(row.local_control, index == 0);
            assert!(row.token.is_empty());
        }
    }
    assert!(mi.inventory_snapshot("us").devices.is_empty());
    mi.transport.finish();
}

#[tokio::test]
async fn optional_wifi_telemetry_never_replaces_identity_or_owner_checks() {
    let mut first = device("1", "Lamp", "yeelink.light.color5", true);
    first["rssi"] = json!(-60);
    first["ssid"] = json!("not for the webview");
    first["desc"] = Value::Null;
    first["localip"] = Value::Null;
    first["bssid"] = json!("02:00:00:00:00:01");
    first["latitude"] = json!("12.3456");
    first["longitude"] = json!("78.9012");
    first["p2p_id"] = json!("not for the webview");
    first["extra"] = json!({"fw_version":"2.0.8_0022","private":"not for the webview"});
    let mut other = device("2", "Bulb", "yeelink.light.color5", false);
    other["localip"] = json!("192.168.1.20");
    other["token"] = json!("11".repeat(16));
    other.as_object_mut().unwrap().remove("rssi");
    for key in ["ssid", "bssid", "p2p_id"] {
        other.as_object_mut().unwrap().remove(key);
    }
    let mut rows = vec![first, other.clone()];
    for (index, value) in [json!(null), json!("-60"), json!({}), json!(0), json!(-60.5)]
        .into_iter()
        .enumerate()
    {
        let mut row = other.clone();
        row["did"] = json!(index + 3);
        row["rssi"] = value;
        row["bssid"] = json!([]);
        row["extra"] = [json!(null), json!([]), json!({"fw_version":7})][index % 3].take();
        row["uid"] = json!(7);
        rows.push(row);
    }
    let mi = authenticated(vec![inventory(rows)]);
    let list = mi.get_devices(None, Some("ru")).await.unwrap();
    for rows in [list, mi.inventory_snapshot("ru").devices] {
        assert_eq!(rows.len(), 7);
        for (index, device) in rows.iter().enumerate() {
            assert_eq!(device.did, (index + 1).to_string());
            assert_eq!(device.local_control, index == 1);
            assert!(device.token.is_empty());
            let row = serde_json::to_value(device).unwrap();
            for key in ["ssid", "bssid", "latitude", "longitude", "p2p_id"] {
                assert!(row.get(key).is_none(), "{key}");
            }
            let extra = match index {
                0 => json!({"fw_version":"2.0.8_0022"}),
                _ => json!({}),
            };
            assert_eq!(row["extra"], extra);
            assert_eq!(row.get("rssi"), (index == 0).then_some(&json!(-60)));
        }
    }
    for field in ["did", "model", "uid", "extra", "shareFlag", "isOnline"] {
        let mut bad = other.clone();
        bad.as_object_mut().unwrap().remove(field);
        let mi = authenticated(vec![inventory(vec![other.clone(), bad])]);
        assert!(mi.get_devices(None, Some("ru")).await.is_err(), "{field}");
    }
}
