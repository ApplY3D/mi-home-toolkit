//! Synthetic extensions to the signed inventory in e2e_happy_path.rs.
//! recordings.md documents the color5 reads and string cfg_lan_ctrl writes.
//! cli-v1 d8852897c288aafe5697cc513e55f5a69ba32003, src-tauri/devices/src/features.rs
//! and cli/src/main.rs use smooth 500 for power, bright and integer RGB over
//! cloud RPC. The CLI's prefix heuristic is not evidence of model support.
//! Cloud method/params pass-through:
//! https://github.com/merdok/homebridge-miot/blob/db5161206ed2e537369e8a75c68b5b765248ba66/lib/protocol/MiCloud.js#L400-L408
//! Model-specific miIO mappings, string reports and set_ps argument types:
//! https://github.com/rytilahti/python-miio/blob/9a00e0888ef85f8d8d84888cabd9e46d1b0a18df/miio/integrations/yeelight/light/yeelight.py#L113-L120
//! https://github.com/rytilahti/python-miio/blob/9a00e0888ef85f8d8d84888cabd9e46d1b0a18df/miio/integrations/yeelight/light/yeelight.py#L344-L441
//! https://github.com/rytilahti/python-miio/blob/9a00e0888ef85f8d8d84888cabd9e46d1b0a18df/miio/integrations/yeelight/light/specs.yaml
//! Inventory pid 0 is Wi-Fi and 8 is Wi-Fi + Bluetooth. Model mappings
//! cannot establish firmware support (ceiling22 can return an empty string).
//! The python-miio driver reads lan_ctrl via get_prop and sets developer
//! mode via set_ps. Require a fresh per-device answer before either change.
//! https://github.com/lucidyan/mi-zoo/blob/b5deaae3d846c0625f99943022729a77a30456f0/data/processed/devices.csv
//! https://github.com/MiEcosystem/miot-plugin-sdk/blob/a48234baf2f3e7faba09c6c7bd18efe7197841bf/miot-sdk/device/BasicDevice.js#L532-L554
//! https://github.com/al-one/hass-xiaomi-miot/blob/131d63da98435f9af95c117d61165db2a7c3097a/custom_components/xiaomi_miot/core/miio2miot_specs.py#L2404-L2412
//! https://github.com/al-one/hass-xiaomi-miot/blob/131d63da98435f9af95c117d61165db2a7c3097a/custom_components/xiaomi_miot/core/miio2miot_specs.py#L2296-L2341
//! https://github.com/rytilahti/python-miio/blob/9a00e0888ef85f8d8d84888cabd9e46d1b0a18df/miio/integrations/yeelight/light/yeelight.py#L293-L330
//! https://github.com/rytilahti/python-miio/blob/9a00e0888ef85f8d8d84888cabd9e46d1b0a18df/miio/device.py#L231-L252
//! https://github.com/al-one/hass-xiaomi-miot/blob/131d63da98435f9af95c117d61165db2a7c3097a/custom_components/xiaomi_miot/core/miio2miot_specs.py#L2210-L2232
//! https://github.com/al-one/hass-xiaomi-miot/blob/131d63da98435f9af95c117d61165db2a7c3097a/custom_components/xiaomi_miot/core/miio2miot_specs.py#L2391-L2403
//! https://github.com/al-one/hass-xiaomi-miot/blob/131d63da98435f9af95c117d61165db2a7c3097a/custom_components/xiaomi_miot/core/miio2miot_specs.py#L2416-L2422
//! Bedside Lamp 2 miIO property, acknowledgement and enable argument:
//! https://github.com/AlexxIT/XiaomiGateway3/blob/65f7249901803b40ef0c58e717754f5220c9f273/custom_components/xiaomi_gateway3/core/core_utils.py#L204-L214
//! These clients also use one-argument variants. Never probe them on failure.
//! Lamp15: power may be on for the background alone. Read main_power
//! independently. python-miio specs.yaml gives bg_ct a 1700 K minimum,
//! the cloud client uses 2700 K. Keep the common 2700–6500 K range.
//! The same client uses smooth 300 and reports HSV can stall the strip.
//! https://github.com/merdok/homebridge-miot/blob/db5161206ed2e537369e8a75c68b5b765248ba66/lib/modules/light/devices/yeelink.light.lamp15.js#L34-L46
//! https://github.com/ZXS20240220/mi-home-toolkit/blob/9587d25e43fa0f8b2ffa52abb0125fbf554f021c/src/app/lamp15.service.ts#L62-L78
//! https://github.com/ZXS20240220/mi-home-toolkit/blob/9587d25e43fa0f8b2ffa52abb0125fbf554f021c/src/app/lamp15.service.ts#L202-L273
//! https://github.com/ZXS20240220/mi-home-toolkit/blob/9587d25e43fa0f8b2ffa52abb0125fbf554f021c/doc/RELEASE_NOTES.md
//! Community evidence only. Firmware, active color mode, physical results and
//! support for a particular command through each regional cloud are unverified.
use super::{
    devices::{assert_request, device, inventory},
    fixtures::{authenticated, Client},
    mock_transport::response,
};
use crate::miot::{Catalog, LanControl, LightChange, ReadTarget};
use crate::TransportError;
use serde_json::{json, Value};

const BULB: &str = "yeelink.light.color5";
const LAMP: &str = "yeelink.light.lamp15";
const PATH: &str = "/home/rpc/100000001";

// POST /app/home/rpc/100000001 HTTP/1.1
// Host: ru.api.io.mi.com
// User-Agent: Android-7.1.1-1.0.0-ONEPLUS A3010-136-AAAAAAAAAAAAA APP/xiaomi.smarthome APPV/62830
// x-xiaomi-protocal-flag-cli: PROTOCAL-HTTP2
// mishop-client-id: 180100041079
// Cookie: sdkVersion=accountsdk-18.8.15; deviceId=android_test; userId=42;
//     serviceToken=test-token; yetAnotherServiceToken=test-token; locale=en; channel=MI_APP_STORE
// Content-Type: application/x-www-form-urlencoded
//
// _nonce=<nonce>&data={"method":"get_prop","params":["lan_ctrl"]}&signature=<sig>
//
// HTTP/1.1 200 OK
// Content-Type: text/plain; charset=utf-8
//
const OFF: &str = r#"{"code":0,"message":"ok","id":101,"result":["0"]}"#;

// POST /app/home/rpc/100000001 HTTP/1.1
// Host: ru.api.io.mi.com
// User-Agent: Android-7.1.1-1.0.0-ONEPLUS A3010-136-AAAAAAAAAAAAA APP/xiaomi.smarthome APPV/62830
// x-xiaomi-protocal-flag-cli: PROTOCAL-HTTP2
// mishop-client-id: 180100041079
// Cookie: sdkVersion=accountsdk-18.8.15; deviceId=android_test; userId=42;
//     serviceToken=test-token; yetAnotherServiceToken=test-token; locale=en; channel=MI_APP_STORE
// Content-Type: application/x-www-form-urlencoded
//
// _nonce=<nonce>&data={"method":"set_ps","params":["cfg_lan_ctrl","1"]}&signature=<sig>
//
// HTTP/1.1 200 OK
// Content-Type: text/plain; charset=utf-8
//
const ACK: &str = r#"{"code":0,"message":"ok","id":102,"result":["ok"]}"#;

// POST /app/home/rpc/100000001 HTTP/1.1
// Host: ru.api.io.mi.com
// User-Agent: Android-7.1.1-1.0.0-ONEPLUS A3010-136-AAAAAAAAAAAAA APP/xiaomi.smarthome APPV/62830
// x-xiaomi-protocal-flag-cli: PROTOCAL-HTTP2
// mishop-client-id: 180100041079
// Cookie: sdkVersion=accountsdk-18.8.15; deviceId=android_test; userId=42;
//     serviceToken=test-token; yetAnotherServiceToken=test-token; locale=en; channel=MI_APP_STORE
// Content-Type: application/x-www-form-urlencoded
//
// _nonce=<nonce>&data={"method":"get_prop","params":["lan_ctrl"]}&signature=<sig>
//
// HTTP/1.1 200 OK
// Content-Type: text/plain; charset=utf-8
//
const ON: &str = r#"{"code":0,"message":"ok","id":103,"result":["1"]}"#;

// Alternate reply to set_ps, same request as above. Never try another method.
// HTTP/1.1 200 OK
// Content-Type: application/json
//
const AMBIGUOUS: &str = r#"{"code":0,"result":["ok"],"error":{"message":"private"}}"#;

fn target(model: &str) -> ReadTarget {
    ReadTarget {
        did: "100000001".into(),
        model: model.into(),
        spec_type: None,
    }
}

async fn setup(model: &str) -> (Client, Catalog) {
    let mi = authenticated(vec![inventory(vec![device(
        "100000001",
        "Test",
        model,
        true,
    )])]);
    mi.get_devices(None, Some("ru")).await.unwrap();
    (mi, Catalog::default())
}

async fn lan(mi: &Client, catalog: &Catalog, body: &str) -> Value {
    mi.transport.append_response(response(200, body));
    serde_json::to_value(
        mi.read_lan_control(catalog, "ru", &target(BULB), || true)
            .await
            .unwrap(),
    )
    .unwrap()
}

fn change(model: &str, field: &str, ticket: &Value, value: Value) -> LightChange {
    serde_json::from_value(json!({
        "target":{"did":"100000001","model":model},"field":field,"ticket":ticket,"value":value
    }))
    .unwrap()
}

async fn write(mi: &Client, catalog: &Catalog, request: &LightChange) -> Value {
    serde_json::to_value(mi.set_light(catalog, "ru", request, || true).await.unwrap()).unwrap()
}

#[tokio::test(start_paused = true)]
async fn lan_is_explicit_in_both_directions_and_only_a_match_rotates_authority() {
    let (mi, catalog) = setup(BULB).await;
    let read = lan(&mi, &catalog, OFF).await;
    assert_eq!(read["enabled"], false);
    let enable = change(BULB, "Lan", &read["ticket"], json!(true));
    for body in [ACK, ON, ACK, ON] {
        mi.transport.append_response(response(200, body));
    }
    let result = write(&mi, &catalog, &enable).await;
    let check = &result["check"];
    assert_eq!(check["kind"], "Matched");
    assert_eq!(check["state"]["value"], true);
    assert_ne!(check["ticket"], read["ticket"]);
    assert_eq!(write(&mi, &catalog, &enable).await["kind"], "Stale");
    let disable = change(BULB, "Lan", &check["ticket"], json!(false));
    let result = write(&mi, &catalog, &disable).await;
    assert_eq!(
        result["check"],
        json!({"kind":"Different","state":{"kind":"Value","value":true,"choice":null}})
    );
    assert_eq!(write(&mi, &catalog, &disable).await["kind"], "Stale");
    let calls = mi.transport.finish();
    assert_eq!(calls.len(), 6);
    for (i, call) in calls.iter().enumerate().skip(1) {
        let expected = match i {
            2 => json!({"method":"set_ps","params":["cfg_lan_ctrl","1"]}),
            4 => json!({"method":"set_ps","params":["cfg_lan_ctrl","0"]}),
            _ => json!({"method":"get_prop","params":["lan_ctrl"]}),
        };
        assert_request(&mi, call, PATH, expected);
        assert_eq!(call.response_limit, Some(8192));
    }
}

#[tokio::test]
async fn group_inventory_disables_lan_and_legacy_rpcs_even_for_a_known_bulb() {
    let mut group = device("100000001", "Lights", BULB, true);
    group["pid"] = json!(17);
    group["lanControl"] = json!(true);
    let mi = authenticated(vec![
        inventory(vec![
            group,
            device("group.42", "Lights", "mijia.light.group3", true),
        ]),
        response(200, INDEX),
    ]);
    let cards = mi.get_devices(None, Some("ru")).await.unwrap();
    for card in serde_json::to_value(cards).unwrap().as_array().unwrap() {
        assert!(card.get("lanControl").is_none());
        assert_eq!(card["token"], "");
    }
    let catalog = Catalog::default();
    assert!(matches!(
        mi.read_properties(&catalog, "ru", &target(BULB), false, || true)
            .await,
        Ok(crate::miot::Readings::NoSpec)
    ));
    assert!(matches!(
        mi.read_lan_control(&catalog, "ru", &target(BULB), || true)
            .await,
        Ok(LanControl::Stale)
    ));
    for field in ["Lan", "Power"] {
        let request = change(BULB, field, &json!("forged"), json!(true));
        assert_eq!(write(&mi, &catalog, &request).await["kind"], "Stale");
    }
    for did in [
        "100000001",
        "group.42",
        "group.unknown",
        "100000001?x",
        "x/../100000001",
    ] {
        assert!(mi
            .call_device(did, "set_power", None, Some("ru"))
            .await
            .is_err());
    }
    assert_eq!(mi.transport.finish().len(), 2);
}

#[tokio::test]
async fn conflicting_group_identity_blocks_raw_until_a_clean_refresh() {
    let did = "100000001";
    let bulb = device(did, "Bulb", BULB, true);
    let mut group = bulb.clone();
    group["pid"] = json!("17");
    let mi = authenticated(vec![
        inventory(vec![bulb.clone(), group.clone()]),
        inventory(vec![group, bulb.clone()]),
        inventory(vec![bulb]),
        response(200, ACK),
    ]);
    for _ in 0..2 {
        mi.get_device(did, None).await.unwrap();
        assert!(mi.call_device(did, "manual", None, None).await.is_err());
    }
    mi.get_device(did, None).await.unwrap();
    mi.call_device(did, "manual", None, None).await.unwrap();
    assert_eq!(mi.transport.finish().len(), 4);
}

#[tokio::test]
async fn unsupported_offline_unsafe_or_mismatched_inventory_cannot_issue_lan_tickets() {
    let too_long = "a".repeat(129);
    for (did, model, online) in [
        ("../bad", BULB, true),
        (&too_long, BULB, true),
        ("100000001", "other.light.color5", true),
        ("100000001", "yeelink.switch.color5", true),
        ("100000001", "yeelink.light.", true),
        ("100000001", "yeelink.light.mb1grp", true),
        ("100000001", "yeelink.light.virtual", true),
        ("100000001", "yeelink.light.ceiling4.ambi", true),
        ("100000001", BULB, false),
        ("100000001", BULB, true),
    ] {
        let mut d = device(did, "Dummy", model, online);
        d["lanControl"] = json!(true);
        let mi = authenticated(vec![inventory(vec![d])]);
        let list = mi.get_devices(None, Some("ru")).await.unwrap();
        assert_eq!(
            serde_json::to_value(list).unwrap()[0]["lanControl"] == true,
            model == BULB && did == "100000001"
        );
        let catalog = Catalog::default();
        let mut t = target(model);
        t.did = did.into();
        if model != BULB || !online || did != "100000001" {
            assert!(matches!(
                mi.read_lan_control(&catalog, "ru", &t, || true).await,
                Ok(LanControl::Unavailable | LanControl::Stale)
            ));
        }
        assert!(matches!(
            mi.read_lan_control(&catalog, "de", &t, || true).await,
            Ok(LanControl::Stale)
        ));
        t.spec_type = Some("forged".into());
        assert!(matches!(
            mi.read_lan_control(&catalog, "ru", &t, || true).await,
            Ok(LanControl::Stale)
        ));
        assert_eq!(mi.transport.finish().len(), 1);
    }
}

#[tokio::test]
async fn lan_discovery_follows_the_signed_wifi_row_and_retires_old_grants() {
    let model = "yeelink.light.future";
    let t = target(model);
    let row = |pid| {
        let mut d = device(&t.did, "Test", model, true);
        d["pid"] = json!(pid);
        d["lanControl"] = json!(true);
        inventory(vec![d])
    };
    let mi = authenticated(vec![row(8), response(200, ON), row(6)]);
    let catalog = Catalog::default();
    let list = || mi.get_devices(None, Some("ru"));
    let read = || mi.read_lan_control(&catalog, "ru", &t, || true);
    assert!(list().await.unwrap()[0].lan_control);
    let LanControl::Available {
        enabled: true,
        ticket,
    } = read().await.unwrap()
    else {
        panic!("missing on report");
    };
    let disable = change(model, "Lan", &json!(ticket), json!(false));
    assert!(!list().await.unwrap()[0].lan_control);
    assert!(matches!(read().await, Ok(LanControl::Unavailable)));
    assert_eq!(write(&mi, &catalog, &disable).await["kind"], "Stale");
    assert_eq!(mi.transport.finish().len(), 3);
}

#[tokio::test]
async fn stale_session_or_expired_lan_read_takes_precedence_over_value_errors() {
    let (mi, mut catalog) = setup(BULB).await;
    assert!(matches!(
        mi.read_lan_control(&catalog, "ru", &target(BULB), || false)
            .await,
        Ok(LanControl::Stale)
    ));
    catalog.clock = Some(1000);
    let read = lan(&mi, &catalog, OFF).await;
    let same = change(BULB, "Lan", &read["ticket"], json!(false));
    let stale = mi.set_light(&catalog, "ru", &same, || false).await.unwrap();
    assert_eq!(serde_json::to_value(stale).unwrap()["kind"], "Stale");
    let read = lan(&mi, &catalog, ON).await;
    let invalid = change(BULB, "Lan", &read["ticket"], json!("0"));
    catalog.clock = Some(1300);
    assert_eq!(write(&mi, &catalog, &invalid).await["kind"], "Stale");
    assert_eq!(mi.transport.finish().len(), 3);
}

#[tokio::test(start_paused = true)]
async fn no_falsy_off_no_ambiguous_ack_and_no_replay_after_a_lost_reply() {
    let (mi, catalog) = setup(BULB).await;
    let old = lan(&mi, &catalog, OFF).await;
    mi.transport.append_failure(TransportError::Timeout);
    assert!(matches!(
        mi.read_lan_control(&catalog, "ru", &target(BULB), || true)
            .await,
        Ok(LanControl::Unavailable)
    ));
    let enable = |view: &Value| change(BULB, "Lan", &view["ticket"], json!(true));
    assert_eq!(write(&mi, &catalog, &enable(&old)).await["kind"], "Stale");
    for body in [
        r#"{"code":0,"result":[]}"#,
        r#"{"code":0,"result":["0"],"error":{"code":-5001}}"#,
        r#"{"code":-1,"result":["1"]}"#,
        r#"{"code":0,"result":[0]}"#,
        r#"{"code":0,"result":[""]}"#,
        r#"{"code":0,"result":["1","0"]}"#,
        r#"{"code":0,"result":["private"]}"#,
        r#"{"code":0,"result":[false]}"#,
        r#"{"code":0,"result":["1"],"result":["0"]}"#,
        &format!(
            r#"{{"code":0,"result":["0"],"extra":"{}"}}"#,
            "x".repeat(8192)
        ),
    ] {
        assert_eq!(
            lan(&mi, &catalog, body).await,
            json!({"kind":"Unavailable"})
        );
    }
    for body in [
        AMBIGUOUS,
        r#"{"result":["ok"]}"#,
        r#"{"code":0,"result":["ok", "private"]}"#,
        r#"{"code":0,"code":0,"result":["ok"]}"#,
        r#"{"code":0,"message":"private","result":["ok"]}"#,
        r#"{"code":0,"result":"ok"}"#,
        "timeout",
    ] {
        let req = enable(&lan(&mi, &catalog, OFF).await);
        if body == "timeout" {
            mi.transport.append_failure(TransportError::Timeout);
        } else {
            mi.transport.append_response(response(200, body));
        }
        assert_eq!(write(&mi, &catalog, &req).await, json!({"kind":"Unknown"}));
        assert_eq!(write(&mi, &catalog, &req).await["kind"], "Stale");
    }
    let req = enable(&lan(&mi, &catalog, OFF).await);
    mi.transport
        .append_response(response(200, r#"{"code":0,"result":["error"]}"#));
    assert_eq!(write(&mi, &catalog, &req).await["kind"], "Rejected");
    let req = enable(&lan(&mi, &catalog, OFF).await);
    mi.transport.append_response(response(200, ACK));
    mi.transport.append_failure(TransportError::Timeout);
    assert_eq!(
        write(&mi, &catalog, &req).await,
        json!({
            "kind":"Acknowledged","pending":false,"check":{"kind":"Unavailable"}
        })
    );
    mi.transport.finish();
}

#[tokio::test]
async fn ttl_inventory_replacement_and_manual_rpc_retire_even_matching_tickets() {
    let (mi, mut catalog) = setup(BULB).await;
    for end in ["expiry", "rollback", "manual", "inventory"] {
        catalog.clock = Some(1000);
        let view = lan(&mi, &catalog, OFF).await;
        match end {
            "expiry" => catalog.clock = Some(1300),
            "rollback" => catalog.clock = Some(999),
            "manual" => {
                mi.transport.append_response(response(200, ACK));
                mi.call_device("100000001", "manual", None, Some("ru"))
                    .await
                    .unwrap();
            }
            _ => {
                mi.transport.append_response(inventory(vec![device(
                    "100000001",
                    "Test",
                    BULB,
                    true,
                )]));
                mi.get_devices(None, Some("ru")).await.unwrap();
            }
        }
        let req = change(BULB, "Lan", &view["ticket"], json!(true));
        assert_eq!(write(&mi, &catalog, &req).await["kind"], "Stale");
        catalog.clock = Some(1000);
        assert_eq!(write(&mi, &catalog, &req).await["kind"], "Stale");
    }
    mi.transport.finish();
}

// After a public released index with no matching model:
// POST /app/home/rpc/100000001 HTTP/1.1
// Host: ru.api.io.mi.com
// User-Agent: Android-7.1.1-1.0.0-ONEPLUS A3010-136-AAAAAAAAAAAAA APP/xiaomi.smarthome APPV/62830
// x-xiaomi-protocal-flag-cli: PROTOCAL-HTTP2
// mishop-client-id: 180100041079
// Cookie: sdkVersion=accountsdk-18.8.15; deviceId=android_test; userId=42;
//     serviceToken=test-token; yetAnotherServiceToken=test-token; locale=en; channel=MI_APP_STORE
// Content-Type: application/x-www-form-urlencoded
//
// _nonce=<nonce>&data={"method":"get_prop","params":["main_power","bright","ct","bg_power","bg_bright","bg_ct","bg_rgb"]}&signature=<sig>
//
// HTTP/1.1 200 OK
// Content-Type: application/json
//
const DUAL: &str = r#"{"code":0,"result":["on","45","4000","on","22","3500","65280"]}"#;

// POST /app/home/rpc/100000001 HTTP/1.1
// Host: ru.api.io.mi.com
// User-Agent: Android-7.1.1-1.0.0-ONEPLUS A3010-136-AAAAAAAAAAAAA APP/xiaomi.smarthome APPV/62830
// x-xiaomi-protocal-flag-cli: PROTOCAL-HTTP2
// mishop-client-id: 180100041079
// Cookie: sdkVersion=accountsdk-18.8.15; deviceId=android_test; userId=42;
//     serviceToken=test-token; yetAnotherServiceToken=test-token; locale=en; channel=MI_APP_STORE
// Content-Type: application/x-www-form-urlencoded
//
// _nonce=<nonce>&data={"method":"bg_set_rgb","params":[16711680,"smooth",300]}&signature=<sig>
//
// HTTP/1.1 200 OK
// Content-Type: application/json
//
// {"code":0,"result":["ok"]}
//
// POST /app/home/rpc/100000001 HTTP/1.1
// Host: ru.api.io.mi.com
// User-Agent: Android-7.1.1-1.0.0-ONEPLUS A3010-136-AAAAAAAAAAAAA APP/xiaomi.smarthome APPV/62830
// x-xiaomi-protocal-flag-cli: PROTOCAL-HTTP2
// mishop-client-id: 180100041079
// Cookie: sdkVersion=accountsdk-18.8.15; deviceId=android_test; userId=42;
//     serviceToken=test-token; yetAnotherServiceToken=test-token; locale=en; channel=MI_APP_STORE
// Content-Type: application/x-www-form-urlencoded
//
// _nonce=<nonce>&data={"method":"get_prop","params":["bg_rgb"]}&signature=<sig>
//
// HTTP/1.1 200 OK
// Content-Type: application/json
//
// {"code":0,"result":["16711680"]}

const INDEX: &str = r#"{"instances":[{"model":"other.light","version":1,"type":"urn:miot-spec-v2:device:light:0000A001:other:1"}]}"#;
const COLOR: &str = r#"{"code":0,"result":["on","45","4000","65280"]}"#;

async fn lights(mi: &Client, catalog: &Catalog, model: &str, body: &str) -> Value {
    mi.transport.append_response(response(200, body));
    let view = mi
        .read_properties(catalog, "ru", &target(model), false, || true)
        .await
        .unwrap();
    serde_json::to_value(view).unwrap()["lights"].clone()
}

#[tokio::test(start_paused = true)]
async fn exact_cloud_variants_and_types_with_independent_main_and_background() {
    for (model, field, method, prop, wire) in [
        (BULB, "Power", "set_power", "power", json!("off")),
        (BULB, "Brightness", "set_bright", "bright", json!(100)),
        (BULB, "Temperature", "set_ct_abx", "ct", json!(1700)),
        (BULB, "Rgb", "set_rgb", "rgb", json!(1)),
        (LAMP, "Power", "set_power", "main_power", json!("off")),
        (LAMP, "Brightness", "set_bright", "bright", json!(1)),
        (LAMP, "Temperature", "set_ct_abx", "ct", json!(2700)),
        (
            LAMP,
            "BackgroundPower",
            "bg_set_power",
            "bg_power",
            json!("off"),
        ),
        (
            LAMP,
            "BackgroundBrightness",
            "bg_set_bright",
            "bg_bright",
            json!(55),
        ),
        (
            LAMP,
            "BackgroundTemperature",
            "bg_set_ct_abx",
            "bg_ct",
            json!(6500),
        ),
        (
            LAMP,
            "BackgroundRgb",
            "bg_set_rgb",
            "bg_rgb",
            json!(16711680),
        ),
    ] {
        let (mi, catalog) = setup(model).await;
        mi.transport.append_response(response(200, INDEX));
        let (status, names, ms) = if model == LAMP {
            (
                DUAL,
                json!([
                    "main_power",
                    "bright",
                    "ct",
                    "bg_power",
                    "bg_bright",
                    "bg_ct",
                    "bg_rgb"
                ]),
                300,
            )
        } else {
            (COLOR, json!(["power", "bright", "ct", "rgb"]), 500)
        };
        let rows = lights(&mi, &catalog, model, status).await;
        let row = rows
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["field"] == field)
            .unwrap();
        let value = if wire == "off" {
            json!(false)
        } else {
            wire.clone()
        };
        let req = change(model, field, &row["control"]["ticket"], value);
        mi.transport.append_response(response(200, ACK));
        let actual = wire
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| wire.to_string());
        mi.transport.append_response(response(
            200,
            &json!({"code":0,"result":[actual]}).to_string(),
        ));
        let result = write(&mi, &catalog, &req).await;
        assert_eq!(result["check"]["kind"], "Matched");
        assert_eq!(result["check"]["state"]["value"], req.value);
        let sibling = change(model, "Power", &rows[0]["control"]["ticket"], json!(false));
        assert_eq!(write(&mi, &catalog, &sibling).await["kind"], "Stale");
        let calls = mi.transport.finish();
        assert_eq!(calls.len(), 5);
        assert_request(
            &mi,
            &calls[2],
            PATH,
            json!({"method":"get_prop","params":names}),
        );
        assert_request(
            &mi,
            &calls[3],
            PATH,
            json!({"method":method,"params":[wire,"smooth",ms]}),
        );
        assert_request(
            &mi,
            &calls[4],
            PATH,
            json!({"method":"get_prop","params":[prop]}),
        );
    }
}

#[tokio::test]
async fn empty_invalid_off_or_misaligned_fields_never_supply_authority() {
    let (mi, catalog) = setup(LAMP).await;
    mi.transport.append_response(response(200, INDEX));
    let short = lights(&mi, &catalog, LAMP, COLOR).await;
    assert!(!short.to_string().contains("ticket"));
    let raw = r#"{"code":0,"result":["off","50","4000","on","22","private",""]}"#;
    let view = lights(&mi, &catalog, LAMP, raw).await;
    assert_eq!(view[0]["state"]["value"], false);
    assert_eq!(view[3]["state"]["value"], true);
    assert!(view[4]["control"]["ticket"].is_string());
    assert!(!view.to_string().contains("private"));
    for i in [1, 2, 5, 6] {
        assert!(view[i].get("control").is_none());
    }
    for (i, value) in [
        (0, json!("off")),
        (0, json!(true)),
        (1, json!(0)),
        (1, json!(101)),
        (1, json!(1.5)),
        (2, json!(2699)),
        (5, json!(1700)),
        (5, json!(6501)),
        (6, json!(0)),
        (6, json!("255")),
        (6, json!(16777216)),
    ] {
        let rows = lights(&mi, &catalog, LAMP, DUAL).await;
        let ticket = &rows[i]["control"]["ticket"];
        let wrong = change(LAMP, "Rgb", ticket, json!(1));
        assert_eq!(write(&mi, &catalog, &wrong).await["kind"], "Stale");
        let field = rows[i]["field"].as_str().unwrap();
        let invalid = change(LAMP, field, ticket, value);
        assert_eq!(write(&mi, &catalog, &invalid).await["kind"], "Invalid");
        assert_eq!(write(&mi, &catalog, &invalid).await["kind"], "Stale");
    }
    mi.transport.finish();
}

#[tokio::test]
async fn refreshed_release_list_supersedes_legacy_read_even_when_still_unmapped() {
    let (mi, catalog) = setup(BULB).await;
    mi.transport.append_response(response(200, INDEX));
    let rows = lights(&mi, &catalog, BULB, COLOR).await;
    let old = change(BULB, "Brightness", &rows[1]["control"]["ticket"], json!(10));
    mi.transport.append_response(response(200, INDEX));
    assert!(catalog
        .inspect(&mi.transport, BULB, None, true)
        .await
        .unwrap()
        .is_none());
    assert_eq!(write(&mi, &catalog, &old).await["kind"], "Stale");
    assert_eq!(mi.transport.finish().len(), 4);
}

// Reduced public metadata from https://miot-spec.org/miot-spec-v2/instance?type=urn:miot-spec-v2:device:light:0000A001:yeelink-color5:1
// SHA256 63e454aad7d56bef0414d135df682e0441d0c62e28109bcf98b3c3e67584009d
fn color5_spec(mi: &Client, rows: Value) {
    let urn = "urn:miot-spec-v2:device:light:0000A001:yeelink-color5:1";
    let index = json!({"instances":[{"model":BULB,"type":urn,"version":1}]});
    let spec = json!({"type":urn,"services":[{
        "iid":2,"type":"urn:miot-spec-v2:service:light:00007802:yeelink-color5:1",
        "properties":[
            {"iid":1,"type":"urn:miot-spec-v2:property:on:00000006:yeelink-color5:1","access":["read","write","notify"],"format":"bool"},
            {"iid":2,"type":"urn:miot-spec-v2:property:brightness:0000000D:yeelink-color5:1","access":["read","write","notify"],
             "format":"uint8","unit":"percentage","value-range":[1,100,1]},
            {"iid":3,"type":"urn:miot-spec-v2:property:color-temperature:0000000F:yeelink-color5:1","access":["read","write","notify"],
             "format":"uint32","unit":"kelvin","value-range":[1700,6500,1]},
            {"iid":4,"type":"urn:miot-spec-v2:property:color:0000000E:yeelink-color5:1","access":["read","write","notify"],
             "format":"uint32","unit":"rgb","value-range":[1,16777215,1]}
        ]
    }]});
    for body in [index, spec, json!({"code":0,"result":rows})] {
        mi.transport
            .append_response(response(200, &body.to_string()));
    }
}

#[tokio::test]
async fn color5_supplementary_off_vetoes_adjustments_but_keeps_the_switch() {
    let (mi, catalog) = setup(BULB).await;
    color5_spec(
        &mi,
        json!([
            {"did":"100000001","siid":2,"piid":1,"code":0,"value":true},
            {"did":"100000001","siid":2,"piid":2,"code":0,"value":64},
            {"did":"100000001","siid":2,"piid":3,"code":0,"value":4000}
        ]),
    );
    mi.transport
        .append_response(response(200, r#"{"code":0,"result":["65280","off"]}"#));
    let view = mi
        .read_properties(&catalog, "ru", &target(BULB), false, || true)
        .await
        .unwrap();
    let view = serde_json::to_value(view).unwrap();
    let props = &view["services"][0]["properties"];
    assert!(props[0]["control"]["ticket"].is_string());
    assert_eq!(props[1]["state"]["value"], 64);
    assert!(props[1].get("control").is_none());
    assert!(props[2].get("control").is_none());
    assert!(view["lights"][0].get("control").is_none());
    assert_eq!(mi.transport.finish().len(), 5);
}

#[tokio::test]
async fn standard_controls_stay_with_miot_and_switching_power_retires_legacy_adjustments() {
    let (mi, catalog) = setup(BULB).await;
    color5_spec(
        &mi,
        json!([{"did":"100000001","siid":2,"piid":1,"code":0,"value":true}]),
    );
    mi.transport
        .append_response(response(200, r#"{"code":0,"result":["65280","on"]}"#));
    let view = mi
        .read_properties(&catalog, "ru", &target(BULB), false, || true)
        .await
        .unwrap();
    let view = serde_json::to_value(view).unwrap();
    // Even a missing MIoT row does not select an alternate setter.
    assert_eq!(view["lights"].as_array().unwrap().len(), 1);
    assert_eq!(view["lights"][0]["field"], "Rgb");
    let rgb = change(
        BULB,
        "Rgb",
        &view["lights"][0]["control"]["ticket"],
        json!(1),
    );
    let switch = serde_json::from_value(json!({
        "target":{"did":"100000001","model":BULB}, "siid":2,"piid":1,"value":false,
        "ticket":view["services"][0]["properties"][0]["control"]["ticket"]
    }))
    .unwrap();
    mi.transport.append_response(response(
        200,
        r#"{"code":0,"result":[{"did":"100000001","siid":2,"piid":1,"code":0}]}"#,
    ));
    mi.transport.append_response(response(
        200,
        r#"{"code":0,"result":[{"did":"100000001","siid":2,"piid":1,"code":0,"value":false}]}"#,
    ));
    let result = mi
        .set_property(&catalog, "ru", &switch, || true)
        .await
        .unwrap();
    let check = &serde_json::to_value(result).unwrap()["check"];
    assert_eq!(check["kind"], "Matched");
    assert!(check["ticket"].is_string());
    assert_eq!(write(&mi, &catalog, &rgb).await["kind"], "Stale");
    let calls = mi.transport.finish();
    assert_request(
        &mi,
        &calls[4],
        PATH,
        json!({"method":"get_prop","params":["rgb","power"]}),
    );
    assert_eq!(calls.len(), 7);
}

#[tokio::test]
async fn strip2_offers_rgb_without_inventing_a_temperature_control() {
    let model = "yeelink.light.strip2";
    let (mi, catalog) = setup(model).await;
    mi.transport.append_response(response(200, INDEX));
    let rows = lights(
        &mi,
        &catalog,
        model,
        r#"{"code":0,"result":["on","50","255"]}"#,
    )
    .await;
    assert_eq!(rows.as_array().unwrap().len(), 3);
    assert_eq!(rows[2]["field"], "Rgb");
    assert_eq!(rows[2]["state"]["value"], 255);
    let calls = mi.transport.finish();
    assert_request(
        &mi,
        &calls[2],
        PATH,
        json!({"method":"get_prop","params":["power","bright","rgb"]}),
    );
}

#[tokio::test]
async fn catalog_failure_does_not_probe_rpc_and_lan_needs_no_catalog() {
    let (mi, catalog) = setup(BULB).await;
    mi.transport.append_failure(TransportError::Timeout);
    let view = mi
        .read_properties(&catalog, "ru", &target(BULB), false, || true)
        .await
        .unwrap();
    assert_eq!(
        serde_json::to_value(view).unwrap(),
        json!({"kind":"SpecUnavailable"})
    );
    let view = lan(&mi, &catalog, ON).await;
    assert_eq!(view["enabled"], true);
    let req = change(BULB, "Lan", &view["ticket"], json!("0"));
    assert_eq!(write(&mi, &catalog, &req).await["kind"], "Invalid");
    let calls = mi.transport.finish();
    assert_eq!(calls.len(), 3);
    assert_request(
        &mi,
        &calls[2],
        PATH,
        json!({"method":"get_prop","params":["lan_ctrl"]}),
    );
}

#[tokio::test]
async fn color5_repeated_miot_adjustments_keep_sibling_grants_and_original_deadline() {
    let (mi, mut catalog) = setup(BULB).await;
    catalog.clock = Some(1000);
    color5_spec(
        &mi,
        json!([
            {"did":"100000001","siid":2,"piid":1,"code":0,"value":true},
            {"did":"100000001","siid":2,"piid":2,"code":0,"value":45},
            {"did":"100000001","siid":2,"piid":3,"code":0,"value":4000},
            {"did":"100000001","siid":2,"piid":4,"code":0,"value":65280}
        ]),
    );
    mi.transport
        .append_response(response(200, r#"{"code":0,"result":["65280","on"]}"#));
    let view = mi
        .read_properties(&catalog, "ru", &target(BULB), false, || true)
        .await
        .unwrap();
    let view = serde_json::to_value(view).unwrap();
    let rgb = change(
        BULB,
        "Rgb",
        &view["lights"][0]["control"]["ticket"],
        json!(1),
    );
    let props = &view["services"][0]["properties"];
    let mut brightness = props[1]["control"]["ticket"].clone();
    let ct = &props[2]["control"]["ticket"];
    catalog.clock = Some(1250);
    for (piid, value) in [(2, 55), (2, 65), (3, 3500)] {
        let ticket = if piid == 2 { &brightness } else { ct };
        let request = serde_json::from_value(json!({
            "target":{"did":"100000001","model":BULB}, "siid":2,"piid":piid,"value":value,"ticket":ticket
        })).unwrap();
        let mut row = json!({"did":"100000001","siid":2,"piid":piid,"code":0});
        mi.transport
            .append_response(response(200, &json!({"code":0,"result":[row]}).to_string()));
        row["value"] = value.into();
        mi.transport
            .append_response(response(200, &json!({"code":0,"result":[row]}).to_string()));
        let result = mi
            .set_property(&catalog, "ru", &request, || true)
            .await
            .unwrap();
        let check = &serde_json::to_value(result).unwrap()["check"];
        assert_eq!(check["kind"], "Matched");
        assert!(check["ticket"].is_string());
        assert_ne!(&check["ticket"], ticket);
        if piid == 2 {
            brightness = check["ticket"].clone();
        }
        assert_eq!(write(&mi, &catalog, &rgb).await["kind"], "Stale");
        let replay = mi
            .set_property(&catalog, "ru", &request, || true)
            .await
            .unwrap();
        assert_eq!(serde_json::to_value(replay).unwrap()["kind"], "Stale");
    }
    catalog.clock = Some(1300);
    let expired = serde_json::from_value(json!({
        "target":{"did":"100000001","model":BULB},"siid":2,"piid":2,"value":80,"ticket":brightness
    }))
    .unwrap();
    let result = mi
        .set_property(&catalog, "ru", &expired, || true)
        .await
        .unwrap();
    assert_eq!(serde_json::to_value(result).unwrap()["kind"], "Stale");
    assert_eq!(mi.transport.finish().len(), 11);
}

#[tokio::test(start_paused = true)]
async fn wifi_lights_require_an_exact_lan_read_before_a_change() {
    for suffix in [
        "future",
        "ceiling22",
        "color1",
        "color2",
        "mono1",
        "mono4",
        "mono5",
        "strip1",
        "strip4",
        "strip6",
        "ct2",
        "bslamp1",
        "lamp1",
        "lamp2",
        "lamp4",
        "ceiling2",
        "ceiling3",
        "ceiling5",
        "ceiling8",
        "ceiling10",
        "ceiling17",
        "ceiling24",
        "ceil26",
    ] {
        let model = format!("yeelink.light.{suffix}");
        let (mi, catalog) = setup(&model).await;
        let device = target(&model);
        let read = || mi.read_lan_control(&catalog, "ru", &device, || true);
        mi.transport
            .append_response(response(200, r#"{"code":0,"result":[""]}"#));
        assert!(matches!(read().await, Ok(LanControl::Unavailable)));
        let forged = change(&model, "Lan", &json!("fake"), json!(true));
        assert_eq!(write(&mi, &catalog, &forged).await["kind"], "Stale");
        for body in [OFF, ACK, ON] {
            mi.transport.append_response(response(200, body));
        }
        let Ok(LanControl::Available {
            enabled: false,
            ticket,
        }) = read().await
        else {
            panic!("missing explicit LAN read for {model}");
        };
        let enable = change(&model, "Lan", &json!(ticket), json!(true));
        assert_eq!(
            write(&mi, &catalog, &enable).await["check"]["kind"],
            "Matched"
        );
        let calls = mi.transport.finish();
        assert_eq!(calls.len(), 5);
        assert_request(
            &mi,
            &calls[3],
            PATH,
            json!({"method":"set_ps","params":["cfg_lan_ctrl","1"]}),
        );
    }
}

// Reduced public metadata from https://miot-spec.org/miot-spec-v2/instance?type=urn:miot-spec-v2:device:light:0000A001:yeelink-lamp15:3:0000C814
// SHA256 f34eb1bb0f631149c2e9760f2866e20adc2186587fadb04e952c50fe5dc1e627
#[tokio::test]
async fn lamp15_v3_does_not_infer_main_power_from_the_miot_switch_or_vendor_bg_on() {
    let (mi, catalog) = setup(LAMP).await;
    let urn = "urn:miot-spec-v2:device:light:0000A001:yeelink-lamp15:3:0000C814";
    let spec = json!({"type":urn,"services":[
        {"iid":2,"type":"urn:miot-spec-v2:service:light:00007802:yeelink-lamp15:1:0000C814",
         "properties":[
            {"iid":1,"type":"urn:miot-spec-v2:property:on:00000006:yeelink-lamp15:1:0000C814",
             "description":"Switch Status","access":["read","write","notify"],"format":"bool","unit":"none"},
            {"iid":2,"type":"urn:miot-spec-v2:property:brightness:0000000D:yeelink-lamp15:1:0000C814",
             "access":["read","write","notify"],"format":"uint8","unit":"percentage","value-range":[1,100,1]},
            {"iid":3,"type":"urn:miot-spec-v2:property:color-temperature:0000000F:yeelink-lamp15:1:0000C814",
             "access":["read","write","notify"],"format":"uint32","unit":"kelvin","value-range":[2700,6500,1]}
         ]},
        {"iid":3,"type":"urn:yeelink-spec:service:yeelight:00007801:yeelink-lamp15:2",
         "properties":[{"iid":6,"type":"urn:yeelink-spec:property:bg-on:00000006:yeelink-lamp15:3",
            "access":["read","notify","write"],"format":"bool"}]}
    ]});
    let rows = json!({"code":0,"result":[
        {"did":"100000001","siid":2,"piid":1,"code":0,"value":true},
        {"did":"100000001","siid":2,"piid":2,"code":0,"value":50},
        {"did":"100000001","siid":2,"piid":3,"code":0,"value":4500},
        {"did":"100000001","siid":3,"piid":6,"code":0,"value":true}
    ]});
    for body in [
        json!({"instances":[{"model":LAMP,"type":urn,"version":3}]}),
        spec,
        rows.clone(),
        json!({"code":0,"result":["off","50","4500","on","22","3500","65280"]}),
        rows,
        json!({"code":0,"result":["","50","4500","on","22","3500","65280"]}),
    ] {
        mi.transport
            .append_response(response(200, &body.to_string()));
    }
    for main in [json!(false), Value::Null] {
        let view = mi
            .read_properties(&catalog, "ru", &target(LAMP), false, || true)
            .await
            .unwrap();
        let view = serde_json::to_value(view).unwrap();
        assert_eq!(view["services"][0]["properties"][0]["state"]["value"], true);
        assert_eq!(view["services"][1]["properties"][0]["state"]["value"], true);
        assert!(!view["services"].to_string().contains("ticket"));
        let lights = &view["lights"];
        assert_eq!(lights[0]["field"], "Power");
        assert_eq!(lights[0]["state"]["value"], main);
        assert_eq!(
            lights[0]["control"]["ticket"].is_string(),
            main.is_boolean()
        );
        assert!(lights[1].get("control").is_none());
        assert_eq!(lights[3]["field"], "BackgroundPower");
        assert_eq!(lights[3]["state"]["value"], true);
        assert!(lights[6]["control"]["ticket"].is_string());
    }
    let calls = mi.transport.finish();
    assert_eq!(calls.len(), 7);
    assert_request(
        &mi,
        &calls[4],
        PATH,
        json!({"method":"get_prop","params":[
            "main_power","bright","ct","bg_power","bg_bright","bg_ct","bg_rgb"
        ]}),
    );
}

#[tokio::test]
async fn failed_legacy_transport_preserves_independent_miot_readings_only() {
    let (mi, catalog) = setup(BULB).await;
    mi.transport.append_response(response(200, INDEX));
    mi.transport.append_failure(TransportError::Timeout);
    let result = mi
        .read_properties(&catalog, "ru", &target(BULB), false, || true)
        .await;
    assert!(result.is_err());
    assert_eq!(mi.transport.finish().len(), 3);

    let (mi, catalog) = setup(BULB).await;
    color5_spec(
        &mi,
        json!([{"did":"100000001","siid":2,"piid":2,"code":0,"value":45}]),
    );
    mi.transport.append_failure(TransportError::Timeout);
    let result = mi
        .read_properties(&catalog, "ru", &target(BULB), false, || true)
        .await
        .unwrap();
    let view = serde_json::to_value(result).unwrap();
    let brightness = &view["services"][0]["properties"][1];
    assert_eq!(brightness["state"]["value"], 45);
    assert!(brightness["control"]["ticket"].is_string());
    assert!(view.get("lights").is_none());
    assert_eq!(mi.transport.finish().len(), 5);
}

#[tokio::test]
async fn an_indicator_does_not_reserve_the_named_main_light() {
    let (mi, catalog) = setup(BULB).await;
    let urn = "urn:miot-spec-v2:device:light:0000A001:yeelink-color5:1";
    for body in [
        json!({"instances":[{"model":BULB,"type":urn,"version":1}]}),
        json!({"type":urn,"services":[{"iid":5,"type":"urn:miot-spec-v2:service:indicator-light:00007803",
            "properties":[{"iid":8,"type":"urn:miot-spec-v2:property:on:00000006","format":"bool","access":["read","write"]}]}]}),
        json!({"code":0,"result":[{"did":"100000001","siid":5,"piid":8,"code":0,"value":true}]}),
        json!({"code":0,"result":["off","50","4500","65280"]}),
    ] {
        mi.transport
            .append_response(response(200, &body.to_string()));
    }
    let view = mi
        .read_properties(&catalog, "ru", &target(BULB), false, || true)
        .await
        .unwrap();
    let view = serde_json::to_value(view).unwrap();
    assert_eq!(view["services"][0]["properties"][0]["hint"], "Indicator");
    assert!(view["services"][0]["properties"][0]["control"]["ticket"].is_string());
    assert_eq!(view["lights"][0]["field"], "Power");
    assert_eq!(view["lights"][0]["state"]["value"], false);
    assert!(view["lights"][0]["control"]["ticket"].is_string());
    mi.transport.finish();
}
