//! Compare the signed regional xiaomiio POST, endpoint, item and pending code:
//! https://github.com/ha0y/xiaomi_miot_raw/blob/c1b1d1256946497e1ed1b70a24b31d7cc7ad5593/custom_components/xiaomi_miot_raw/deps/xiaomi_cloud_new.py#L189-L226
//! https://github.com/ha0y/xiaomi_miot_raw/blob/c1b1d1256946497e1ed1b70a24b31d7cc7ad5593/custom_components/xiaomi_miot_raw/deps/xiaomi_cloud_new.py#L262-L264
//! https://github.com/ha0y/xiaomi_miot_raw/blob/c1b1d1256946497e1ed1b70a24b31d7cc7ad5593/custom_components/xiaomi_miot_raw/basic_dev_class.py#L274-L302
//! https://github.com/al-one/hass-xiaomi-miot/blob/131d63da98435f9af95c117d61165db2a7c3097a/custom_components/xiaomi_miot/core/miot_spec.py#L38-L74
//! https://github.com/al-one/hass-xiaomi-miot/blob/131d63da98435f9af95c117d61165db2a7c3097a/custom_components/xiaomi_miot/core/miot_spec.py#L1240-L1257
use super::*;
use crate::miot::Change;

// After the signed snapshot in readings.rs:
// POST /app/miotspec/prop/set HTTP/1.1
// Host: ru.api.io.mi.com
// Cookie: userId=42; serviceToken=test-token; yetAnotherServiceToken=test-token
// Content-Type: application/x-www-form-urlencoded
//
// _nonce=<nonce>&data=<URL-encoded JSON below>&signature=<HMAC-SHA256>
// {"params":[{"did":"d1","piid":1,"siid":2,"value":true}]}
//
// HTTP/1.1 200 OK
// Content-Type: application/json
//
const ACK: &str = r#"{"code":0,"message":"","result":[{"did":"d1","siid":2,"piid":1,"code":0}]}"#;

// POST /app/miotspec/prop/get HTTP/1.1
// Host: ru.api.io.mi.com
// Cookie: userId=42; serviceToken=test-token; yetAnotherServiceToken=test-token
// Content-Type: application/x-www-form-urlencoded
//
// _nonce=<fresh nonce>&data=<URL-encoded JSON below>&signature=<HMAC-SHA256>
// {"datasource":1,"params":[{"did":"d1","piid":1,"siid":2}]}
//
// HTTP/1.1 200 OK
// Content-Type: application/json
//
const ON: &str =
    r#"{"code":0,"message":"","result":[{"did":"d1","siid":2,"piid":1,"code":0,"value":true}]}"#;

async fn snapshot(mi: &Client, catalog: &Catalog) -> Value {
    mi.transport.append_response(response(200, RESULT));
    read(mi, catalog).await.unwrap()
}

fn change(view: &Value, index: usize, value: Value) -> Value {
    let row = &view["services"][0]["properties"][index];
    json!({
        "target":{"did":"d1","model":MODEL}, "siid":2, "piid":row["piid"],
        "ticket":row["control"]["ticket"], "value":value
    })
}

async fn write(mi: &Client, catalog: &Catalog, request: &Value) -> Value {
    let change: Change = serde_json::from_value(request.clone()).unwrap();
    let result = mi
        .set_property(catalog, "ru", &change, || true)
        .await
        .unwrap();
    serde_json::to_value(result).unwrap()
}

#[tokio::test]
async fn signed_single_write_and_exact_readback_rotate_the_ticket() {
    let (mi, catalog) = lamp(SPEC).await;
    let view = snapshot(&mi, &catalog).await;
    let request = change(&view, 0, json!(true));
    mi.transport.append_response(response(200, ACK));
    mi.transport.append_response(response(200, ON));
    let result = write(&mi, &catalog, &request).await;
    assert_eq!(result["kind"], "Acknowledged");
    assert_eq!(result["pending"], false);
    assert_eq!(result["check"]["kind"], "Matched");
    assert_eq!(result["check"]["state"]["value"], true);
    assert!(result["check"]["ticket"].is_string());
    assert_ne!(result["check"]["ticket"], request["ticket"]);
    assert_eq!(write(&mi, &catalog, &request).await["kind"], "Stale");
    let requests = mi.transport.finish();
    assert_eq!(requests.len(), 6);
    assert_request(
        &mi,
        &requests[4],
        "/miotspec/prop/set",
        json!({"params":[{"did":"d1","siid":2,"piid":1,"value":true}]}),
    );
    assert_request(
        &mi,
        &requests[5],
        "/miotspec/prop/get",
        json!({"datasource":1,"params":[{"did":"d1","siid":2,"piid":1}]}),
    );
    assert_eq!(requests[4].response_limit, Some(256 * 1024));
}

#[tokio::test]
async fn sleep_or_clock_rollback_invalidates_the_entire_snapshot_until_a_new_read() {
    const START: u64 = 1_800_000_000;
    let (mi, mut catalog) = lamp(SPEC).await;
    // Keep metadata fresh even for the backwards-clock case.
    catalog.clock = Some(START - 60);
    catalog.lookup(&mi.transport, MODEL, None).await.unwrap();
    for now in [START + 12 * 3600, START - 1, 0] {
        catalog.clock = Some(START);
        let view = snapshot(&mi, &catalog).await;
        let count = mi.transport.count();
        let power = change(&view, 0, json!(true));
        catalog.clock = Some(now);
        assert_eq!(write(&mi, &catalog, &power).await["kind"], "Stale");
        catalog.clock = Some(START);
        assert_eq!(write(&mi, &catalog, &power).await["kind"], "Stale");
        assert_eq!(
            write(&mi, &catalog, &change(&view, 1, json!(60))).await["kind"],
            "Stale"
        );
        assert_eq!(mi.transport.count(), count);
    }
    let fresh = snapshot(&mi, &catalog).await;
    mi.transport.append_response(response(200, ACK));
    mi.transport.append_response(response(200, ON));
    assert_eq!(
        write(&mi, &catalog, &change(&fresh, 0, json!(true))).await["check"]["kind"],
        "Matched"
    );
    mi.transport.finish();
}

#[tokio::test]
async fn rotating_at_299_seconds_does_not_extend_either_ticket_to_300() {
    for sibling_first in [true, false] {
        let (mi, mut catalog) = lamp(SPEC).await;
        catalog.clock = Some(1_800_000_000);
        let view = snapshot(&mi, &catalog).await;
        catalog.clock = Some(1_800_000_299);
        mi.transport.append_response(response(200, ACK));
        mi.transport.append_response(response(200, ON));
        let result = write(&mi, &catalog, &change(&view, 0, json!(true))).await;
        let mut rotated = change(&view, 0, json!(false));
        rotated["ticket"] = result["check"]["ticket"].clone();
        assert!(rotated["ticket"].is_string());
        let sibling = change(&view, 1, json!(60));
        let (first, second) = if sibling_first {
            (sibling, rotated)
        } else {
            (rotated, sibling)
        };
        catalog.clock = Some(1_800_000_300);
        assert_eq!(write(&mi, &catalog, &first).await["kind"], "Stale");
        catalog.clock = Some(1_800_000_299);
        assert_eq!(write(&mi, &catalog, &second).await["kind"], "Stale");
        assert_eq!(mi.transport.finish().len(), 6);
    }
}

#[tokio::test]
async fn only_exact_typed_numeric_readback_can_rotate_a_ticket() {
    let (mi, catalog) = lamp(SPEC).await;
    let brightness = |body: &str| body.replace(r#""piid":1"#, r#""piid":3"#);
    for (raw, expected) in [
        ("60.0", "Matched"),
        ("61.0", "Different"),
        ("60.5", "Unavailable"),
        (r#""60""#, "Unavailable"),
        ("256", "Unavailable"),
        ("9007199254740993", "Unavailable"),
    ] {
        let mut request = change(&snapshot(&mi, &catalog).await, 1, json!(60));
        mi.transport
            .append_response(response(200, &brightness(ACK)));
        mi.transport
            .append_response(response(200, &brightness(ON).replace("true", raw)));
        let check = &write(&mi, &catalog, &request).await["check"];
        assert_eq!(check["kind"], expected, "{raw}");
        if expected == "Matched" {
            request["ticket"] = check["ticket"].clone();
            // Repeating the same value is still a no-op after rotation.
            assert_eq!(write(&mi, &catalog, &request).await["kind"], "Invalid");
        }
    }
    mi.transport.finish();
}

#[tokio::test]
async fn an_ineligible_standard_sibling_can_still_make_a_control_ambiguous() {
    for sibling in [
        "miot-spec-v2:property:on:00000006:dummy-demo:1:1",
        "miot-spec-v2:property:on:00000006:other:1",
        "miot-spec-v2:property:On:00000009",
        "vendor-spec:property:on:00000001",
        "miot-spec-v2:property:unrelated:00000006",
    ] {
        let mut spec: Value = serde_json::from_str(SPEC).unwrap();
        let props = &mut spec["services"][0]["properties"];
        let mut other = props[0].clone();
        other["iid"] = json!(4);
        other["type"] = json!(format!("urn:{sibling}"));
        other["description"] = json!("Switch");
        props[2] = other;
        let (mi, catalog) = lamp(&spec.to_string()).await;
        mi.transport.append_response(response(
            200,
            &RESULT.replace(r#""value":0"#, r#""value":true"#),
        ));
        let view = read(&mi, &catalog).await.unwrap();
        let rows = &view["services"][0]["properties"];
        for i in [0, 2] {
            assert!(rows[i]["state"]["value"].is_boolean());
            assert!(rows[i].get("control").is_none(), "{sibling}");
        }
        assert_eq!(rows[1]["control"]["domain"]["kind"], "Range");
        mi.transport.finish();
    }
}

#[tokio::test]
async fn wrong_target_ticket_access_or_domain_never_sends() {
    let (mi, catalog) = lamp(&SPEC.replace("[1,100,1]", "[5,100,5]")).await;
    for patch in [
        json!({"siid":5}),
        json!({"piid":1}),
        json!({"ticket":"forged"}),
        json!({"target":{"did":"d2","model":MODEL}}),
        json!({"target":{"did":"d1","model":"other"}}),
        json!({"target":{"did":"d1","model":MODEL,"specType":URN}}),
        json!({"value":0}),
        json!({"value":6}),
        json!({"value":75}),
        json!({"value":101}),
        json!({"value":"10"}),
        json!({"value":true}),
        json!({"value":10.5}),
        json!({"value":-1}),
        json!({"value":9007199254740993u64}),
        json!({"value":null}),
    ] {
        let mut req = change(&snapshot(&mi, &catalog).await, 1, json!(10));
        req.as_object_mut()
            .unwrap()
            .extend(patch.as_object().unwrap().clone());
        let count = mi.transport.count();
        let result = write(&mi, &catalog, &req).await;
        assert!(result["kind"] == "Stale" || result["kind"] == "Invalid");
        assert_eq!(mi.transport.count(), count);
    }
    let view = snapshot(&mi, &catalog).await;
    let req = change(&view, 1, json!(100));
    let change = serde_json::from_value(req).unwrap();
    for (region, live) in [("cn", true), ("ru", false)] {
        assert!(matches!(
            mi.set_property(&catalog, region, &change, || live).await,
            Ok(crate::miot::WriteResult::Stale)
        ));
    }
    mi.transport.finish();
}

#[tokio::test]
async fn only_unique_standard_writable_properties_with_usable_readings_get_controls() {
    for spec in [
        SPEC.replace("service:light:00007802", "service:lock:00007802"),
        SPEC.replace("service:light:00007802", "service:light:00007803"),
        // Keep Right standard so a sibling collision cannot mask either check on Left.
        SPEC.replacen(
            "urn:miot-spec-v2:service:light:00007802:dummy-demo:1",
            "urn:vendor-spec:service:light:00007802:dummy-demo:1",
            1,
        ),
        SPEC.replacen(
            "urn:miot-spec-v2:service:light:00007802:dummy-demo:1",
            "urn:miot-spec-v2:service:light:00007802:dummy-demo:1:1",
            1,
        ),
        SPEC.replace("v2:property:on", "v2:property:unlock"),
        SPEC.replace("property:on:00000006", "property:on:00000005"),
        SPEC.replace("miot-spec-v2:property:on", "vendor-spec:property:on"),
        SPEC.replace(
            "property:on:00000006:dummy-demo",
            "property:on:00000006:other",
        ),
        SPEC.replace("Left", " RIGHT "),
        SPEC.replace("Power", "Brightness"),
        SPEC.replace("Power", "Unlock"),
        SPEC.replace("\"write\",\"notify\"", "\"write\",\"write\""),
        SPEC.replace("\"write\",\"notify\"", "\"write\",\"other\""),
        switches(2),
    ] {
        let (mi, catalog) = lamp(&spec).await;
        let view = snapshot(&mi, &catalog).await;
        let row = &view["services"][0]["properties"][0];
        assert_eq!(row["state"]["value"], false);
        assert!(row.get("control").is_none());
    }
    let (mi, catalog) = lamp(&SPEC.replace("[1,100,1]", "[0,100,10]")).await;
    let view = snapshot(&mi, &catalog).await;
    let rows = &view["services"][0]["properties"];
    assert_eq!(rows[0]["control"]["domain"]["kind"], "Toggle");
    assert_eq!(rows[1]["state"]["value"], 75);
    assert!(rows[1].get("control").is_none());
    assert!(view["services"][1]["properties"][0]
        .get("control")
        .is_none());
    mi.transport.append_response(response(200, ACK));
    let unknown = read(&mi, &catalog).await.unwrap();
    assert!(unknown["services"][0]["properties"][0]
        .get("control")
        .is_none());
    assert_eq!(
        write(&mi, &catalog, &change(&view, 0, json!(true))).await["kind"],
        "Stale"
    );
}

#[tokio::test]
async fn a_new_label_same_release_or_inventory_replacement_invalidates_authority() {
    let (mi, catalog) = lamp(SPEC).await;
    let req = change(&snapshot(&mi, &catalog).await, 0, json!(true));
    mi.transport.append_response(response(200, INDEX));
    mi.transport
        .append_response(response(200, &SPEC.replace("Left", "Bedroom")));
    catalog
        .inspect(&mi.transport, MODEL, None, true)
        .await
        .unwrap();
    assert_eq!(write(&mi, &catalog, &req).await["kind"], "Stale");
    for online in [true, false] {
        let req = change(&snapshot(&mi, &catalog).await, 0, json!(true));
        mi.transport
            .append_response(inventory(vec![device("d1", "Lamp", MODEL, online)]));
        mi.get_device("d1", Some("ru")).await.unwrap();
        assert_eq!(write(&mi, &catalog, &req).await["kind"], "Stale");
    }
    mi.transport.finish();
}

#[tokio::test]
async fn ambiguous_delivery_is_never_repeated_or_mistaken_for_rejection() {
    let (mi, catalog) = lamp(SPEC).await;
    let item = json!({"did":"d1","siid":2,"piid":1,"code":0});
    for (status, body, expected) in [
        (
            200,
            json!({"code":0,"result":[["d1",2,1,0,null,null,null]]}).to_string(),
            "Unknown",
        ),
        (200, json!([0, null, null, [item]]).to_string(), "Unknown"),
        (307, ACK.to_owned(), "Unknown"),
        (500, ACK.to_owned(), "Unknown"),
        (200, "private".into(), "Unknown"),
        (200, format!("{ACK}{}", " ".repeat(256 * 1024)), "Unknown"),
        (
            200,
            json!({"code":0,"result":[item,item]}).to_string(),
            "Unknown",
        ),
        (200, ACK.replace("d1", "d2"), "Unknown"),
        (
            200,
            ACK.replace(r#""piid":1"#, r#""piid":3,"piid":1"#),
            "Unknown",
        ),
        (
            200,
            ACK.replacen(r#""code":0"#, r#""code":-1,"code":0"#, 1),
            "Unknown",
        ),
        (200, ACK.replace(r#""code":0}"#, r#""code":2}"#), "Unknown"),
        (200, ACK.replace("\"piid\":1", "\"piid\":3"), "Unknown"),
        (200, ACK.replace("\"siid\":2", "\"siid\":5"), "Unknown"),
        (200, ACK.replacen("\"code\":0", "\"code\":-1", 1), "Unknown"),
        (
            200,
            ACK.replace("\"code\":0}", "\"code\":-704030036}"),
            "Unknown",
        ),
        (
            200,
            ACK.replace("\"code\":0}", "\"code\":0,\"error\":\"private\"}"),
            "Unknown",
        ),
        (
            200,
            ACK.replace("\"code\":0}", "\"code\":-704030023}"),
            "Rejected",
        ),
        (
            200,
            ACK.replace("\"code\":0}", "\"code\":-4005}"),
            "Rejected",
        ),
    ] {
        let req = change(&snapshot(&mi, &catalog).await, 0, json!(true));
        mi.transport.append_response(response(status, &body));
        assert_eq!(write(&mi, &catalog, &req).await, json!({"kind":expected}));
        assert_eq!(write(&mi, &catalog, &req).await["kind"], "Stale");
    }
    let req = change(&snapshot(&mi, &catalog).await, 0, json!(true));
    mi.transport.append_failure(TransportError::Timeout);
    assert_eq!(write(&mi, &catalog, &req).await["kind"], "Unknown");
    mi.transport.finish();
}

#[tokio::test]
async fn pending_different_and_unverifiable_are_not_confirmation() {
    let (mi, catalog) = lamp(SPEC).await;
    for body in [
        ON.to_owned(),
        ON.replace("true", "false"),
        ON.replace("d1", "d2"),
        RESULT.into(),
        "private".into(),
    ] {
        let req = change(&snapshot(&mi, &catalog).await, 0, json!(true));
        mi.transport
            .append_response(response(200, &ACK.replace("\"code\":0}", "\"code\":1}")));
        mi.transport.append_response(response(200, &body));
        let result = write(&mi, &catalog, &req).await;
        assert_eq!(result["pending"], true);
        let check = &result["check"];
        assert!(check.get("ticket").is_none());
        assert_eq!(write(&mi, &catalog, &req).await["kind"], "Stale");
        if body == ON {
            assert_eq!(check["kind"], "Matched");
            assert_eq!(check["state"]["value"], true);
        } else if body == ON.replace("true", "false") {
            assert_eq!(check["kind"], "Different");
            assert_eq!(check["state"]["value"], false);
        } else {
            assert_eq!(*check, json!({"kind":"Unavailable"}));
        }
    }
    mi.transport.finish();
}

#[tokio::test]
async fn fan_mode_zero_and_ranges_are_distinct_from_private_or_ambiguous_choices() {
    let fan = |s: &str| {
        s.replace("device:light:0000A001", "device:fan:0000A005")
            .replace("service:light:00007802", "service:fan:00007808")
            .replace("brightness:0000000D", "fan-level:00000016")
            .replace("percentage", "none")
            .replace(
                "\"read\"],\"value-list\"",
                "\"read\",\"write\"],\"value-list\"",
            )
            .replace("Day", "Natural Wind")
            .replace("Night", "Straight Wind")
    };
    let spec = fan(SPEC);
    for (text, enabled) in [
        (spec.clone(), true),
        (spec.replace("Natural Wind", "  STRAIGHT  Wind "), true),
        (spec.replace("Natural Wind", " "), true),
        (spec.replace("Natural Wind", "Token"), true),
        (spec.replace("\"value\":0", "\"value\":2"), false),
        (spec.replace("\"value\":0", "\"value\":256"), false),
        (
            spec.replace("miot-spec-v2:property:mode", "dummy-spec:property:mode"),
            false,
        ),
    ] {
        let mi = authenticated(vec![
            inventory(vec![device("d1", "Fan", MODEL, true)]),
            response(200, &fan(INDEX)),
            response(200, &text),
        ]);
        mi.get_devices(None, Some("ru")).await.unwrap();
        let catalog = Catalog::default();
        let result = RESULT.replace(
            "\"piid\":4,\"code\":0,\"value\":0",
            "\"piid\":4,\"code\":0,\"value\":2",
        );
        mi.transport.append_response(response(200, &result));
        let view = read(&mi, &catalog).await.unwrap();
        let props = &view["services"][0]["properties"];
        assert_eq!(props[1]["control"]["domain"]["kind"], "Range");
        assert_eq!(props[2].get("control").is_some(), enabled);
        if enabled {
            assert_eq!(props[2]["control"]["domain"]["kind"], "Choice");
            assert_eq!(
                write(&mi, &catalog, &change(&view, 2, json!(1))).await["kind"],
                "Invalid"
            );
            mi.transport.append_response(response(200, &result));
            let view = read(&mi, &catalog).await.unwrap();
            mi.transport
                .append_response(response(200, &ACK.replace("\"piid\":1", "\"piid\":4")));
            mi.transport.append_response(response(
                200,
                &ON.replace("\"piid\":1", "\"piid\":4").replace("true", "0"),
            ));
            let result = write(&mi, &catalog, &change(&view, 2, json!(0))).await;
            assert_eq!(result["check"]["state"]["value"], 0);
            let label =
                &view["services"][0]["properties"][2]["control"]["domain"]["options"][0]["label"];
            if text.contains("STRAIGHT") {
                assert_eq!(label, "STRAIGHT  Wind (0)");
            } else if text.contains("Natural Wind") || text.contains("Token") {
                assert_eq!(label, &result["check"]["state"]["choice"]);
            } else {
                assert_eq!(label, "Code 0");
            }
            assert_request(
                &mi,
                &mi.transport.finish()[5],
                "/miotspec/prop/set",
                json!({"params":[{"did":"d1","siid":2,"piid":4,"value":0}]}),
            );
        }
    }
}

#[tokio::test]
async fn kelvin_steps_are_anchored_at_minimum_and_checked_without_rounding() {
    let spec = SPEC
        .replace("brightness:0000000D", "color-temperature:0000000F")
        .replace("percentage", "kelvin")
        .replace("uint8", "uint32")
        .replace("[1,100,1]", "[1725,6525,50]");
    let (mi, catalog) = lamp(&spec).await;
    for value in [1750, 1724, 6575, 6525] {
        mi.transport
            .append_response(response(200, &RESULT.replace("75", "1725")));
        let view = read(&mi, &catalog).await.unwrap();
        assert_eq!(
            view["services"][0]["properties"][1]["control"]["domain"],
            json!({"kind":"Range","min":1725,"max":6525,"step":50})
        );
        if value == 6525 {
            mi.transport
                .append_response(response(200, &ACK.replace("\"piid\":1", "\"piid\":3")));
            mi.transport.append_failure(TransportError::Timeout);
        }
        let result = write(&mi, &catalog, &change(&view, 1, json!(value))).await;
        if value == 6525 {
            assert_eq!(result["check"]["kind"], "Unavailable");
        } else {
            assert_eq!(result["kind"], "Invalid");
        }
    }
    assert_eq!(mi.transport.finish().len(), 9);
}

#[tokio::test]
async fn multiple_lights_require_their_own_ticket_and_an_online_snapshot() {
    let (mi, catalog) =
        lamp(&SPEC.replace(r#""access":["read"]"#, r#""access":["read","write"]"#)).await;
    mi.transport.append_response(response(200, RESULT));
    let Readings::Available { services, .. } = mi
        .read_properties(&catalog, "ru", &target(), false, || true)
        .await
        .unwrap()
    else {
        panic!()
    };
    let power = |index: usize| {
        services[index].properties[0]
            .control
            .as_ref()
            .unwrap()
            .ticket
            .clone()
    };
    let mut request = Change {
        target: target(),
        siid: 5,
        piid: 1,
        ticket: power(0),
        value: json!(false),
    };
    assert!(matches!(
        mi.set_property(&catalog, "ru", &request, || true).await,
        Ok(crate::miot::WriteResult::Stale)
    ));
    request.ticket = power(1);
    mi.transport
        .append_response(response(200, &ACK.replace(r#""siid":2"#, r#""siid":5"#)));
    mi.transport.append_response(response(
        200,
        &ON.replace(r#""siid":2"#, r#""siid":5"#)
            .replace("true", "false"),
    ));
    assert!(matches!(
        mi.set_property(&catalog, "ru", &request, || true).await,
        Ok(crate::miot::WriteResult::Acknowledged {
            check: crate::miot::Check::Matched { .. },
            ..
        })
    ));
    mi.transport.append_response(response(
        200,
        &RESULT.replace(r#""code":0,"value":true"#, r#""code":-704042011"#),
    ));
    let view = read(&mi, &catalog).await.unwrap();
    assert_eq!(
        view["services"][0]["properties"][0]["state"]["value"],
        false
    );
    assert!(!view.to_string().contains("ticket"));
    let requests = mi.transport.finish();
    assert_request(
        &mi,
        &requests[4],
        "/miotspec/prop/set",
        json!({"params":[{"did":"d1","siid":5,"piid":1,"value":false}]}),
    );
}

#[tokio::test]
async fn sibling_status_retry_during_an_outage_suspends_grants_but_keeps_signed_readings() {
    let (mi, mut catalog) = lamp(SPEC).await;
    let start = 1_800_000_000;
    catalog.clock = Some(start);
    let request = change(&snapshot(&mi, &catalog).await, 0, json!(true));
    let other = authenticated(vec![
        inventory(vec![device("d1", "Lamp", MODEL, true)]),
        response(503, "offline"),
        response(200, ON),
    ]);
    other.get_devices(None, Some("ru")).await.unwrap();
    let retry = other
        .read_properties(&catalog, "ru", &target(), true, || true)
        .await
        .unwrap();
    // Even before this client reads again, its old ticket must be unusable.
    assert_eq!(write(&mi, &catalog, &request).await["kind"], "Stale");
    let read_only = |view: Value| {
        assert_eq!(view["kind"], "Available");
        assert_eq!(view["verifySpec"], true);
        assert_eq!(view["services"][0]["properties"][0]["state"]["value"], true);
        assert!(!view.to_string().contains("ticket"));
    };
    read_only(serde_json::to_value(retry).unwrap());
    for elapsed in [10, 80] {
        catalog.clock = Some(start + elapsed);
        if elapsed == 80 {
            mi.transport.append_response(response(503, "offline"));
        }
        mi.transport.append_response(response(200, ON));
        read_only(read(&mi, &catalog).await.unwrap());
    }
    assert_eq!(other.transport.finish().len(), 3);
    assert_eq!(mi.transport.finish().len(), 7);

    catalog.clock = Some(start + 141);
    mi.transport.append_response(response(200, INDEX));
    let fresh = change(&snapshot(&mi, &catalog).await, 0, json!(true));
    assert_ne!(fresh["ticket"], request["ticket"]);
    assert_eq!(write(&mi, &catalog, &request).await["kind"], "Stale");
    mi.transport.append_response(response(200, ACK));
    mi.transport.append_response(response(200, ON));
    assert_eq!(write(&mi, &catalog, &fresh).await["kind"], "Acknowledged");
    assert_eq!(mi.transport.finish().len(), 4);
}
