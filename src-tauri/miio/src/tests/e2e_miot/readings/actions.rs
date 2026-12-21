//! xiaomiio form signing, action endpoint, ordered raw values and result:
//! https://github.com/ha0y/xiaomi_miot_raw/blob/c1b1d1256946497e1ed1b70a24b31d7cc7ad5593/custom_components/xiaomi_miot_raw/deps/xiaomi_cloud_new.py#L189-L228
//! https://github.com/ha0y/xiaomi_miot_raw/blob/c1b1d1256946497e1ed1b70a24b31d7cc7ad5593/custom_components/xiaomi_miot_raw/deps/xiaomi_cloud_new.py#L274-L275
//! https://github.com/ha0y/xiaomi_miot_raw/blob/c1b1d1256946497e1ed1b70a24b31d7cc7ad5593/custom_components/xiaomi_miot_raw/basic_dev_class.py#L345-L376
//! https://github.com/al-one/hass-xiaomi-miot/blob/131d63da98435f9af95c117d61165db2a7c3097a/custom_components/xiaomi_miot/core/device.py#L1379-L1412
//! https://github.com/al-one/hass-xiaomi-miot/blob/131d63da98435f9af95c117d61165db2a7c3097a/custom_components/xiaomi_miot/core/miot_spec.py#L38-L74
//! https://github.com/al-one/hass-xiaomi-miot/blob/131d63da98435f9af95c117d61165db2a7c3097a/custom_components/xiaomi_miot/core/miot_spec.py#L1253-L1257
//! https://github.com/roquerodrigo/ha-xiaomi-vacuum/blob/cde96a88caf30979df1afaa3c1714dedd7104df7/XIAOMI_VACUUM_API.md#L69-L84
//! Reply diagnostics and rejections (sample HTTP reply uses synthetic IDs and timings):
//! https://github.com/roquerodrigo/ha-xiaomi-vacuum/blob/cde96a88caf30979df1afaa3c1714dedd7104df7/XIAOMI_VACUUM_API.md#L396-L407
//! https://github.com/al-one/hass-xiaomi-miot/issues/1321
//! https://github.com/XiaoMi/ha_xiaomi_home/issues/1694
//! Released examples checked 2026-12-17 via https://miot-spec.org/miot-spec-v2/instance?type=
//! SHA-256 prefixes for those public responses (not runtime pins):
//! d30 56d66d4d29cf405f, ceil05 cc464fe3be5841c2, cd40 52cb08acbeed649a,
//! s3pro 8f466ba07e946955, lx06 97d38a6f03394323, v1 48b69848f55769b2, a15 0b0a76380089f8d8.
//! urn:miot-spec-v2:device:light:0000A001:xiaomi-d30:1:0000C802 (also ceil05, level + minutes)
//! urn:miot-spec-v2:device:light:0000A001:xiaomi-cd40:1:0000C802 (also s3pro, different delta PIIDs)
//! urn:miot-spec-v2:device:speaker:0000A015:xiaomi-lx06:2 (play, pause, next, previous)
//! urn:miot-spec-v2:device:television:0000A010:xiaomi-v1:2 (only play, pause)
//! urn:miot-spec-v2:device:vacuum:0000A006:roborock-a15:1 (identify)
//! https://github.com/merdok/homebridge-miot/blob/db5161206ed2e537369e8a75c68b5b765248ba66/lib/modules/speaker/devices/xiaomi.wifispeaker.lx06.js#L34-L60
//! https://github.com/ha0y/xiaomi_miot_raw/blob/c1b1d1256946497e1ed1b70a24b31d7cc7ad5593/custom_components/xiaomi_miot_raw/vacuum.py#L214-L220
use super::*;
use crate::miot::{ActionResult, Invocation};

// Synthetic variant of the published lamp. Reverse numeric PIID order and
// include a decoy duration in another service. Neither duration is writable.
pub(super) fn fixture() -> Value {
    let mut spec: Value = serde_json::from_str(SPEC).unwrap();
    let s = &mut spec["services"][0];
    s["description"] = json!("Light");
    s["type"] = json!("urn:miot-spec-v2:service:light:00007802:dummy-demo:1:0000C802");
    s["properties"][1]["type"] =
        json!("urn:miot-spec-v2:property:brightness:0000000D:dummy-demo:1:0000C802");
    let time = json!({"iid":2,"type":"urn:miot-spec-v2:property:gradual-duration:0000010A:dummy-demo:1",
        "format":"uint8","unit":"minutes","access":[],"value-range":[1,30,1]});
    s["properties"].as_array_mut().unwrap().extend([time.clone(),
        json!({"iid":15,"type":"urn:miot-spec-v2:property:color-temperature-delta:00000415:dummy-demo:1",
        "format":"uint16","access":[],"unit":"kelvin","value-range":[100,500,100]})]);
    s["actions"] = json!([
        {"iid":6,"type":"urn:miot-spec-v2:action:set-brightness:000028F4:dummy-demo:1","description":"Set Brightness","in":[3,2],"out":[]},
        {"iid":4,"type":"urn:miot-spec-v2:action:color-temperature-up:000028F1:dummy-demo:1","in":[15],"out":[]},
        {"iid":1,"type":"urn:miot-spec-v2:action:toggle:00002811:dummy-demo:1","in":[],"out":[]}
    ]);
    let right = &mut spec["services"][1]["properties"];
    right[0]["access"] = json!(["read", "write"]);
    right.as_array_mut().unwrap().push(time);
    spec
}

// After the signed inventory, public index and lamp spec, and the signed
// snapshot in readings.rs:
// POST /app/miotspec/action HTTP/1.1
// Host: ru.api.io.mi.com
// Cookie: userId=42; serviceToken=test-token; yetAnotherServiceToken=test-token
// Content-Type: application/x-www-form-urlencoded
//
// _nonce=<nonce>&data=<URL-encoded JSON below>&signature=<HMAC-SHA256>
// {"params":{"did":"d1","siid":2,"aiid":6,"in":[45,3]}}
//
// HTTP/1.1 200 OK
// Content-Type: application/json
//
const ACK: &str = r#"{"code":0,"message":"ok","result":{
    "did":"d1","miid":0,"siid":2,"aiid":6,"code":0,"out":[],
    "exe_time":32,"net_cost":144,"ot_cost":25,"otlocalts":1700000000123456,
    "_oa_rpc_cost":208,"withLatency":0
}}"#;

async fn view(mi: &Client, catalog: &Catalog) -> Value {
    mi.transport.append_response(response(200, RESULT));
    read(mi, catalog).await.unwrap()
}

fn request(view: &Value) -> Value {
    let action = view["services"]
        .as_array()
        .unwrap()
        .iter()
        .find_map(|s| s["actions"].get(0))
        .unwrap();
    json!({"target":{"did":"d1","model":MODEL},"siid":2,"aiid":6,"ticket":action["ticket"],
        "inputs":[{"piid":3,"value":45},{"piid":2,"value":3}]})
}

async fn run(mi: &Client, catalog: &Catalog, request: &Value) -> Value {
    let invocation = serde_json::from_value(request.clone()).unwrap();
    let result = mi
        .invoke_action(catalog, "ru", &invocation, || true)
        .await
        .unwrap();
    serde_json::to_value(result).unwrap()
}

#[tokio::test]
async fn reclassified_group_keeps_only_signed_readings_and_retires_tickets() {
    let (mi, catalog) = lamp(&fixture().to_string()).await;
    let original = view(&mi, &catalog).await;
    let action = request(&original);
    let change = serde_json::from_value(json!({
        "target":action["target"],"siid":5,"piid":1,"value":false,
        "ticket":original["services"][1]["properties"][0]["control"]["ticket"]
    }))
    .unwrap();
    let mut group = device("d1", "Lights", MODEL, true);
    group["pid"] = json!("17");
    group["extra"] = json!({"member_list":{"status":"1","member_ship":{"member-id":"1"}}});
    mi.transport.append_response(inventory(vec![group]));
    let list = mi.get_device("d1", Some("ru")).await.unwrap();
    let card = &serde_json::to_value(list).unwrap()[0];
    assert_eq!(card["token"], "");
    assert_eq!(card["extra"], json!({}));
    assert_eq!(run(&mi, &catalog, &action).await["kind"], "Stale");
    assert!(matches!(
        mi.set_property(&catalog, "ru", &change, || true).await,
        Ok(crate::miot::WriteResult::Stale)
    ));
    let snapshot = view(&mi, &catalog).await;
    assert_eq!(
        snapshot["services"][0]["properties"][0]["state"]["value"],
        false
    );
    for service in snapshot["services"].as_array().unwrap() {
        assert!(service.get("actions").is_none());
        assert!(service["properties"]
            .as_array()
            .unwrap()
            .iter()
            .all(|p| p.get("control").is_none()));
    }
    assert!(mi
        .call_device("d1", "set_power", None, Some("ru"))
        .await
        .is_err());
    let calls = mi.transport.finish();
    assert_eq!(calls.len(), 6);
    assert!(calls[5].url.ends_with("/miotspec/prop/get"));
}

#[tokio::test]
async fn signed_ordered_values_consume_all_action_and_property_grants() {
    let (mi, catalog) = lamp(&fixture().to_string()).await;
    let snapshot = view(&mi, &catalog).await;
    let actions = &snapshot["services"][0]["actions"];
    assert_eq!(actions.as_array().unwrap().len(), 2);
    assert_eq!(actions[0]["inputs"][0]["piid"], 3);
    assert_eq!(actions[0]["inputs"][1]["piid"], 2);
    assert_eq!(actions[0]["inputs"][1]["unit"], "minutes");
    let req = request(&snapshot);
    let mut sibling = req.clone();
    sibling["aiid"] = json!(4);
    sibling["inputs"] = json!([{"piid":15,"value":300}]);
    assert_eq!(run(&mi, &catalog, &sibling).await["kind"], "Stale");
    sibling["ticket"] = actions[1]["ticket"].clone();
    let control = &snapshot["services"][1]["properties"][0]["control"];
    assert!(control["ticket"].is_string());
    mi.transport.append_response(response(200, ACK));
    assert_eq!(
        run(&mi, &catalog, &req).await,
        json!({"kind":"Acknowledged"})
    );
    for command in [&req, &sibling] {
        assert_eq!(run(&mi, &catalog, command).await["kind"], "Stale");
    }
    let change = serde_json::from_value(json!({"target":req["target"],"siid":5,"piid":1,
        "value":false,"ticket":control["ticket"]}))
    .unwrap();
    assert!(matches!(
        mi.set_property(&catalog, "ru", &change, || true).await,
        Ok(crate::miot::WriteResult::Stale)
    ));
    let calls = mi.transport.finish();
    assert_eq!(calls.len(), 5);
    assert_eq!(calls[4].response_limit, Some(256 * 1024));
    assert_request(
        &mi,
        &calls[4],
        "/miotspec/action",
        json!({"params":{"did":"d1","siid":2,"aiid":6,"in":[45,3]}}),
    );
}

fn multi_batch(extra: u32) -> String {
    let mut spec = fixture();
    let services = spec["services"].as_array_mut().unwrap();
    services.swap(0, 1);
    services[0]["properties"]
        .as_array_mut()
        .unwrap()
        .extend((3..3 + extra).map(|iid| {
            json!({"iid":iid,"type":format!("urn:dummy-spec:property:level-{iid}:000000FF"),
            "format":"uint8","access":["read"]})
        }));
    spec.to_string()
}

#[tokio::test]
async fn truncation_and_item_errors_do_not_poison_a_successful_snapshot() {
    let (mi, catalog) = lamp(&multi_batch(67)).await;
    mi.transport.append_response(response(200, RESULT));
    for _ in 1..4 {
        mi.transport
            .append_response(response(200, r#"{"code":0,"result":[]}"#));
    }
    mi.transport.append_response(response(
        200,
        r#"{"code":0,"result":[
        {"did":"d1","siid":2,"piid":3,"code":-4003}
    ]}"#,
    ));
    let snapshot = read(&mi, &catalog).await.unwrap();
    assert_eq!(snapshot["truncated"], true);
    assert_eq!(
        snapshot["services"][1]["properties"][1]["state"]["kind"],
        "Unsupported"
    );
    assert!(request(&snapshot)["ticket"].is_string());
    assert!(snapshot["services"][0]["properties"][0]["control"]["ticket"].is_string());
    assert_eq!(mi.transport.finish().len(), 8);
}

#[tokio::test]
async fn failed_batch_keeps_values_but_revokes_all_grants_until_a_complete_read() {
    // Two batches on the right, then the service with the action.
    let (mi, catalog) = lamp(&multi_batch(27)).await;
    let complete = || {
        mi.transport.append_response(response(200, RESULT));
        mi.transport
            .append_response(response(200, r#"{"code":0,"result":[]}"#));
        mi.transport.append_response(response(200, RESULT));
    };
    complete();
    let before = read(&mi, &catalog).await.unwrap();
    let old = request(&before);
    let ticket = &before["services"][0]["properties"][0]["control"]["ticket"];
    assert!(old["ticket"].is_string() && ticket.is_string());
    mi.transport.append_response(response(200, RESULT));
    mi.transport.append_failure(TransportError::Timeout);
    let partial = read(&mi, &catalog).await.unwrap();
    let groups = &partial["services"];
    assert_eq!(groups[0]["properties"][0]["state"]["value"], true);
    assert_eq!(groups[0]["properties"][14]["state"]["kind"], "Unavailable");
    assert_eq!(groups[1]["properties"][1]["state"]["kind"], "Unavailable");
    assert!(groups[1].get("actions").is_none());
    assert!(groups[0]["properties"][0].get("control").is_none());
    assert_eq!(run(&mi, &catalog, &old).await["kind"], "Stale");
    let change = serde_json::from_value(json!({"target":old["target"],"siid":5,"piid":1,
        "value":false,"ticket":ticket}))
    .unwrap();
    assert!(matches!(
        mi.set_property(&catalog, "ru", &change, || true).await,
        Ok(crate::miot::WriteResult::Stale)
    ));

    complete();
    let after = read(&mi, &catalog).await.unwrap();
    assert!(after["services"][0]["properties"][0]["control"]["ticket"].is_string());
    mi.transport.append_response(response(200, ACK));
    assert_eq!(
        run(&mi, &catalog, &request(&after)).await["kind"],
        "Acknowledged"
    );
    assert_eq!(mi.transport.finish().len(), 3 + 3 + 2 + 3 + 1);
}

#[tokio::test]
async fn missing_misordered_or_out_of_domain_arguments_cannot_be_coerced() {
    let (mi, catalog) = lamp(&fixture().to_string()).await;
    for inputs in [
        json!([]),
        json!([{"piid":3,"value":1}]),
        json!([{"piid":2,"value":1},{"piid":3,"value":1}]),
        json!([{"piid":3,"value":1},{"piid":3,"value":1}]),
        json!([{"piid":3,"value":1},{"piid":2,"value":1},{"piid":9,"value":1}]),
        json!([{"piid":3,"value":1},{"piid":2,"value":31}]),
        json!([{"piid":3,"value":false},{"piid":2,"value":1}]),
        json!([{"piid":3,"value":0},{"piid":2,"value":1}]),
    ] {
        let mut req = request(&view(&mi, &catalog).await);
        req["inputs"] = inputs;
        assert_eq!(run(&mi, &catalog, &req).await["kind"], "Invalid");
        assert_eq!(run(&mi, &catalog, &req).await["kind"], "Stale");
    }
    for v in [
        json!(150),
        json!("200"),
        json!(200.1),
        json!(null),
        json!(u64::MAX),
    ] {
        let snapshot = view(&mi, &catalog).await;
        let mut req = request(&snapshot);
        req["aiid"] = json!(4);
        req["ticket"] = snapshot["services"][0]["actions"][1]["ticket"].clone();
        req["inputs"] = json!([{"piid":15,"value":v}]);
        assert_eq!(run(&mi, &catalog, &req).await["kind"], "Invalid");
    }
    let mut req = request(&view(&mi, &catalog).await);
    req["inputs"][0]["unit"] = json!("caller");
    assert!(serde_json::from_value::<Invocation>(req).is_err());
    assert!(mi
        .transport
        .finish()
        .iter()
        .all(|req| !req.url.ends_with("/action")));
}

#[tokio::test]
async fn private_ambiguous_or_incomplete_signatures_stay_inspectable() {
    let spec = fixture();
    let s = &spec["services"][0];
    let action = &s["actions"][0];
    let time = &s["properties"][3];
    let original = spec.to_string();
    for bad in [
        original.replace(
            "miot-spec-v2:action:set-brightness",
            "vendor:action:set-brightness",
        ),
        original.replace("000028F4:dummy-demo", "000028F4:other"),
        original.replace("000028F4:dummy-demo:1", "000028F4:dummy-demo:2"),
        original.replace(
            "00007802:dummy-demo:1:0000C802",
            "00007802:dummy-demo:2:0000C802",
        ),
        original.replace("0000010A:dummy-demo:1", "0000010A:dummy-demo:2"),
        original.replace("Set Brightness", "Unlock"),
        original.replace(
            "00007802:dummy-demo:1:0000C802",
            "00007802:dummy-demo:1:0000C803",
        ),
        original.replace("Right", "  LIGHT  "),
        original.replace(
            "miot-spec-v2:service:light:00007802:dummy-demo:1\"",
            "vendor:service:light:00007809:dummy-demo:1\"",
        ),
        original.replace("0000010A:dummy-demo:1", "0000010A:dummy-demo:1:1"),
        original.replacen(
            &time.to_string(),
            &json!({"iid":2,"type":"urn:vendor:property:token:00000033"}).to_string(),
            1,
        ),
        original.replace("[1,30,1]", "[1,30,2]"),
        original.replace("[1,30,1]", "[1,31,1]"),
        original.replace("\"value-range\":[1,30,1]", "\"value-list\":[{\"value\":1}]"),
        original.replace("[3,2]", "[2,3]"),
        original.replace("[3,2]", "[3,3]"),
        original.replace("[3,2]", "[3]"),
        original.replace("[3,2]", "null"),
        original.replace("\"out\":[]", "\"out\":[2]"),
        original.replace("\"out\":[]", "\"out\":null"),
        original.replace(
            &action.to_string(),
            &format!(r#"{action},{{"iid":9,"type":"urn:vendor:action:Set-Brightness:000028FF"}}"#),
        ),
        original.replace(
            &action.to_string(),
            &format!(r#"{action},{{"iid":9,"type":"urn:miot-spec-v2:action:other:000028f4"}}"#),
        ),
        original.replace(
            &time.to_string(),
            &format!(
                r#"{time},{{"iid":9,"type":"urn:vendor:property:gradual-duration:000000FF"}}"#
            ),
        ),
    ] {
        assert_ne!(bad, original);
        let (mi, catalog) = lamp(&bad).await;
        let snapshot = view(&mi, &catalog).await;
        assert_eq!(snapshot["kind"], "Available", "{bad}");
        assert!(
            !snapshot["services"][0]["actions"]
                .as_array()
                .is_some_and(|rows| rows.iter().any(|a| a["aiid"] == 6)),
            "{bad}"
        );
        let spec = catalog
            .lookup(&mi.transport, MODEL, None)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(spec.services[0].actions[0].iid, 6);
    }
}

#[tokio::test]
async fn positional_metadata_is_not_a_named_signature() {
    let mut spec = fixture();
    let action = &mut spec["services"][0]["actions"][0];
    *action = json!([6, action["type"], "Set Brightness", [3, 2], []]);
    let (mi, catalog) = lamp(&spec.to_string()).await;
    assert_eq!(
        read(&mi, &catalog).await.unwrap()["kind"],
        "SpecUnavailable"
    );
    assert_eq!(mi.transport.finish().len(), 3);
}

#[tokio::test]
async fn only_unambiguous_matching_status_is_an_acknowledgement() {
    let (mi, catalog) = lamp(&fixture().to_string()).await;
    let code = |n: i64| ACK.replace("\"code\":0,\"out\"", &format!("\"code\":{n},\"out\""));
    for (status, body, expected) in [
        (
            200,
            r#"{"code":0,"result":{"did":"d1","siid":2,"aiid":6,"code":0}}"#.into(),
            "Acknowledged",
        ),
        (
            200,
            r#"{"code":0,"result":{"did":"d1","siid":2,"aiid":6,"code":0,"exe_time":7}}"#.into(),
            "Acknowledged",
        ),
        (200, ACK.replace(r#","out":[]"#, ""), "Acknowledged"),
        (200, code(1), "Pending"),
        (
            200,
            code(-704220025).replace(r#""out":[]"#, r#""description":"private""#),
            "Rejected",
        ),
        (
            200,
            code(-706010002).replace(r#""out":[]"#, r#""description":"private""#),
            "Rejected",
        ),
        (200, code(-4006), "Rejected"),
        (200, code(-704030025), "Rejected"),
        (200, code(-704030035), "Rejected"),
        (200, code(-704030036), "Unknown"),
        (200, code(-704030015), "Unknown"),
        (200, code(-704030034), "Unknown"),
        (200, code(2), "Unknown"),
        (200, ACK.replacen("\"code\":0", "\"code\":1", 1), "Unknown"),
        (
            200,
            ACK.replacen("\"code\":0", "\"code\":1,\"code\":0", 1),
            "Unknown",
        ),
        (200, ACK.replace("\"out\":[]", "\"code\":0"), "Unknown"),
        (
            200,
            ACK.replace("\"out\":[]", "\"error\":\"secret\""),
            "Unknown",
        ),
        (
            200,
            ACK.replace("\"out\":[]", "\"message\":\"failed\""),
            "Unknown",
        ),
        (200, ACK.replace("[]", "[\"secret\"]"), "Unknown"),
        (200, ACK.replace("[]", "null"), "Unknown"),
        (200, ACK.replace("[]", r#"[],"value":null"#), "Unknown"),
        (200, ACK.replace(r#""miid":0"#, r#""miid":1"#), "Unknown"),
        (200, ACK.replace("[]", r#"[],"miid":0"#), "Unknown"),
        (200, ACK.replace("[]", r#"[],"exe_time":5"#), "Unknown"),
        (200, ACK.replace("[]", r#"[],"status":"failed""#), "Unknown"),
        (200, ACK.replace("[]", r#"[],"did":"d1""#), "Unknown"),
        (200, ACK.replace("[]", r#"[],"siid":2"#), "Unknown"),
        (200, ACK.replace("[]", "[],\"piid\":6"), "Unknown"),
        (200, ACK.replace("[]", "[],\"out\":[]"), "Unknown"),
        (200, ACK.replace("d1", "d2"), "Unknown"),
        (200, ACK.replace("\"aiid\":6", "\"aiid\":5"), "Unknown"),
        (200, ACK.replace("\"siid\":2", "\"siid\":5"), "Unknown"),
        (
            200,
            ACK.replace("\"aiid\":6", "\"aiid\":5,\"aiid\":6"),
            "Unknown",
        ),
        (200, ACK.replace("\"aiid\":6,", ""), "Unknown"),
        (
            200,
            r#"{"code":0,"result":["d1",2,6,0,null,null,[]]}"#.into(),
            "Unknown",
        ),
        (
            200,
            r#"{"code":0,"result":["d1",0,2,6,0]}"#.into(),
            "Unknown",
        ),
        (200, r#"{"code":0,"result":{"code":0}}"#.into(), "Unknown"),
        (200, format!("{ACK}{}", " ".repeat(256 * 1024)), "Unknown"),
        (200, "private".into(), "Unknown"),
        (307, ACK.into(), "Unknown"),
        (500, ACK.into(), "Unknown"),
    ] {
        let req = request(&view(&mi, &catalog).await);
        mi.transport.append_response(response(status, &body));
        assert_eq!(
            run(&mi, &catalog, &req).await,
            json!({"kind":expected}),
            "{body}"
        );
        assert_eq!(run(&mi, &catalog, &req).await["kind"], "Stale");
    }
    let req = request(&view(&mi, &catalog).await);
    mi.transport.append_failure(TransportError::Timeout);
    assert_eq!(run(&mi, &catalog, &req).await["kind"], "Unknown");
    assert_eq!(run(&mi, &catalog, &req).await["kind"], "Stale");
    mi.transport.finish();
}

#[tokio::test]
async fn playback_hints_follow_verified_signatures_not_positions_or_labels() {
    let urn = "urn:miot-spec-v2:device:speaker:0000A015:dummy-demo:1";
    let mi = authenticated(vec![
        inventory(vec![device("d1", "Speaker", MODEL, true)]),
        response(200, &json!({"instances":[{"type":urn,"model":MODEL,"version":1}]}).to_string()),
        response(200, &json!({"type":urn,"services":[{
            "iid":3,"type":"urn:miot-spec-v2:service:play-control:0000781D:dummy-demo:1","actions":[
                {"iid":7,"type":"urn:miot-spec-v2:action:previous:0000280E:dummy-demo:1","in":[],"out":[]},
                {"iid":2,"type":"urn:miot-spec-v2:action:play:0000280B:dummy-demo:1","in":[],"out":[]},
                {"iid":1,"type":"urn:miot-spec-v2:action:custom:000028FF:dummy-demo:1","description":"Next","in":[],"out":[]}
            ]
        }]}).to_string()),
    ]);
    mi.get_devices(None, Some("ru")).await.unwrap();
    let snapshot = read(&mi, &Catalog::default()).await.unwrap();
    let actions = snapshot["services"][0]["actions"].as_array().unwrap();
    assert_eq!(actions.len(), 2);
    assert_eq!(snapshot["unavailableActions"], 1);
    assert_eq!(actions[0]["playback"], "previous");
    assert_eq!(actions[1]["playback"], "play");
    assert_eq!(mi.transport.finish().len(), 3);
}

#[tokio::test]
async fn identify_without_readable_properties_needs_explicit_empty_lists() {
    let urn = "urn:miot-spec-v2:device:vacuum:0000A006:dummy-demo:1";
    for fields in [
        json!({"in":[],"out":[]}),
        json!({"out":[]}),
        json!({"in":[]}),
    ] {
        let mut action = fields.clone();
        action["iid"] = json!(1);
        action["type"] = json!("urn:miot-spec-v2:action:identify:00002801:dummy-demo:1");
        let mi = authenticated(vec![
            inventory(vec![device("d1", "Vacuum", MODEL, true)]),
            response(200, &json!({"instances":[{"type":urn,"model":MODEL,"version":1}]}).to_string()),
            response(200, &json!({"type":urn,"services":[{
                "iid":6,"type":"urn:miot-spec-v2:service:identify:0000782C:dummy-demo:1","actions":[action]
            }]}).to_string()),
        ]);
        mi.get_devices(None, Some("ru")).await.unwrap();
        let catalog = Catalog::default();
        let snapshot = read(&mi, &catalog).await.unwrap();
        if fields.get("in").is_none() || fields.get("out").is_none() {
            assert_eq!(snapshot["kind"], "Unsupported");
            continue;
        }
        let mut req = request(&snapshot);
        req["siid"] = json!(6);
        req["aiid"] = json!(1);
        req["inputs"] = json!([]);
        mi.transport.append_response(response(
            200,
            r#"{"code":0,"result":{"did":"d1","siid":6,"aiid":1,"code":0,"out":[]}}"#,
        ));
        assert_eq!(run(&mi, &catalog, &req).await["kind"], "Acknowledged");
        let calls = mi.transport.finish();
        assert_eq!(calls.len(), 4);
        assert_request(
            &mi,
            &calls[3],
            "/miotspec/action",
            json!({"params":{"did":"d1","siid":6,"aiid":1,"in":[]}}),
        );
    }
}

#[tokio::test]
async fn expiry_or_supersession_cannot_revive_a_consumed_action() {
    let spec = fixture().to_string();
    let (mi, mut catalog) = lamp(&spec).await;
    let start = 1_800_000_000;
    catalog.clock = Some(start);
    let first = request(&view(&mi, &catalog).await);
    catalog.clock = Some(start + 300);
    assert_eq!(run(&mi, &catalog, &first).await["kind"], "Stale");
    catalog.clock = Some(start);
    assert_eq!(run(&mi, &catalog, &first).await["kind"], "Stale");
    let fresh = request(&view(&mi, &catalog).await);
    mi.transport.append_response(response(200, INDEX));
    mi.transport.append_response(response(200, &spec));
    catalog
        .inspect(&mi.transport, MODEL, None, true)
        .await
        .unwrap();
    assert_eq!(run(&mi, &catalog, &fresh).await["kind"], "Stale");
    let fresh = request(&view(&mi, &catalog).await);
    let command = serde_json::from_value(fresh.clone()).unwrap();
    assert!(matches!(
        mi.invoke_action(&catalog, "us", &command, || true).await,
        Ok(ActionResult::Stale)
    ));
    assert!(matches!(
        mi.invoke_action(&catalog, "ru", &command, || false).await,
        Ok(ActionResult::Stale)
    ));
    let fresh = request(&view(&mi, &catalog).await);
    mi.transport
        .append_response(inventory(vec![device("d1", "Lamp", MODEL, true)]));
    mi.get_device("d1", Some("ru")).await.unwrap();
    assert_eq!(run(&mi, &catalog, &fresh).await["kind"], "Stale");
    assert!(mi
        .transport
        .finish()
        .iter()
        .all(|r| !r.url.ends_with("/action")));
}

#[tokio::test]
async fn rotating_a_property_ticket_retires_the_previous_transition() {
    let (mi, catalog) = lamp(&fixture().to_string()).await;
    let snapshot = view(&mi, &catalog).await;
    let transition = request(&snapshot);
    let mut ticket = snapshot["services"][0]["properties"][1]["control"]["ticket"].clone();
    for brightness in [40, 60] {
        let change = serde_json::from_value(json!({
            "target":transition["target"], "siid":2, "piid":3,
            "value":brightness, "ticket":ticket
        }))
        .unwrap();
        let item = json!({"did":"d1","siid":2,"piid":3,"code":0,"value":brightness});
        for _ in 0..2 {
            mi.transport.append_response(response(
                200,
                &json!({"code":0,"result":[item]}).to_string(),
            ));
        }
        let result = mi
            .set_property(&catalog, "ru", &change, || true)
            .await
            .unwrap();
        ticket = serde_json::to_value(result).unwrap()["check"]["ticket"].take();
        assert!(ticket.is_string());
    }
    assert_eq!(run(&mi, &catalog, &transition).await["kind"], "Stale");
    assert_eq!(mi.transport.finish().len(), 8);
}

#[tokio::test]
async fn identical_registry_refresh_keeps_only_unaffected_tickets() {
    for case in [
        "peer",
        "unrelated",
        "target",
        "revision",
        "outage",
        "recovery",
    ] {
        let spec = fixture().to_string();
        let (mi, catalog) = lamp(&spec).await;
        let action = request(&view(&mi, &catalog).await);
        let missing = "dummy.light.missing";
        if matches!(case, "outage" | "recovery") {
            mi.transport.append_response(response(503, ""));
            assert!(catalog
                .inspect(&mi.transport, missing, None, true)
                .await
                .is_err());
        }
        if case != "outage" {
            let index = if case == "revision" {
                INDEX.replace("1720000000", "1720000001")
            } else if case == "unrelated" {
                INDEX.replace("1730000000", "1730000001").replace(
                    r#""dummy.light.demo","version":2"#,
                    r#""dummy.light.other","version":2"#,
                )
            } else {
                INDEX.to_owned()
            };
            mi.transport.append_response(response(200, &index));
            let model = if case == "target" {
                mi.transport.append_response(response(200, &spec));
                MODEL
            } else {
                missing
            };
            catalog
                .inspect(&mi.transport, model, None, true)
                .await
                .unwrap();
        }
        let before = mi.transport.count();
        if matches!(case, "peer" | "unrelated") {
            mi.transport.append_response(response(200, ACK));
            assert_eq!(run(&mi, &catalog, &action).await["kind"], "Acknowledged");
        }
        assert_eq!(run(&mi, &catalog, &action).await["kind"], "Stale", "{case}");
        assert_eq!(
            mi.transport.finish().len(),
            before + usize::from(matches!(case, "peer" | "unrelated"))
        );
    }
}

#[tokio::test]
async fn identical_refresh_never_extends_an_existing_registry_deadline() {
    let (mi, mut catalog) = lamp(&fixture().to_string()).await;
    let start = 1_800_000_000;
    let expiry = start + 7 * 24 * 3600;
    catalog.clock = Some(start);
    catalog.lookup(&mi.transport, MODEL, None).await.unwrap();
    catalog.clock = Some(expiry - 1);
    let action = request(&view(&mi, &catalog).await);
    mi.transport.append_response(response(200, INDEX));
    catalog
        .inspect(&mi.transport, "dummy.light.missing", None, true)
        .await
        .unwrap();
    catalog.clock = Some(expiry);
    assert_eq!(run(&mi, &catalog, &action).await["kind"], "Stale");
    mi.transport.finish();
}

#[tokio::test]
async fn thirty_third_model_preserves_an_active_action_and_reuses_verified_specs() {
    let mut index: Value = serde_json::from_str(INDEX).unwrap();
    let mut devices = vec![device("d1", "Lamp", MODEL, true)];
    let mut peers = Vec::new();
    for i in 0..32 {
        let model = format!("dummy.light.peer{i}");
        let urn = URN.replace("dummy-demo", &format!("dummy-peer{i}"));
        let did = format!("peer{i}");
        index["instances"]
            .as_array_mut()
            .unwrap()
            .push(json!({"model":model,"version":10,"type":urn}));
        devices.push(device(&did, "Peer", &model, true));
        peers.push((
            ReadTarget {
                did,
                model,
                spec_type: None,
            },
            urn,
        ));
    }
    let mi = authenticated(vec![
        inventory(devices),
        response(200, &index.to_string()),
        response(200, &fixture().to_string()),
    ]);
    mi.get_devices(None, Some("ru")).await.unwrap();
    let catalog = Catalog::default();
    let action = request(&view(&mi, &catalog).await);
    for (i, (peer, urn)) in peers.iter().enumerate() {
        let spec = fixture()
            .to_string()
            .replace("dummy-demo", &format!("dummy-peer{i}"));
        assert!(spec.contains(urn));
        mi.transport.append_response(response(200, &spec));
        mi.transport
            .append_response(response(200, &RESULT.replace("d1", &peer.did)));
        let report = mi
            .read_properties(&catalog, "ru", peer, false, || true)
            .await
            .unwrap();
        assert!(request(&serde_json::to_value(report).unwrap())["ticket"].is_string());
    }
    let before = mi.transport.count();
    mi.transport.append_response(response(200, ACK));
    assert_eq!(run(&mi, &catalog, &action).await["kind"], "Acknowledged");
    assert_eq!(run(&mi, &catalog, &action).await["kind"], "Stale");
    let fresh = request(&view(&mi, &catalog).await);
    assert_eq!(mi.transport.count(), before + 2);
    catalog.clear().await;
    assert_eq!(run(&mi, &catalog, &fresh).await["kind"], "Stale");
    mi.transport.finish();
}

async fn generic(spec: &Value, pinned: bool) -> (Client, Catalog, ReadTarget) {
    let model = "unseen.station.north";
    let mut item = device("d1", "Example", model, true);
    if pinned {
        item["spec_type"] = spec["type"].clone();
    }
    let mi = authenticated(vec![
        inventory(vec![item]),
        response(
            200,
            &json!({"instances":[{"model":model,"type":spec["type"],"version":2}]}).to_string(),
        ),
        response(200, &spec.to_string()),
    ]);
    mi.get_devices(None, Some("ru")).await.unwrap();
    let target = ReadTarget {
        model: model.into(),
        spec_type: pinned.then(|| spec["type"].as_str().unwrap().into()),
        ..target()
    };
    (mi, Catalog::default(), target)
}

#[tokio::test]
async fn pinned_actions_accept_new_component_versions_with_the_same_signature() {
    let mut spec: Value =
        serde_json::from_str(&include_str!("generic-actions.json").replace(":1\"", ":2\""))
            .unwrap();
    spec["services"][1]["description"] = json!("Light Auxiliary");
    let (mi, catalog, t) = generic(&spec, true).await;
    let data = mi
        .read_properties(&catalog, "ru", &t, false, || true)
        .await
        .unwrap();
    let view = serde_json::to_value(data).unwrap();
    assert_eq!(view["unavailableActions"], 1);
    assert_eq!(view["services"][1]["label"], "Light Auxiliary");
    mi.transport.finish();
}

#[tokio::test]
async fn generic_actions_bind_the_service_and_ordered_inputs_of_the_pinned_release() {
    let spec: Value = serde_json::from_str(include_str!("generic-actions.json")).unwrap();
    for (siid, aiid, args, expected) in [
        (7, 6, json!([[17, 45], [1, 3]]), "Acknowledged"),
        (7, 6, json!([[1, 3], [17, 45]]), "Invalid"),
        (7, 6, json!([[17, 42], [1, 3]]), "Invalid"),
        (7, 4, json!([]), "Acknowledged"),
        (7, 4, json!([[1, 1]]), "Invalid"),
        (13, 6, json!([[1, -20]]), "Acknowledged"),
        (13, 6, json!([[1, -21]]), "Invalid"),
        (13, 6, json!([[1, "-20"]]), "Invalid"),
        (13, 9, json!([]), "Unknown"),
    ] {
        let (mi, catalog, t) = generic(&spec, true).await;
        let view = serde_json::to_value(
            mi.read_properties(&catalog, "ru", &t, false, || true)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(view["unavailableActions"], 1);
        let service = &view["services"][if siid == 7 { 1 } else { 0 }];
        let action = service["actions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|a| a["aiid"] == aiid)
            .unwrap();
        assert_eq!(action["kind"], "Generic");
        let inputs: Vec<_> = args
            .as_array()
            .unwrap()
            .iter()
            .map(|a| json!({"piid":a[0],"value":a[1]}))
            .collect();
        let req = json!({"target":{"did":t.did,"model":t.model,"specType":t.spec_type},"siid":siid,"aiid":aiid,"ticket":action["ticket"],"inputs":inputs});
        let mut wrong = req.clone();
        wrong["siid"] = json!(if siid == 7 { 13 } else { 7 });
        assert_eq!(run(&mi, &catalog, &wrong).await["kind"], "Stale");
        match expected {
            "Acknowledged" => mi.transport.append_response(response(
                200,
                &json!({"code":0,"result":{"did":"d1","siid":siid,"aiid":aiid,"code":0,"out":[]}})
                    .to_string(),
            )),
            "Unknown" => mi.transport.append_failure(TransportError::Timeout),
            _ => {}
        }
        assert_eq!(run(&mi, &catalog, &req).await["kind"], expected);
        assert_eq!(run(&mi, &catalog, &req).await["kind"], "Stale");
        let calls = mi.transport.finish();
        if expected == "Invalid" {
            assert_eq!(calls.len(), 3);
        } else {
            assert_eq!(calls.len(), 4);
            let values: Vec<_> = inputs.iter().map(|i| &i["value"]).collect();
            assert_request(
                &mi,
                &calls[3],
                "/miotspec/action",
                json!({"params":{"did":"d1","siid":siid,"aiid":aiid,"in":values}}),
            );
        }
    }
}

#[tokio::test]
async fn generic_actions_reject_unknown_effects_unpinned_and_malformed_signatures() {
    let original: Value = serde_json::from_str(include_str!("generic-actions.json")).unwrap();
    let (mi, catalog, t) = generic(&original, false).await;
    let view = serde_json::to_value(
        mi.read_properties(&catalog, "ru", &t, false, || true)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(view["kind"], "Unsupported");
    assert_eq!(mi.transport.finish().len(), 3);

    for (path, bad) in [
        (
            "/actions/0/type",
            json!("urn:vendor-spec:action:seek:0000280A:example-north:1"),
        ),
        (
            "/actions/0/type",
            json!("urn:miot-spec-v2:action:seek:0000280A:other-owner:1"),
        ),
        (
            "/actions/0/type",
            json!("urn:miot-spec-v2:action:unlock:0000280A:example-north:1"),
        ),
        ("/actions/0/in", json!([])),
        ("/actions/0/in", json!([1, 1])),
        ("/actions/0/in", json!([17])),
        ("/actions/0/out", json!([1])),
        ("/properties/0/format", json!("string")),
        ("/properties/0/unit", json!("none")),
        ("/properties/0/value-range", json!([-40000, 40000, 10])),
        ("/properties/0/value-range", json!([-30000, 30000, 11])),
        (
            "/properties/0/type",
            json!("urn:miot-spec-v2:property:password:00000042:example-north:1"),
        ),
    ] {
        let mut spec = original.clone();
        *spec["services"][0].pointer_mut(path).unwrap() = bad;
        let (mi, catalog, t) = generic(&spec, true).await;
        let view = serde_json::to_value(
            mi.read_properties(&catalog, "ru", &t, false, || true)
                .await
                .unwrap(),
        )
        .unwrap();
        let actions = view["services"][0]["actions"].as_array().unwrap();
        assert_eq!(actions.len(), 1, "{path}");
        assert_eq!(actions[0]["aiid"], 9);
        assert_eq!(mi.transport.finish().len(), 3);
    }
}

#[tokio::test]
async fn generic_cloud_actions_do_not_displace_local_readings_or_issue_local_tickets() {
    let mut spec: Value = serde_json::from_str(include_str!("generic-actions.json")).unwrap();
    spec["services"][1]["properties"][1]["access"] = json!(["read"]);
    let (mi, catalog, t) = generic(&spec, true).await;
    for only in [false, true] {
        let plan = catalog
            .local_plan(&mi.transport, &t, false, only)
            .await
            .unwrap();
        let batch =
            serde_json::from_value(json!([{"did":"d1","siid":7,"piid":17,"code":0,"value":45}]))
                .unwrap();
        let rows = plan.decode(&t, vec![batch]).unwrap();
        let (view, _) = plan.issue(&catalog, &t, rows).unwrap();
        let view = serde_json::to_value(view).unwrap();
        assert_eq!(view["unavailableActions"], 5);
        assert_eq!(view["services"][0]["properties"][0]["state"]["value"], 45);
        assert!(view["services"][0].get("actions").is_none());
    }
    assert_eq!(mi.transport.finish().len(), 3);
}
