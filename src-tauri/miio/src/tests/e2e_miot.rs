//! Synthetic public exchanges, independent of any login or device. Shapes
//! checked against miot-spec.org on 2026-12-17 (yeelink.light.color2,
//! zhimi.fan.za5 and xiaomi.fan.p90). The released-only list omits status.
//! Compare XiaoMi/ha_xiaomi_home 75b3acb, miot/miot_cloud.py (spec_type)
//! and miot/miot_spec.py (__get_instance, __parse), and al-one/hass-xiaomi-miot
//! 131d63d, core/miot_spec.py (async_get_model_type uses the all-status list).
use super::{
    devices::{device, inventory},
    fixtures::authenticated,
    mock_transport::{response, ScriptedTransport},
};
use crate::{
    miot::Catalog,
    transport::{HttpBody, HttpMethod},
    TransportError,
};
use serde_json::{json, Value};
use std::time::Duration;

const MODEL: &str = "dummy.light.demo";
const URN: &str = "urn:miot-spec-v2:device:light:0000A001:dummy-demo:10:0000C802";
const OLD: &str = "urn:miot-spec-v2:device:light:0000A001:dummy-demo:2";

// GET /miot-spec-v2/instances?status=released HTTP/1.1
// Host: miot-spec.org
//
// HTTP/1.1 200 OK
// Content-Type: application/json
//
const INDEX: &str = r#"{
  "instances": [
    {"model":"dummy.light.demo","version":10,"type":"urn:miot-spec-v2:device:light:0000A001:dummy-demo:10:0000C802","ts":1720000000},
    {"model":"dummy.light.demo","version":2,"type":"urn:miot-spec-v2:device:light:0000A001:dummy-demo:2","ts":1730000000}
  ]
}"#;

// GET /miot-spec-v2/instance?type=urn%3Amiot-spec-v2%3Adevice%3Alight%3A0000A001%3Adummy-demo%3A10%3A0000C802 HTTP/1.1
// Host: miot-spec.org
//
// HTTP/1.1 200 OK
// Content-Type: application/json
//
const SPEC: &str = r#"{
  "type":"urn:miot-spec-v2:device:light:0000A001:dummy-demo:10:0000C802",
  "description":"Two lights",
  "services":[
    {"iid":2,"type":"urn:miot-spec-v2:service:light:00007802:dummy-demo:1","description":"Left",
     "properties":[
       {"iid":1,"type":"urn:miot-spec-v2:property:on:00000006:dummy-demo:1",
        "description":"Power","format":"bool","access":["read","write","notify"]},
       {"iid":3,"type":"urn:miot-spec-v2:property:brightness:0000000D:dummy-demo:1",
        "description":"Brightness","format":"uint8","access":["read","write"],"unit":"percentage","value-range":[1,100,1]},
       {"iid":4,"type":"urn:miot-spec-v2:property:mode:00000008:dummy-demo:1",
        "description":"Mode","format":"uint8","access":["read"],"value-list":[{"value":0,"description":"Day"},{"value":2,"description":"Night"}]}
     ],
     "actions":[{"iid":1,"type":"urn:dummy-spec:action:apply:00002801:dummy-demo:1","description":"Apply","in":[4,3],"out":[1]}]},
    {"iid":5,"type":"urn:miot-spec-v2:service:light:00007802:dummy-demo:1","description":"Right",
     "properties":[{"iid":1,"type":"urn:miot-spec-v2:property:on:00000006:dummy-demo:1","format":"bool","access":["read"]}]}
  ]
}"#;

#[tokio::test]
async fn public_inspection_preserves_instance_ids_and_never_signs_or_replays_cookies() {
    let old = device("dummy-id", "Lamp", MODEL, true);
    let mut pinned = device("second", "Second", MODEL, false);
    pinned["spec_type"] = json!(OLD);
    let mi = authenticated(vec![
        inventory(vec![old, pinned]),
        response(200, INDEX).set_cookie("serviceToken=ignored; Path=/"),
        response(200, SPEC),
        response(200, &SPEC.replace(URN, OLD)),
    ]);
    let list = mi.get_devices(None, None).await.unwrap();
    assert!(serde_json::to_value(&list[0])
        .unwrap()
        .get("spec_type")
        .is_none());
    let catalog = Catalog::default();
    for (device, urn) in list.iter().zip([URN, OLD]) {
        let spec = catalog
            .lookup(&mi.transport, &device.model, device.spec_type.as_deref())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(spec.urn, urn);
        assert_eq!(spec.label, "Two lights");
        let left = &spec.services[0];
        let right = &spec.services[1];
        assert_eq!(left.urn, right.urn);
        assert_eq!((left.iid, right.iid), (2, 5));
        assert_eq!(right.properties[0].label, "on");
        assert_eq!(left.properties[0].access, ["read", "write", "notify"]);
        let brightness = &left.properties[1];
        assert_eq!((brightness.iid, brightness.format.as_str()), (3, "uint8"));
        assert_eq!(brightness.unit.as_deref(), Some("percentage"));
        assert_eq!(brightness.range, Some([1.into(), 100.into(), 1.into()]));
        let choice = &left.properties[2].values[1];
        assert_eq!(choice.value, 2);
        assert_eq!(choice.label, "Night");
        let action = &left.actions[0];
        assert_eq!(action.iid, 1);
        assert_eq!(action.inputs, Some(vec![4, 3]));
        assert_eq!(action.outputs, Some(vec![1]));
    }
    let requests = mi.transport.finish();
    assert_eq!(requests.len(), 4);
    assert_eq!(requests[0].cookie("serviceToken"), Some("test-token"));
    for (request, (path, key, value, limit)) in requests[1..].iter().zip([
        ("instances", "status", "released", 4 * 1024 * 1024),
        ("instance", "type", URN, 512 * 1024),
        ("instance", "type", OLD, 512 * 1024),
    ]) {
        assert_eq!(request.method, HttpMethod::Get);
        assert_eq!(
            request.url,
            format!("https://miot-spec.org/miot-spec-v2/{path}")
        );
        assert_eq!(request.query, [(key.into(), value.into())]);
        assert!(request.headers.is_empty());
        assert!(matches!(request.body, HttpBody::None));
        assert_eq!(request.response_limit, Some(limit));
    }
}

#[tokio::test]
async fn only_exact_released_models_and_matching_hints_are_eligible() {
    let mut index: Value = serde_json::from_str(INDEX).unwrap();
    let rows = index["instances"].as_array_mut().unwrap();
    rows[0]["status"] = json!("released");
    rows.push(rows[0].clone());
    for status in ["preview", "debug", "unknown"] {
        rows.push(json!({"model":MODEL,"status":status,"version":11,"type":"urn:miot-spec-v2:device:light:0000A001:dummy-demo:11"}));
    }
    let transport =
        ScriptedTransport::new(vec![response(200, &index.to_string()), response(200, SPEC)]);
    let catalog = Catalog::default();
    for bad in ["", "other?token=secret", &"a".repeat(129)] {
        assert!(catalog
            .lookup(&transport, bad, None)
            .await
            .unwrap()
            .is_none());
    }
    assert_eq!(transport.count(), 0);
    for bad in ["dummy.light", "dummy.light.Demo", "dummy.light.demo1"] {
        assert!(catalog
            .lookup(&transport, bad, None)
            .await
            .unwrap()
            .is_none());
    }
    for hint in [
        "https://invalid.example/token",
        "urn:miot-spec-v2:device:light:0000A001:dummy-demo:11",
    ] {
        assert!(catalog
            .lookup(&transport, MODEL, Some(hint))
            .await
            .unwrap()
            .is_none());
    }
    assert_eq!(
        catalog
            .lookup(&transport, MODEL, None)
            .await
            .unwrap()
            .unwrap()
            .urn,
        URN
    );
    assert_eq!(transport.finish().len(), 2);
}

#[tokio::test]
async fn reject_conflicting_releases_unsafe_urns_and_mismatched_versions() {
    for (row, bad) in [
        (0, "https://invalid.example"),
        (
            0,
            "urn:miot-spec-v2:device:light:0000A001:dummy-demo:10?did=1",
        ),
        (0, "urn:miot-spec-v2:device:pm2.5:0000A001:dummy-demo:10"),
        (0, "urn:miot-spec-v2:device:light:0000A001"),
        (0, "urn:miot-spec-v2:device:light:0000A001:dummy-demo:10:1"),
        (0, "urn:dummy-spec:device:light:0000A001:dummy-demo:10"),
        (0, "urn:miot-spec-v2:device:light:0000A001:dummy-demo:010"),
        (0, OLD),
        (1, "urn:miot-spec-v2:device:light:0000A001:other:10"),
    ] {
        let mut index: Value = serde_json::from_str(INDEX).unwrap();
        index["instances"][row] = json!({"model":MODEL,"version":10,"type":bad});
        let transport = ScriptedTransport::new(vec![response(200, &index.to_string())]);
        let catalog = Catalog::default();
        assert!(catalog.lookup(&transport, MODEL, None).await.is_err());
        assert_eq!(transport.count(), 1);
        transport.append_response(response(200, INDEX));
        transport.append_response(response(200, SPEC));
        assert!(catalog
            .lookup(&transport, MODEL, None)
            .await
            .unwrap()
            .is_some());
        assert_eq!(transport.finish().len(), 3);
    }
}

#[tokio::test]
async fn malformed_redirected_and_oversized_responses_are_retryable_and_redacted() {
    let catalog = Catalog::default();
    let transport = ScriptedTransport::default();
    transport.append_failure(TransportError::Timeout);
    transport.append_response(response(302, "").with("Location", "https://invalid.example/secret"));
    transport.append_response(response(200, r#"{"instances":[]}"#));
    // Trailing spaces leave valid JSON. Only the byte limit can reject it.
    fn padded(body: &str, size: usize) -> crate::HttpResponse {
        let mut reply = response(200, body);
        reply.body.resize(size, b' ');
        reply
    }
    transport.append_response(padded(INDEX, 4 * 1024 * 1024 + 1));
    transport.append_response(padded(INDEX, 4 * 1024 * 1024));
    transport.append_response(response(503, "secret"));
    transport.append_response(padded(SPEC, 512 * 1024 + 1));
    transport.append_response(response(200, &SPEC.replace(URN, OLD)));
    transport.append_response(padded(SPEC, 512 * 1024));
    for _ in 0..7 {
        let err = catalog.lookup(&transport, MODEL, None).await.unwrap_err();
        assert_eq!(format!("{err:?}"), "Unavailable");
    }
    assert!(catalog
        .lookup(&transport, MODEL, None)
        .await
        .unwrap()
        .is_some());
    assert_eq!(transport.finish().len(), 9);
}

#[tokio::test]
async fn missing_or_unfamiliar_metadata_does_not_grant_write_access() {
    for patch in [
        json!({"format":"unknown"}),
        json!({"access":["write","read-write"]}),
        json!({"access":["write","write"]}),
        json!({"value-range":[-1,100,1]}),
        json!({"value-range":[1,100,0.5]}),
        json!({"format":"int64", "value-range":[0, u64::MAX, 1]}),
    ] {
        let mut spec: Value = serde_json::from_str(SPEC).unwrap();
        let properties = &mut spec["services"][0]["properties"];
        properties[0].as_object_mut().unwrap().remove("access");
        properties[2]["access"] = json!(["read", "write"]);
        properties[2]["value-list"][0]["value"] = json!(2.0);
        properties[1]
            .as_object_mut()
            .unwrap()
            .extend(patch.as_object().unwrap().clone());
        let transport =
            ScriptedTransport::new(vec![response(200, INDEX), response(200, &spec.to_string())]);
        let parsed = Catalog::default()
            .lookup(&transport, MODEL, None)
            .await
            .unwrap()
            .unwrap();
        assert!(parsed.services[0]
            .properties
            .iter()
            .all(|p| !p.access.iter().any(|s| s == "write")));
    }
}

#[tokio::test]
async fn malformed_specs_do_not_enter_cache() {
    let catalog = Catalog::default();
    let transport = ScriptedTransport::new(vec![response(200, INDEX)]);
    for (path, value) in [
        ("/services", json!([])),
        ("/services/0/iid", json!(5)),
        (
            "/services/0/properties/0/type",
            json!("urn:miot-spec-v2:property:broken"),
        ),
        ("/services/0/properties/0/iid", json!(3)),
        ("/services/0/actions/0/iid", json!(0)),
        ("/services/0/properties/1/value-range", json!([1, 10])),
        ("/services/0/properties/1/value-range", json!([1, 10, 0])),
        ("/services/0/properties/1/value-range", json!([10, 1, 1])),
        (
            "/services/0/properties/1/value-range",
            json!([9_007_199_254_740_993_i64, 9_007_199_254_740_992_i64, 1]),
        ),
        (
            "/services/0/properties/2/value-list/0/value",
            json!({"write":true}),
        ),
        ("/services/0/actions/0/in", json!(["1"])),
    ] {
        let mut spec: Value = serde_json::from_str(SPEC).unwrap();
        *spec.pointer_mut(path).unwrap() = value;
        transport.append_response(response(200, &spec.to_string()));
        assert!(
            catalog.lookup(&transport, MODEL, None).await.is_err(),
            "{path}"
        );
    }
    transport.append_response(response(200, SPEC));
    assert!(catalog
        .lookup(&transport, MODEL, None)
        .await
        .unwrap()
        .is_some());
}

#[tokio::test(start_paused = true)]
async fn index_and_instance_expire_after_a_day() {
    let catalog = Catalog::default();
    let transport = ScriptedTransport::new(vec![
        response(200, INDEX),
        response(200, SPEC),
        response(200, INDEX),
        response(200, SPEC),
    ]);
    for (hours, requests) in [(0, 2), (23, 2), (1, 4)] {
        tokio::time::advance(Duration::from_secs(hours * 3600)).await;
        catalog
            .lookup(&transport, MODEL, None)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(transport.count(), requests);
    }
}

// Synthetic variants of the public PM2.5 (Zhimi), massage-strength
// (rotai.massage.rt5870) and color-temperature (Yeelight mb2grp) URNs.
async fn inspect_component(urn: &str, label: &str) {
    let mut spec: Value = serde_json::from_str(SPEC).unwrap();
    let property = &mut spec["services"][0]["properties"][1];
    property["type"] = json!(urn);
    property.as_object_mut().unwrap().remove("description");
    let transport =
        ScriptedTransport::new(vec![response(200, INDEX), response(200, &spec.to_string())]);
    let parsed = Catalog::default()
        .lookup(&transport, MODEL, None)
        .await
        .unwrap()
        .unwrap();
    let service = &parsed.services[0];
    let property = &service.properties[1];
    assert_eq!((service.iid, property.iid), (2, 3));
    assert_eq!(property.urn, urn);
    assert_eq!(property.label, label);
    assert_eq!(property.access, ["read", "write"]);
    assert_eq!(property.unit.as_deref(), Some("percentage"));
    assert_eq!(service.actions[0].inputs, Some(vec![4, 3]));
    assert_eq!(transport.finish()[1].query, [("type".into(), URN.into())]);
}

#[tokio::test]
async fn dotted_standard_and_vendor_component_names() {
    inspect_component(
        "urn:miot-spec-v2:property:pm2.5-density:00000034:dummy-demo:1",
        "pm2.5 density",
    )
    .await;
    inspect_component(
        "urn:dummy-spec:property:pm2.5:00000034:dummy-demo:3",
        "pm2.5",
    )
    .await;
}

#[tokio::test]
async fn short_component_without_a_product_and_version() {
    inspect_component(
        "urn:miot-spec-v2:property:massage-strength:00000051",
        "massage strength",
    )
    .await;
}

#[tokio::test]
async fn component_suffix_can_be_an_identifier() {
    inspect_component(
        "urn:miot-spec-v2:property:color-temperature:0000000F:dummy-demo:1:1",
        "color temperature",
    )
    .await;
}

#[tokio::test]
async fn inventory_omits_non_string_and_empty_hints_before_get_spec() {
    let mut rows = vec![device("missing", "Lamp", MODEL, true)];
    for hint in [
        json!(0),
        json!(123),
        json!(false),
        json!({}),
        json!([]),
        json!(""),
        Value::Null,
    ] {
        let mut row = device(&rows.len().to_string(), "Lamp", MODEL, true);
        row["spec_type"] = hint;
        rows.push(row);
    }
    let mi = authenticated(vec![
        inventory(rows),
        response(200, INDEX),
        response(200, SPEC),
    ]);
    let devices = mi.get_devices(None, None).await.unwrap();
    let catalog = Catalog::default();
    for device in devices {
        let output = serde_json::to_value(device).unwrap();
        assert!(output.get("spec_type").is_none());
        let hint: Option<String> = serde_json::from_value(output["spec_type"].clone()).unwrap();
        let model = output["model"].as_str().unwrap();
        let spec = catalog
            .lookup(&mi.transport, model, hint.as_deref())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(spec.urn, URN);
    }
    assert_eq!(mi.transport.finish().len(), 3);
}

#[tokio::test]
async fn malformed_rows_are_isolated_to_the_affected_model() {
    let mut index: Value = serde_json::from_str(INDEX).unwrap();
    index["instances"].as_array_mut().unwrap().extend([
        json!({"model":"dummy.light.other", "type":OLD, "version":2}),
        json!({"model":"dummy.light.other", "type":URN, "version":"broken"}),
        json!({"version":0}),
        Value::Null,
    ]);
    let transport =
        ScriptedTransport::new(vec![response(200, &index.to_string()), response(200, SPEC)]);
    let catalog = Catalog::default();
    assert_eq!(
        catalog
            .lookup(&transport, MODEL, None)
            .await
            .unwrap()
            .unwrap()
            .urn,
        URN
    );
    assert!(catalog
        .lookup(&transport, "dummy.light.other", None)
        .await
        .is_err());
    assert_eq!(transport.finish().len(), 2);
}

#[tokio::test]
async fn published_int64_flags_and_values_survive_json_ipc() {
    let mut spec: Value = serde_json::from_str(SPEC).unwrap();
    let properties = &mut spec["services"][0]["properties"];
    properties[1]["format"] = json!("int64");
    properties[1]["value-range"] = json!([i64::MIN, i64::MAX, 1]);
    properties[2]["format"] = json!("int64");
    properties[2]["access"] = json!(["read", "write"]);
    properties[2]["value-list"][0]["value"] = json!(9_007_199_254_740_992_i64);
    properties[2]["value-list"][1]["value"] = json!(9_007_199_254_740_993_i64);
    let transport =
        ScriptedTransport::new(vec![response(200, INDEX), response(200, &spec.to_string())]);
    let parsed = Catalog::default()
        .lookup(&transport, MODEL, None)
        .await
        .unwrap()
        .unwrap();
    let output = serde_json::to_value(parsed).unwrap();
    let properties = &output["services"][0]["properties"];
    assert_eq!(properties[1]["access"], json!(["read", "write"]));
    assert_eq!(
        properties[1]["range"],
        json!(["-9223372036854775808", "9223372036854775807", 1])
    );
    assert_eq!(properties[2]["access"], json!(["read", "write"]));
    assert_eq!(properties[2]["values"][0]["value"], "9007199254740992");
    assert_eq!(properties[2]["values"][1]["value"], "9007199254740993");
}

#[tokio::test]
async fn component_labels_still_require_valid_segments_and_the_right_kind() {
    let catalog = Catalog::default();
    let transport = ScriptedTransport::new(vec![response(200, INDEX)]);
    for bad in [
        "urn:miot-spec-v2:property:pm2..5:00000034",
        "urn:miot-spec-v2:property:.pm:00000034",
        "urn:miot-spec-v2:property:https://dummy.invalid:00000034",
        "urn:miot-spec-v2:property:pm2.5:34",
        "urn:miot-spec-v2:property:pm2.5:00000034:demo",
        "urn:miot-spec-v2:property:pm2.5:00000034:demo:0",
        "urn:miot-spec-v2:property:pm2.5:00000034:demo:1:",
        "urn:miot-spec-v2:property:pm2.5:00000034:demo:1:1:2",
        "urn:miot-spec-v2:property:pm2.5:00000034:demo:1:../secret",
        &format!(
            "urn:miot-spec-v2:property:pm2.5:00000034:demo:1:{}",
            "x".repeat(65)
        ),
        "urn:miot-spec-v2:service:pm2.5:00000034",
    ] {
        let mut spec: Value = serde_json::from_str(SPEC).unwrap();
        spec["services"][0]["properties"][0]["type"] = json!(bad);
        transport.append_response(response(200, &spec.to_string()));
        assert!(
            catalog.lookup(&transport, MODEL, None).await.is_err(),
            "{bad}"
        );
    }
}
