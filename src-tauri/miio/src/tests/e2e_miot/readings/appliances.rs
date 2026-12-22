// Synthetic releases and reports. Deliberately use unrelated models and IIDs.
// Compare released metadata for outlet 0000A002, switch 0000A003, humidifier
// 0000A00E and air-purifier 0000A007. No live account or device.
use super::*;
use crate::miot::{Change, WriteResult};

async fn fixture(spec: &Value) -> (Client, Catalog, ReadTarget) {
    appliance(spec, true).await
}

async fn appliance(spec: &Value, pinned: bool) -> (Client, Catalog, ReadTarget) {
    let model = "example.appliance.north";
    let urn = spec["type"].as_str().unwrap();
    let version: u32 = urn.split(':').nth(6).unwrap().parse().unwrap();
    let index = json!({"instances":[{"model":model,"type":urn,"version":version}]});
    let mut item = device("d1", "Example", model, true);
    if pinned {
        item["spec_type"] = json!(urn);
    }
    let mi = authenticated(vec![
        inventory(vec![item]),
        response(200, &index.to_string()),
        response(200, &spec.to_string()),
    ]);
    mi.get_devices(None, Some("ru")).await.unwrap();
    (
        mi,
        Catalog::default(),
        ReadTarget {
            model: model.into(),
            spec_type: pinned.then(|| urn.into()),
            ..target()
        },
    )
}

fn row(siid: u32, piid: u32, value: Value) -> Value {
    json!({"did":"d1","siid":siid,"piid":piid,"code":0,"value":value})
}

async fn report(mi: &Client, catalog: &Catalog, t: &ReadTarget, rows: &[Value]) -> Value {
    mi.transport
        .append_response(response(200, &json!({"code":0,"result":rows}).to_string()));
    let result = mi
        .read_properties(catalog, "ru", t, false, || true)
        .await
        .unwrap();
    serde_json::to_value(result).unwrap()["services"].take()
}

fn channel(iid: u32, label: &str, role: &str) -> Value {
    json!({"iid":iid,"type":format!("urn:miot-spec-v2:service:{role}:example-north:1"),"description":label,
        "properties":[{"iid":9,"type":"urn:miot-spec-v2:property:on:00000006:example-north:1",
            "description":"开关","format":"bool","access":["read","write","notify"]}]})
}

fn request(t: &ReadTarget, siid: u32, p: &Value, value: Value) -> Change {
    Change {
        target: ReadTarget {
            model: t.model.clone(),
            spec_type: t.spec_type.clone(),
            ..target()
        },
        siid,
        piid: p["piid"].as_u64().unwrap() as u32,
        value,
        ticket: p["control"]["ticket"].as_str().unwrap().into(),
    }
}

#[tokio::test]
async fn pinned_relays_and_indicator_keep_their_own_ids_and_retire_together() {
    let mut spec =
        json!({"type":"urn:miot-spec-v2:device:switch:0000A003:example-north:4","services":[
            channel(12,"左","switch:0000780C"),channel(5,"右","switch:0000780C"),
            channel(17,"指示灯","indicator-light:00007803")
        ]})
        .to_string();
    for version in [1, 4] {
        spec = spec.replace(
            &format!("example-north:{version}\""),
            &format!("example-north:{version}:0000C809\""),
        );
    }
    let (mi, catalog, t) = fixture(&serde_json::from_str(&spec).unwrap()).await;
    let rows = [
        row(5, 9, json!(true)),
        row(17, 9, json!(true)),
        row(12, 9, json!(false)),
    ];
    let services = report(&mi, &catalog, &t, &rows).await;
    for (i, hint) in ["Relay", "Relay", "Indicator"].into_iter().enumerate() {
        assert_eq!(services[i]["properties"][0]["hint"], hint);
        assert_eq!(
            services[i]["properties"][0]["control"]["domain"]["kind"],
            "Toggle"
        );
    }
    let wrong = request(&t, 12, &services[1]["properties"][0], json!(false));
    let write = |change| mi.set_property(&catalog, "ru", change, || true);
    assert!(matches!(write(&wrong).await, Ok(WriteResult::Stale)));
    let right = request(&t, 5, &services[1]["properties"][0], json!(false));
    for result in [
        json!({"did":"d1","siid":5,"piid":9,"code":0}),
        row(5, 9, json!(false)),
    ] {
        mi.transport.append_response(response(
            200,
            &json!({"code":0,"result":[result]}).to_string(),
        ));
    }
    let result = serde_json::to_value(write(&right).await.unwrap()).unwrap();
    assert_eq!(result["check"]["kind"], "Matched");
    assert!(result["check"].get("ticket").is_none());
    let left = request(&t, 12, &services[0]["properties"][0], json!(true));
    assert!(matches!(write(&left).await, Ok(WriteResult::Stale)));
    assert!(matches!(write(&right).await, Ok(WriteResult::Stale)));
    let requests = mi.transport.finish();
    assert_eq!(requests.len(), 6);
    assert_request(
        &mi,
        &requests[4],
        "/miotspec/prop/set",
        json!({"params":[{"did":"d1","siid":5,"piid":9,"value":false}]}),
    );
}

#[tokio::test]
async fn one_published_fan_mode_is_evidence_for_theme_but_not_a_selector() {
    let mut doc = single_mode();
    doc["type"] = json!("urn:miot-spec-v2:device:fan:0000A005:example-north:3");
    doc["services"][1]["type"] = json!("urn:miot-spec-v2:service:fan:00007808");
    let mut rows = station();
    for valid in [true, false] {
        rows[4] = row(71, 43, json!(if valid { 7 } else { 2 }));
        let (mi, catalog, t) = fixture(&doc).await;
        let s = report(&mi, &catalog, &t, &rows).await;
        let props = &s[1]["properties"];
        assert!(props[0].get("control").is_none());
        assert_eq!(props[1].get("control").is_some(), valid, "{s}");
        mi.transport.finish();
    }
}

#[tokio::test]
async fn named_power_and_usb_channels_remain_distinct() {
    let spec = json!({"type":"urn:miot-spec-v2:device:outlet:0000A002:example-north:2",
        "services":[channel(8,"Power Switch Status","switch:0000780C"),channel(6,"USB Switch Status","switch:0000780C")]});
    let (mi, catalog, t) = fixture(&spec).await;
    let channels = report(
        &mi,
        &catalog,
        &t,
        &[row(8, 9, json!(true)), row(6, 9, json!(false))],
    )
    .await;
    for s in channels.as_array().unwrap() {
        assert!(s["properties"][0]["control"]["ticket"].is_string());
    }
    mi.transport.finish();
}

#[tokio::test]
async fn load_power_requires_the_standard_pair_unique_channel_and_valid_identity() {
    let spec = json!({"type":"urn:miot-spec-v2:device:outlet:0000A002:example-north:2",
        "services":[channel(8,"Socket","switch:0000780C"),channel(6,"Indicator","indicator-light:00007803")]});
    let text = spec.to_string();
    for (doc, allowed) in [
        (text.clone(), true),
        (text.replace("outlet:0000A002", "heater:0000A01A"), true),
        (text.replace("switch:0000780C", "switch:0000780D"), false),
        (text.replace("switch:0000780C", "lock:0000780C"), false),
        (text.replace("开关", "Unlock"), false),
        (text.replace("Socket", " INDICATOR "), false),
        (text.replace("Socket", "Sock\u{202e}et"), false),
        (
            text.replace("00000006:example-north", "00000006:other"),
            false,
        ),
        (
            text.replace("example-north:1", "example-north:1:0000C809"),
            false,
        ),
        (
            text.replace("miot-spec-v2:property", "example-spec:property"),
            false,
        ),
    ] {
        let (mi, catalog, t) = fixture(&serde_json::from_str(&doc).unwrap()).await;
        let services = report(
            &mi,
            &catalog,
            &t,
            &[row(8, 9, json!(true)), row(6, 9, json!(true))],
        )
        .await;
        assert_eq!(
            services[0]["properties"][0].get("control").is_some(),
            allowed,
            "{doc}"
        );
        mi.transport.finish();
    }
}

fn humidifier() -> Value {
    let mut main = channel(6, "加湿器", "humidifier:00007818");
    main["properties"][0]["access"] = json!(["read"]);
    main["properties"].as_array_mut().unwrap().push(json!({"iid":3,"type":"urn:miot-spec-v2:property:target-humidity:00000022:example-north:1",
        "description":"设定湿度","access":["read","write"],"format":"uint8","unit":"percentage","value-range":[31,81,5]}));
    main["properties"].as_array_mut().unwrap().push(json!({"iid":14,"type":"urn:miot-spec-v2:property:fan-level:00000016:example-north:1",
        "access":["read","write"],"format":"uint8","value-list":[{"value":0,"description":"Auto"},{"value":4,"description":"Level1"}]}));
    let mut screen = channel(15, "屏幕", "screen:00007806");
    screen["properties"].as_array_mut().unwrap().push(
        json!({"iid":3,"type":"urn:miot-spec-v2:property:brightness:0000000D:example-north:1",
        "description":"亮度","access":["read","write"],"format":"uint8","unit":"percentage",
        "value-list":[{"value":0,"description":"暗"},{"value":7,"description":"亮"}]}),
    );
    json!({"type":"urn:miot-spec-v2:device:humidifier:0000A00E:example-north:2","services":[main,screen]})
}

fn reports() -> Vec<Value> {
    vec![
        row(15, 3, json!(0)),
        row(6, 14, json!(4)),
        row(6, 3, json!(41)),
        row(6, 9, json!(true)),
        row(15, 9, json!(true)),
    ]
}

#[tokio::test]
async fn percentages_preserve_exact_choices_and_steps_and_require_the_correct_power() {
    let (mi, catalog, t) = fixture(&humidifier()).await;
    let mut rows = reports();
    let services = report(&mi, &catalog, &t, &rows).await;
    let main = &services[0]["properties"];
    let screen = &services[1]["properties"];
    assert_eq!(main[1]["hint"], "TargetHumidity");
    assert_eq!(
        main[1]["control"]["domain"],
        json!({"kind":"Range","min":31,"max":81,"step":5})
    );
    assert_eq!(main[2]["control"]["domain"]["options"][0]["value"], 0);
    assert_eq!(screen[0]["hint"], "Display");
    assert_eq!(screen[1]["hint"], "DisplayBrightness");
    assert_eq!(
        screen[1]["control"]["domain"]["options"][1],
        json!({"value":7,"label":"亮"})
    );
    let invalid = request(&t, 15, &screen[1], json!(1));
    assert!(matches!(
        mi.set_property(&catalog, "ru", &invalid, || true).await,
        Ok(WriteResult::Invalid)
    ));
    rows[4]["value"] = json!(false);
    let services = report(&mi, &catalog, &t, &rows).await;
    assert!(services[1]["properties"][1].get("control").is_none());
    assert!(services[0]["properties"][1].get("control").is_some());
    for value in [json!(false), Value::Null] {
        let mut rows = reports();
        rows[3]["value"] = value;
        let services = report(&mi, &catalog, &t, &rows).await;
        assert!(services[0]["properties"][1].get("control").is_none());
        assert!(services[0]["properties"][2].get("control").is_none());
        assert!(services[1]["properties"][1].get("control").is_some());
    }
    let mut rows = reports();
    rows[0]["value"] = json!(1);
    rows[2]["value"] = json!(42);
    let services = report(&mi, &catalog, &t, &rows).await;
    assert!(services[1]["properties"][1].get("control").is_none());
    assert!(services[0]["properties"][1].get("control").is_none());
    mi.transport.finish();
}

#[tokio::test]
async fn local_preflight_matches_keys_target_and_peers_even_without_control_metadata() {
    let (mi, catalog, t) = fixture(&humidifier()).await;
    let plan = catalog
        .local_plan(&mi.transport, &t, false, false)
        .await
        .unwrap();
    let decode = |rows| plan.decode(&t, vec![serde_json::from_value(json!(rows)).unwrap()]);
    let (readings, view) = plan
        .issue(&catalog, &t, decode(reports()).unwrap())
        .unwrap();
    let rows = serde_json::to_value(readings).unwrap();
    let mut change = request(&t, 6, &rows["services"][0]["properties"][0], json!(46));
    assert!(view.validate(&catalog, &change).is_ok());
    change.value = json!(45);
    assert!(matches!(
        view.validate(&catalog, &change),
        Err(WriteResult::Invalid)
    ));
    let mut fresh = decode(reports()).unwrap();
    fresh.reverse();
    change.value = json!(46);
    assert!(view.unchanged(&fresh, &change));
    fresh[0].siid = 99;
    assert!(!view.unchanged(&fresh, &change));
    for (i, value) in [json!(7), json!(0), json!(46), json!(false), json!(false)]
        .into_iter()
        .enumerate()
    {
        let mut rows = reports();
        rows[i]["value"] = value;
        assert!(!view.unchanged(&decode(rows.clone()).unwrap(), &change));
        rows.remove(i);
        assert!(decode(rows).is_none());
    }
    mi.transport.finish();
}

#[tokio::test]
async fn cloud_speed_requires_the_original_power_mode_and_target_before_dispatch() {
    let mut spec = humidifier();
    spec["type"] = json!("urn:miot-spec-v2:device:air-purifier:0000A007:example-north:2");
    let main = &mut spec["services"][0];
    main["type"] = json!("urn:miot-spec-v2:service:air-purifier:00007811:example-north:1");
    main["properties"][1] = json!({"iid":3,"type":"urn:miot-spec-v2:property:mode:00000008:example-north:1",
        "access":["read"],"format":"uint8","value-list":[{"value":41,"description":"Auto"},{"value":33,"description":"Sleep"}]});
    let (mi, catalog, t) = fixture(&spec).await;
    let rows = reports();
    let mut missing = rows.clone();
    missing.remove(2);
    let services = report(&mi, &catalog, &t, &missing).await;
    assert!(services[0]["properties"][2].get("control").is_none());
    let unchanged = vec![rows[1].clone(), rows[3].clone(), rows[2].clone()];
    for bad in [
        "mode",
        "power",
        "speed",
        "missing",
        "duplicate",
        "foreign",
        "wrong type",
        "good",
    ] {
        let services = report(&mi, &catalog, &t, &rows).await;
        let speed = request(&t, 6, &services[0]["properties"][2], json!(0));
        let mut fresh = unchanged.clone();
        match bad {
            "mode" => fresh[2]["value"] = json!(33),
            "power" => fresh[1]["value"] = json!(false),
            "speed" => fresh[0]["value"] = json!(0),
            "missing" => {
                fresh.pop();
            }
            "duplicate" => fresh[2] = fresh[0].clone(),
            "foreign" => fresh[0]["did"] = json!("other"),
            "wrong type" => fresh[1]["value"] = json!(1),
            _ => (),
        }
        mi.transport
            .append_response(response(200, &json!({"code":0,"result":fresh}).to_string()));
        if bad == "good" {
            mi.transport.append_failure(TransportError::Timeout);
        }
        let result = mi
            .set_property(&catalog, "ru", &speed, || true)
            .await
            .unwrap();
        assert!(
            match bad {
                "good" => matches!(result, WriteResult::Unknown),
                _ => matches!(result, WriteResult::Stale),
            },
            "{bad}"
        );
        assert!(matches!(
            mi.set_property(&catalog, "ru", &speed, || true).await,
            Ok(WriteResult::Stale)
        ));
    }
    let requests = mi.transport.finish();
    assert_eq!(
        requests
            .iter()
            .filter(|r| r.url.ends_with("/prop/set"))
            .count(),
        1
    );
    assert_request(
        &mi,
        &requests[requests.len() - 2],
        "/miotspec/prop/get",
        json!({"datasource":1,"params":[
            {"did":"d1","siid":6,"piid":9},{"did":"d1","siid":6,"piid":3},{"did":"d1","siid":6,"piid":14}
        ]}),
    );
}

#[tokio::test]
async fn unknown_device_exposes_only_safe_measurements_and_auxiliary_light() {
    let spec = json!({"type":"urn:miot-spec-v2:device:airer:0000ABCD:example-north:3","services":[
        channel(4,"Work light","light:00007802"),
        {"iid":7,"type":"urn:miot-spec-v2:service:power-consumption:0000780E:example-north:1","properties":[
        {"iid":2,"type":"urn:miot-spec-v2:property:electric-power:00000066","access":["read","write"],"format":"uint32","unit":"watt"},
        {"iid":3,"type":"urn:miot-spec-v2:property:rfid-tag:000000AB","access":["read"],"format":"uint32","unit":"watt"},
        {"iid":4,"type":"urn:example-spec:property:energy:000000AB","access":["read"],"format":"uint32","unit":"watt"}]}
    ]});
    let (mi, catalog, t) = fixture(&spec).await;
    let services = report(
        &mi,
        &catalog,
        &t,
        &[
            row(4, 9, json!(true)),
            row(7, 2, json!(24)),
            row(7, 3, json!(42)),
            row(7, 4, json!(45)),
        ],
    )
    .await;
    assert_eq!(services[0]["properties"][0]["hint"], "Light");
    assert_eq!(services[1]["properties"][0]["hint"], "Measurement");
    assert!(services[1]["properties"][1].get("hint").is_none());
    assert!(services[1]["properties"][2].get("hint").is_none());
    assert_eq!(services[0]["properties"][0]["control"]["setting"], true);
    assert!(!services[1].to_string().contains("ticket"));
    mi.transport.finish();
}

#[tokio::test]
async fn display_units_require_a_discrete_list_and_measurements_do_not_gate_them() {
    let spec = json!({"type":"urn:miot-spec-v2:device:air-purifier:0000A007:example-north:2","services":[
        {"iid":10,"type":"urn:miot-spec-v2:service:device-display-unit:000078AC","properties":[
        {"iid":11,"type":"urn:miot-spec-v2:property:temperature-display-unit:00000116","access":["read","write"],"format":"uint8",
        "value-list":[{"value":2,"description":"Celsius"},{"value":9,"description":"Fahrenheit"}]}]},
        {"iid":7,"type":"urn:miot-spec-v2:service:environment:0000780A","properties":[
        {"iid":11,"type":"urn:miot-spec-v2:property:co2-density:0000004B","access":["read"],"format":"float","unit":"ppm"}]}
    ]});
    let (mi, catalog, t) = fixture(&spec).await;
    let plan = catalog
        .local_plan(&mi.transport, &t, false, true)
        .await
        .unwrap();
    let decode = |co2| {
        plan.decode(
            &t,
            vec![
                serde_json::from_value(json!([row(7, 11, json!(co2)), row(10, 11, json!(2))]))
                    .unwrap(),
            ],
        )
        .unwrap()
    };
    let (readings, view) = plan.issue(&catalog, &t, decode(410)).unwrap();
    let rows = serde_json::to_value(readings).unwrap();
    assert_eq!(rows["services"][0]["properties"][0]["hint"], "Measurement");
    let unit = &rows["services"][1]["properties"][0];
    assert_eq!(unit["hint"], "TemperatureUnit");
    let change = request(&t, 10, unit, json!(9));
    assert!(view.validate(&catalog, &change).is_ok());
    assert!(view.unchanged(&decode(540), &change));
    mi.transport.finish();

    for bad in ["celsius", "Fahre\u{200b}nheit", " "] {
        let (mi, catalog, t) =
            fixture(&serde_json::from_str(&spec.to_string().replace("Fahrenheit", bad)).unwrap())
                .await;
        let rows = report(
            &mi,
            &catalog,
            &t,
            &[row(10, 11, json!(2)), row(7, 11, json!(400))],
        )
        .await;
        let unit = &rows[0]["properties"][0];
        match bad {
            "celsius" => assert_eq!(
                unit["control"]["domain"]["options"][1]["label"],
                "celsius (9)"
            ),
            " " => assert_eq!(unit["control"]["domain"]["options"][1]["label"], "Code 9"),
            _ => assert!(unit.get("control").is_none()),
        }
        mi.transport.finish();
    }
}

fn diagnostic(iid: u32, format: &str) -> Value {
    json!({"iid":iid,"type":format!("urn:example-spec:property:diagnostic-{iid}:000000AB"),
        "format":format,"access":["read"]})
}

fn replies(
    plan: &crate::miot::local::Plan,
    target: &ReadTarget,
    rows: &[Value],
) -> Vec<crate::miot::local::Rows> {
    plan.batches(target)
        .iter()
        .map(|batch| {
            let values = batch
                .as_array()
                .unwrap()
                .iter()
                .rev()
                .filter_map(|k| {
                    rows.iter()
                        .find(|v| v["siid"] == k["siid"] && v["piid"] == k["piid"])
                })
                .collect::<Vec<_>>();
            serde_json::from_value(json!(values)).unwrap()
        })
        .collect()
}

#[tokio::test]
async fn local_budget_keeps_settings_and_their_peers_before_diagnostics() {
    for count in [18, 19, 40] {
        let mut spec = humidifier();
        let diagnostics = (0..count - 5)
            .map(|i| diagnostic(100 + i, "uint8"))
            .collect::<Vec<_>>();
        spec["services"].as_array_mut().unwrap().insert(
            0,
            json!({
                "iid":2,"type":"urn:example-spec:service:extra:000000AB","properties":diagnostics
            }),
        );
        let mut expected = None;
        for _ in 0..2 {
            let (mi, mut catalog, t) = fixture(&spec).await;
            catalog.clock = Some(100000);
            let plan = catalog
                .check_local_plan(&mi.transport, &t, false, true)
                .await
                .unwrap();
            let batches = plan.batches(&t);
            assert_eq!(batches.len(), 3);
            assert!(batches.iter().all(|b| b.as_array().unwrap().len() == 6));
            assert_eq!(
                catalog
                    .local_plan(&mi.transport, &t, false, false)
                    .await
                    .is_some(),
                count == 18
            );
            if let Some(previous) = expected {
                assert_eq!(previous, batches);
            }
            expected = Some(batches.clone());
            let mut rows = reports();
            rows.extend((0..13).map(|i| row(2, 100 + i, json!(7))));
            let fresh = plan.decode(&t, replies(&plan, &t, &rows)).unwrap();
            let (local, view) = plan.issue(&catalog, &t, fresh).unwrap();
            let report = serde_json::to_value(local).unwrap();
            assert_eq!(report["truncated"], count > 18);
            assert_eq!(
                report["omitted"].as_u64().unwrap_or(0),
                u64::from(count - 18)
            );
            let main = report["services"]
                .as_array()
                .unwrap()
                .iter()
                .find(|s| s["siid"] == 6)
                .unwrap();
            let target = main["properties"]
                .as_array()
                .unwrap()
                .iter()
                .find(|p| p["piid"] == 3)
                .unwrap();
            let change = request(&t, 6, target, json!(46));
            assert_eq!(
                view.validate(&catalog, &change)
                    .unwrap_or_else(|_| panic!())
                    .batches(&t),
                batches
            );
            catalog.clock = Some(100300);
            assert!(matches!(
                view.validate(&catalog, &change),
                Err(WriteResult::Stale)
            ));
            mi.transport.finish();
            for service in spec["services"].as_array_mut().unwrap() {
                service["properties"].as_array_mut().unwrap().reverse();
            }
            spec["services"].as_array_mut().unwrap().reverse();
        }
    }
}

#[tokio::test]
async fn local_settings_keep_their_late_peers_and_existing_readings() {
    let mut spec = settings();
    let mut numbers: Value = serde_json::from_str(include_str!("numbers.json")).unwrap();
    // Compete with low-IID diagnostics, a measurement and a read-only detail.
    let counters = (1..=18)
        .map(|i| {
            let mut counter = diagnostic(i, "uint8");
            counter["value-range"] = json!([0, 100, 1]);
            counter
        })
        .collect::<Vec<_>>();
    spec["services"].as_array_mut().unwrap().extend([
        numbers["services"][1].take(),
        numbers["services"][2].take(),
        json!({"iid":3,"type":"urn:example-spec:service:extra:000000AB","properties":counters}),
        json!({"iid":2,"type":"urn:miot-spec-v2:service:environment:0000780A","properties":[
            {"iid":1,"type":"urn:miot-spec-v2:property:co2-density:0000004B","access":["read"],"format":"float","unit":"ppm"},
            {"iid":2,"type":"urn:miot-spec-v2:property:door-state:00000A34","access":["read"],"format":"bool"}]})
    ]);
    let mut rows = station();
    rows.extend([row(2, 1, json!(400)), row(2, 2, json!(true))]);
    rows.extend([
        row(6, 1, json!(2.0)),
        row(6, 4, json!(-0.25)),
        row(8, 2, json!(-23)),
    ]);
    rows.extend((1..=18).map(|i| row(3, i, json!(1))));
    let mut expected = None;
    for _ in 0..2 {
        let (mi, catalog, t) = fixture(&spec).await;
        // Auto must keep the cloud route when the ranged counters would be omitted.
        assert!(catalog
            .local_plan(&mi.transport, &t, false, false)
            .await
            .is_none());
        let plan = catalog
            .local_plan(&mi.transport, &t, false, true)
            .await
            .unwrap();
        let batches = plan.batches(&t);
        assert_eq!(batches.len(), 3);
        assert!(batches.iter().all(|b| b.as_array().unwrap().len() == 6));
        assert_eq!(&batches, expected.get_or_insert(batches.clone()));
        let fresh = plan.decode(&t, replies(&plan, &t, &rows)).unwrap();
        let (read, view) = plan.issue(&catalog, &t, fresh).unwrap();
        let read = serde_json::to_value(read).unwrap();
        assert_eq!(read["omitted"], 11);
        let services = &read["services"];
        assert_eq!(services[0]["properties"][0]["hint"], "Measurement");
        assert_eq!(services[0]["properties"][1]["detail"], "ReadOnly");
        assert_eq!(services[1]["properties"].as_array().unwrap().len(), 7);
        assert_eq!(
            services[2]["properties"][0]["control"]["domain"]["step"],
            0.012
        );
        assert_eq!(
            services[2]["properties"][1]["control"]["domain"]["min"],
            -0.25
        );
        assert_eq!(
            services[3]["properties"][0]["control"]["domain"]["min"],
            -23
        );
        let palette = &services[5]["properties"];
        assert_eq!(palette[0]["piid"], 4);
        assert_eq!(palette[1]["piid"], 6);
        assert_eq!(palette[0]["control"]["setting"], true);
        let change = request(&t, 71, &palette[0], json!(false));
        let Ok(recheck) = view.validate(&catalog, &change) else {
            panic!()
        };
        assert_eq!(recheck.batches(&t), batches);
        let mut off = rows.clone();
        off[2]["value"] = json!(false);
        assert!(!view.unchanged(
            &recheck.decode(&t, replies(&recheck, &t, &off)).unwrap(),
            &change
        ));
        mi.transport.finish();
        for service in spec["services"].as_array_mut().unwrap() {
            if let Some(properties) = service.get_mut("properties").and_then(Value::as_array_mut) {
                properties.reverse();
            }
        }
        spec["services"].as_array_mut().unwrap().reverse();
    }
}

#[tokio::test]
async fn a_lone_free_slot_skips_an_incomplete_pair_for_an_independent_setting() {
    let mut spec = vendor_settings();
    let mut counters = (1..=16).map(|i| diagnostic(i, "bool")).collect::<Vec<_>>();
    let mut duration = diagnostic(17, "uint32");
    duration["unit"] = json!("seconds");
    counters.extend([duration, diagnostic(18, "uint32")]);
    spec["services"].as_array_mut().unwrap().extend([
        json!({"iid":3,"type":"urn:example-spec:service:extra:000000AB","properties":counters}),
        settings()["services"][1].take(),
    ]);
    let (mi, catalog, t) = fixture(&spec).await;
    let plan = catalog
        .local_plan(&mi.transport, &t, false, true)
        .await
        .unwrap();
    let batches = plan.batches(&t);
    assert_eq!(batches[2][4], json!({"did":"d1","siid":3,"piid":17}));
    assert_eq!(batches[2][5], json!({"did":"d1","siid":83,"piid":17}));
    mi.transport.finish();
}

#[tokio::test]
async fn one_unsupported_local_peer_only_allows_independent_changes() {
    let (mi, catalog, t) = fixture(&settings()).await;
    let plan = catalog
        .local_plan(&mi.transport, &t, false, true)
        .await
        .unwrap();
    let auto = catalog
        .local_plan(&mi.transport, &t, false, false)
        .await
        .unwrap();
    let mut rows = station();
    rows[2] = json!({"did":"d1","siid":71,"piid":6,"code":-4001});
    assert!(auto.decode(&t, replies(&auto, &t, &rows)).is_none());
    let decode = |rows: &[Value]| plan.decode(&t, replies(&plan, &t, rows)).unwrap();
    let (read, view) = plan.issue(&catalog, &t, decode(&rows)).unwrap();
    let read = serde_json::to_value(read).unwrap();
    assert!(read.get("batchFailed").is_none());
    assert_eq!(
        read["services"][1]["properties"][1]["state"]["kind"],
        "Unsupported"
    );
    assert!(!read["services"][1].to_string().contains("ticket"));
    let change = request(&t, 19, &read["services"][0]["properties"][0], json!(30));
    let Ok(recheck) = view.validate(&catalog, &change) else {
        panic!()
    };
    let fresh = |rows: &[Value]| recheck.decode(&t, replies(&recheck, &t, rows));
    assert!(view.unchanged(&fresh(&rows).unwrap(), &change));
    for i in [3, 5] {
        let mut changed = rows.clone();
        changed[i]["value"] = if i == 3 { json!(true) } else { json!(35) };
        assert!(!view.unchanged(&fresh(&changed).unwrap(), &change));
    }
    let mut moved = station();
    moved[0] = json!({"did":"d1","siid":71,"piid":29,"code":-4003});
    assert!(fresh(&moved).is_none());
    assert!(!view.unchanged(&decode(&moved), &change));
    // A recovered field cannot fail again under the replacement view.
    let (recovered, view) = recheck
        .issue(&catalog, &t, fresh(&station()).unwrap())
        .unwrap();
    let recovered = serde_json::to_value(recovered).unwrap();
    let change = request(
        &t,
        19,
        &recovered["services"][0]["properties"][0],
        json!(30),
    );
    assert!(!view.unchanged(&decode(&rows), &change));

    for case in [
        "missing", "offline", "unknown", "message", "error", "value", "two", "mixed", "invalid",
    ] {
        let mut bad = rows.clone();
        match case {
            "missing" => {
                bad.remove(2);
            }
            "offline" => bad[2]["code"] = json!(-704000011),
            "unknown" => bad[2]["code"] = json!(-66),
            "two" => bad[0] = moved[0].clone(),
            "mixed" => bad[0]["code"] = json!(-4003),
            "invalid" => bad[2] = row(71, 6, json!(1)),
            field => bad[2][field] = json!(true),
        }
        assert!(fresh(&bad).is_none(), "{case}");
        let (read, _) = plan.issue(&catalog, &t, decode(&bad)).unwrap();
        let read = serde_json::to_value(read).unwrap();
        if case == "two" {
            assert!(read.get("batchFailed").is_none());
            assert_eq!(
                read["services"][0]["properties"][0]["control"]["setting"],
                true
            );
            assert!(read["services"][1]["properties"][0]
                .get("control")
                .is_none());
            continue;
        }
        assert_eq!(read["batchFailed"], true, "{case}");
        assert!(!read.to_string().contains("ticket"), "{case}");
        if case == "mixed" {
            let props = &read["services"][1]["properties"];
            assert_eq!(props[1]["state"]["kind"], "Unsupported");
            assert_eq!(props[2]["state"]["kind"], "Unavailable");
        }
    }
    mi.transport.finish();
}

#[tokio::test]
async fn text_in_any_position_is_counted_and_auto_preserves_the_cloud_read() {
    for at in [0, 1, 3] {
        let mut spec = humidifier();
        spec["services"][0]["properties"]
            .as_array_mut()
            .unwrap()
            .insert(at, diagnostic(90, "string"));
        let (mi, catalog, t) = fixture(&spec).await;
        assert_eq!(
            catalog
                .check_local_plan(&mi.transport, &t, false, false)
                .await
                .err(),
            Some(crate::miot::local::Skip::Text)
        );
        let plan = catalog
            .check_local_plan(&mi.transport, &t, false, true)
            .await
            .unwrap();
        let fresh = plan
            .decode(&t, vec![serde_json::from_value(json!(reports())).unwrap()])
            .unwrap();
        let (local, _) = plan.issue(&catalog, &t, fresh).unwrap();
        let local = serde_json::to_value(local).unwrap();
        assert_eq!(local["omitted"], 1);
        assert_eq!(local["omittedText"], 1);
        assert!(local.to_string().contains("local-"));
        mi.transport.finish();
    }
}

fn named(iid: u32, name: &str, format: &str) -> Value {
    let mut property = diagnostic(iid, format);
    property["type"] = json!(format!("urn:example-spec:property:{name}:000000AB"));
    property
}

#[tokio::test]
async fn location_and_network_identifiers_are_never_requested_automatically() {
    // Invented values in the shapes of a camera Wi-Fi service and a location
    // service. Similar technical names must stay in the report.
    let withheld = [
        ("wifi-name", "string"),
        ("latitude", "float"),
        ("Longitude", "float"),
        ("longitude-latitude", "string"),
        ("current-address", "string"),
        ("city-name", "string"),
        ("city", "string"),
        ("province", "string"),
        ("location-province", "string"),
        ("location-city", "string"),
        ("location-district", "string"),
        ("uid", "string"),
        ("sim1-iccid", "string"),
        ("sim_imei", "string"),
        ("macaddr", "string"),
        ("ppp-username", "string"),
        ("two-g-pwd", "string"),
    ];
    let kept = [
        ("wifi-channel", "string"),
        ("coordinates", "string"),
        ("dev-name-change-sn", "string"),
        ("bath-uid", "bool"),
        ("city", "bool"),
        ("robot-location", "int32"),
        ("location", "string"),
        ("name", "string"),
    ];
    let properties: Vec<_> = (1..)
        .zip(withheld.iter().chain(&kept))
        .map(|(iid, (name, format))| named(iid, name, format))
        .collect();
    let spec = json!({"type":"urn:miot-spec-v2:device:camera:0000ABCD:example-north:3","services":[
        {"iid":6,"type":"urn:example-spec:service:extra:000000AB","properties":properties}
    ]});
    let (mi, catalog, t) = fixture(&spec).await;
    let first = withheld.len() as u32 + 1;
    let rows: Vec<_> = (first..)
        .zip(&kept)
        .map(|(iid, (_, format))| {
            let value = match *format {
                "bool" => json!(true),
                "int32" => json!(3),
                _ => json!("invented"),
            };
            row(6, iid, value)
        })
        .collect();
    let output = report(&mi, &catalog, &t, &rows).await;
    let shown = output[0]["properties"].as_array().unwrap();
    assert_eq!(shown.len(), kept.len());
    let calls = mi.transport.finish();
    let params: Vec<_> = (first..)
        .take(kept.len())
        .map(|iid| json!({"did":t.did,"siid":6,"piid":iid}))
        .collect();
    assert_request(
        &mi,
        calls.last().unwrap(),
        "/miotspec/prop/get",
        json!({"datasource":1,"params":params}),
    );
}

#[tokio::test]
async fn withheld_text_does_not_move_auto_from_cloud_to_lan() {
    let mut spec = humidifier();
    let properties = spec["services"][0]["properties"].as_array_mut().unwrap();
    properties.push(named(90, "wifi-name", "string"));
    properties.push(named(91, "latitude", "float"));
    properties.push(named(92, "province", "string"));
    let (mi, catalog, t) = fixture(&spec).await;
    assert_eq!(
        catalog
            .check_local_plan(&mi.transport, &t, false, false)
            .await
            .err(),
        Some(crate::miot::local::Skip::Text)
    );
    // LAN only never asks for the coordinates either.
    let plan = catalog
        .check_local_plan(&mi.transport, &t, false, true)
        .await
        .unwrap();
    let fresh = plan
        .decode(&t, vec![serde_json::from_value(json!(reports())).unwrap()])
        .unwrap();
    let (local, _) = plan.issue(&catalog, &t, fresh).unwrap();
    let local = serde_json::to_value(local).unwrap();
    assert_eq!(local["omitted"], 2);
    assert_eq!(local["omittedText"], 2);
    mi.transport.finish();
}

#[tokio::test]
async fn unhinted_values_are_only_readings_and_unsupported_only_stays_closed() {
    for format in ["string", "bytes", "uint8"] {
        let spec = json!({"type":"urn:miot-spec-v2:device:airer:0000ABCD:example-north:3","services":[
            {"iid":3,"type":"urn:example-spec:service:extra:000000AB","properties":[diagnostic(2,format)]}
        ]});
        let (mi, catalog, t) = fixture(&spec).await;
        for only in [true, false] {
            let plan = catalog.local_plan(&mi.transport, &t, false, only).await;
            assert_eq!(plan.is_some(), format == "uint8");
            if let Some(plan) = plan {
                let fresh = plan
                    .decode(
                        &t,
                        vec![serde_json::from_value(json!([row(3, 2, json!(3))])).unwrap()],
                    )
                    .unwrap();
                let (local, _) = plan.issue(&catalog, &t, fresh).unwrap();
                let data = serde_json::to_value(local).unwrap();
                assert_eq!(data["services"][0]["properties"][0]["state"]["value"], 3);
                assert!(!data.to_string().contains("ticket"));
            }
        }
        mi.transport.finish();
    }
}

#[tokio::test]
async fn read_only_relay_still_requires_one_standard_boolean_per_service() {
    for case in ["private", "foreign", "duplicate", "numeric"] {
        let mut switch = channel(8, "Switch", "switch:0000780C");
        let properties = switch["properties"].as_array_mut().unwrap();
        match case {
            "private" => properties[0]["type"] = json!("urn:example-spec:property:on:00000006"),
            "foreign" => {
                properties[0]["type"] = json!("urn:miot-spec-v2:property:on:00000006:other:1")
            }
            "duplicate" => {
                let mut other = properties[0].clone();
                other["iid"] = json!(10);
                properties.push(other);
            }
            _ => properties[0]["format"] = json!("uint8"),
        }
        let spec = json!({"type":"urn:miot-spec-v2:device:switch:0000A003:example-north:2",
            "services":[switch]});
        let (mi, catalog, t) = fixture(&spec).await;
        let services = report(&mi, &catalog, &t, &[row(8, 9, json!(true))]).await;
        let property = &services[0]["properties"][0];
        assert_eq!(property["piid"], 9);
        assert!(
            property["hint"].is_null() && property["control"].is_null(),
            "{case}"
        );
        let plan = catalog
            .local_plan(&mi.transport, &t, false, true)
            .await
            .unwrap();
        let values = if case == "duplicate" {
            vec![row(8, 9, json!(true)), row(8, 10, json!(false))]
        } else {
            vec![row(
                8,
                9,
                if case == "numeric" {
                    json!(1)
                } else {
                    json!(true)
                },
            )]
        };
        let fresh = plan
            .decode(&t, vec![serde_json::from_value(json!(values)).unwrap()])
            .unwrap();
        let (local, _) = plan.issue(&catalog, &t, fresh).unwrap();
        let data = serde_json::to_value(local).unwrap();
        assert!(!data.to_string().contains("ticket") && !data.to_string().contains("hint"));
        mi.transport.finish();
    }
}

#[tokio::test]
async fn every_relay_in_a_bank_needs_a_distinct_channel_name() {
    for (a, b, allowed) in [
        ("Switch", "Switch", false),
        ("", "", false),
        ("", "Switch Service", false),
        ("Switch", "Right", false),
        ("Left", "Left Switch Service", false),
        ("Switch 1", "Relay 1", false),
        ("Switch 1", "Switch １", false),
        ("Left", "Left、", false),
        ("Left Switch Service", "Right Switch Service", true),
        ("Channel 1", "Channel 2", true),
    ] {
        let spec = json!({"type":"urn:miot-spec-v2:device:switch:0000A003:example-north:2",
            "services":[channel(8,a,"switch:0000780C"),channel(6,b,"switch:0000780C")]});
        let (mi, catalog, t) = fixture(&spec).await;
        let rows = [row(8, 9, json!(true)), row(6, 9, json!(false))];
        let services = report(&mi, &catalog, &t, &rows).await;
        let check = |services: &Value| {
            assert_eq!(services.as_array().unwrap().len(), 2);
            for (siid, on) in [(8, true), (6, false)] {
                let service = services
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|s| s["siid"] == siid)
                    .unwrap();
                let p = &service["properties"][0];
                assert_eq!(p["hint"], "Relay", "{a} / {b}");
                assert_eq!(p["state"]["value"], on);
                assert_eq!(p.get("control").is_some(), allowed, "{a} / {b}");
            }
        };
        check(&services);
        for only in [true, false] {
            let plan = catalog
                .local_plan(&mi.transport, &t, false, only)
                .await
                .unwrap();
            let fresh = plan
                .decode(&t, vec![serde_json::from_value(json!(rows)).unwrap()])
                .unwrap();
            let (local, _) = plan.issue(&catalog, &t, fresh).unwrap();
            check(&serde_json::to_value(local).unwrap()["services"]);
        }
        mi.transport.finish();
    }
}

#[tokio::test]
async fn omitted_siblings_still_block_an_ambiguous_relay_or_an_untrusted_mode() {
    let mut channels = (1..=19)
        .map(|i| channel(i, &format!("Channel {i}"), "switch:0000780C"))
        .collect::<Vec<_>>();
    channels[18]["description"] = json!("Relay 1");
    let switch = json!({"type":"urn:miot-spec-v2:device:switch:0000A003:example-north:2","services":channels});
    let (mi, catalog, t) = fixture(&switch).await;
    let plan = catalog
        .local_plan(&mi.transport, &t, false, true)
        .await
        .unwrap();
    let replies = plan
        .batches(&t)
        .into_iter()
        .map(|mut batch| {
            for r in batch.as_array_mut().unwrap() {
                r["code"] = json!(0);
                r["value"] = json!(true);
            }
            serde_json::from_value(batch).unwrap()
        })
        .collect();
    let fresh = plan.decode(&t, replies).unwrap();
    let (report, _) = plan.issue(&catalog, &t, fresh).unwrap();
    let report = serde_json::to_value(report).unwrap();
    assert_eq!(report["omitted"], 1);
    assert!(!report.to_string().contains("ticket"));
    mi.transport.finish();

    let mut spec = humidifier();
    spec["services"][0]["properties"].as_array_mut().unwrap().push(json!({"iid":23,"type":"urn:miot-spec-v2:property:mode:00000008","format":"string","access":["read"]}));
    let (mi, catalog, t) = fixture(&spec).await;
    let plan = catalog
        .local_plan(&mi.transport, &t, false, true)
        .await
        .unwrap();
    let fresh = plan
        .decode(&t, vec![serde_json::from_value(json!(reports())).unwrap()])
        .unwrap();
    let (report, _) = plan.issue(&catalog, &t, fresh).unwrap();
    let report = serde_json::to_value(report).unwrap();
    assert!(!report["services"][0].to_string().contains("ticket"));
    assert!(report["services"][1].to_string().contains("ticket"));
    mi.transport.finish();
}

#[tokio::test]
async fn local_mode_is_required_even_when_read_only_and_late_in_the_spec() {
    let mut spec = humidifier();
    let main = spec["services"][0]["properties"].as_array_mut().unwrap();
    main.extend((20..40).map(|id| diagnostic(id, "uint8")));
    main.push(json!({"iid":90,"type":"urn:miot-spec-v2:property:mode:00000008","format":"uint8","access":["read"],
        "value-list":[{"value":0,"description":"Auto"},{"value":1,"description":"Manual"}]}));
    let (mi, catalog, t) = fixture(&spec).await;
    let plan = catalog
        .local_plan(&mi.transport, &t, false, true)
        .await
        .unwrap();
    let decode = |mode: Option<u32>| {
        let mut rows = reports();
        rows.extend((20..40).map(|id| row(6, id, json!(1))));
        if let Some(v) = mode {
            rows.push(row(6, 90, json!(v)));
        }
        plan.decode(&t, replies(&plan, &t, &rows)).unwrap()
    };
    let (read, view) = plan.issue(&catalog, &t, decode(Some(0))).unwrap();
    let report = serde_json::to_value(read).unwrap();
    let target = &report["services"][0]["properties"][0];
    assert_eq!(target["piid"], 3);
    let change = request(&t, 6, target, json!(46));
    assert!(view.validate(&catalog, &change).is_ok());
    assert!(!view.unchanged(&decode(Some(1)), &change));
    assert!(!view.unchanged(&decode(None), &change));
    let (partial, _) = plan.issue(&catalog, &t, decode(None)).unwrap();
    assert!(!serde_json::to_value(partial)
        .unwrap()
        .to_string()
        .contains("ticket"));
    let mut wrong = t.clone();
    wrong.did = "other".into();
    assert!(plan.issue(&catalog, &wrong, decode(Some(0))).is_none());
    let mut altered = decode(Some(0));
    altered[0].properties.pop();
    assert!(plan.issue(&catalog, &t, altered).is_none());
    mi.transport.finish();
}

#[tokio::test]
async fn auto_keeps_lamp_actions_and_lan_only_issues_properties_alone() {
    let (mi, catalog, t) = fixture(&super::actions::fixture()).await;
    assert_eq!(
        catalog
            .check_local_plan(&mi.transport, &t, false, false)
            .await
            .err(),
        Some(crate::miot::local::Skip::CloudActions)
    );
    let values: Value = serde_json::from_str(RESULT).unwrap();
    let cloud = report(&mi, &catalog, &t, values["result"].as_array().unwrap()).await;
    assert!(cloud.to_string().contains("Transition"));
    let plan = catalog
        .local_plan(&mi.transport, &t, false, true)
        .await
        .unwrap();
    let rows = plan
        .decode(
            &t,
            vec![serde_json::from_value(values["result"].clone()).unwrap()],
        )
        .unwrap();
    let (local, _) = plan.issue(&catalog, &t, rows).unwrap();
    let local = serde_json::to_value(local).unwrap();
    assert_eq!(local["unavailableActions"], 3);
    assert!(local.to_string().contains("local-"));
    assert!(!local.to_string().contains("Transition"));
    mi.transport.finish();
}

#[tokio::test]
async fn a_measurement_precedes_raw_diagnostics_at_the_boundary() {
    let diagnostics = (1..=18).map(|i| diagnostic(i, "uint8")).collect::<Vec<_>>();
    let spec = json!({"type":"urn:miot-spec-v2:device:airer:0000ABCD:example-north:3","services":[
        {"iid":2,"type":"urn:example-spec:service:extra:000000AB","properties":diagnostics},
        {"iid":40,"type":"urn:miot-spec-v2:service:environment:0000780A","properties":[
            {"iid":70,"type":"urn:miot-spec-v2:property:co2-density:0000004B","access":["read"],"format":"float","unit":"ppm"}]}
    ]});
    let (mi, catalog, t) = fixture(&spec).await;
    let plan = catalog
        .local_plan(&mi.transport, &t, false, true)
        .await
        .unwrap();
    assert_eq!(
        plan.batches(&t)[2][5],
        json!({"did":"d1","siid":40,"piid":70})
    );
    mi.transport.finish();
}

#[tokio::test]
async fn panel_values_follow_the_reported_keys_on_an_unfamiliar_device() {
    let spec = json!({"type":"urn:miot-spec-v2:device:station:0000ABCD:example-north:3","services":[
        {"iid":71,"description":"读数","type":"urn:miot-spec-v2:service:meter:000078EF:example-north:2","properties":[
            {"iid":8,"type":"urn:miot-spec-v2:property:remaining:00000A01","description":"余量","format":"uint16","unit":"hours","value-range":[1,101,5],"access":["read"]},
            {"iid":2,"type":"urn:miot-spec-v2:property:stage:00000A02","description":"阶段","format":"uint8","value-list":[{"value":9,"description":"静音"},{"value":2,"description":"快速"}],"access":["read","write"]},
            {"iid":5,"type":"urn:miot-spec-v2:property:level:00000A03","format":"uint8","unit":"percentage","value-range":[0,100,1],"access":["read","write"]}]},
        {"iid":4,"description":"读数","type":"urn:miot-spec-v2:service:meter:000078EF:example-north:2","properties":[
            {"iid":2,"type":"urn:miot-spec-v2:property:active:00000A10","format":"bool","access":["read","write"]}]}
    ]});
    let (mi, catalog, t) = fixture(&spec).await;
    let mut rows = [
        row(4, 2, json!(false)),
        row(71, 5, json!(0)),
        row(71, 2, json!(9)),
        row(71, 8, json!(11)),
    ];
    let services = report(&mi, &catalog, &t, &rows).await;
    let p = &services[0]["properties"];
    assert_eq!(p[0]["detail"], "ReadOnly");
    assert_eq!(p[1]["detail"], "Choice");
    assert_eq!(p[1]["state"]["choice"], "静音");
    assert_eq!(p[2]["detail"], "Range");
    assert_eq!(services[1]["properties"][0]["detail"], "Toggle");
    assert_eq!(services[1]["properties"][0]["control"]["setting"], true);
    assert_eq!(p[1]["control"]["setting"], true);
    assert_eq!(p[2]["control"]["setting"], true);
    let plan = catalog
        .local_plan(&mi.transport, &t, false, true)
        .await
        .unwrap();
    let fresh = plan
        .decode(&t, vec![serde_json::from_value(json!(rows)).unwrap()])
        .unwrap();
    let (local, _) = plan.issue(&catalog, &t, fresh).unwrap();
    let local = serde_json::to_value(local).unwrap();
    for (i, field) in [&services[1]["properties"][0], &p[1]]
        .into_iter()
        .enumerate()
    {
        let lan = &local["services"][i]["properties"][0];
        assert_eq!(lan["control"]["domain"], field["control"]["domain"]);
        assert_eq!(lan["state"], field["state"]);
        assert_ne!(lan["control"]["ticket"], field["control"]["ticket"]);
    }
    rows[2]["value"] = json!(0);
    rows[3]["value"] = json!(12);
    let bad = report(&mi, &catalog, &t, &rows[1..]).await;
    for p in [
        &bad[0]["properties"][0],
        &bad[0]["properties"][1],
        &bad[1]["properties"][0],
    ] {
        assert!(p.get("detail").is_none());
    }
    assert_eq!(bad[0]["properties"][2]["detail"], "Range");
    mi.transport.finish();
}

#[tokio::test]
async fn signed_and_decimal_details_can_display_more_than_the_editor_accepts() {
    let doc = json!({"type":"urn:miot-spec-v2:device:station:0000ABCD:example-north:3","services":[
        {"iid":71,"type":"urn:miot-spec-v2:service:meter:000078EF:example-north:1","description":"鱼缸",
        "properties":[{"iid":19,"type":"urn:miot-spec-v2:property:temperature:00000020:example-north:1",
        "description":"水温","format":"float","access":["read","write"],"unit":"celsius","value-range":[-5.05,4.95,0.1]}]}]});
    for (patch, value, detail, editable) in [
        (json!({}), json!(-4.95), true, true),
        (
            json!({"format":"int8","value-range":[-30,100,1]}),
            json!(-29),
            true,
            true,
        ),
        (
            json!({"unit":"mg/m3","value-range":[0,4,0.001]}),
            json!(0.001),
            true,
            true,
        ),
        (
            json!({"value-range":[0,1,1e-100]}),
            json!(1e-100),
            true,
            false,
        ),
        (
            json!({"unit":"percentage","value-range":[0,100,0.1]}),
            json!(99.9),
            true,
            true,
        ),
        // The step describes the published range. A sensor can return
        // intermediate values, including a 32-bit float widened to f64.
        (
            json!({"value-range":[-40,125,0.1]}),
            json!(23.45),
            true,
            false,
        ),
        (
            json!({"value-range":[-40,125,0.1],"access":["read"]}),
            json!(23.4_f32 as f64),
            true,
            false,
        ),
        (
            json!({"value-range":[-40,125,0.1]}),
            json!(126),
            false,
            false,
        ),
        (
            json!({"format":"int16","value-range":[-40,60,5]}),
            json!(-7),
            true,
            false,
        ),
        (
            json!({"format":"uint16","value-range":[0,60,5]}),
            json!(7),
            false,
            false,
        ),
        (json!({"unit":"percentage"}), json!(-4.95), false, false),
        (
            json!({"unit":"%","value-range":[0,101,1]}),
            json!(1),
            false,
            false,
        ),
        (
            json!({"value-range":[0,1,0.1]}),
            json!(0.30000000000000004),
            true,
            false,
        ),
        (json!({"value-range":[0,1,0.3]}), json!(0.3), false, false),
        (json!({}), json!(-5.15), false, false),
        (json!({}), json!(-4.9), true, false),
        (json!({"value-range":[1,1,0.1]}), json!(1), false, false),
        (json!({"unit":"none"}), json!(-4.95), false, false),
        (json!({"unit":"arcdegress"}), json!(-4.95), true, true),
        (json!({"description":"密码"}), json!(-4.95), false, false),
        (
            json!({"type":"urn:vendor-spec:property:temperature:00000020"}),
            json!(-4.95),
            false,
            false,
        ),
        (
            json!({"type":"urn:miot-spec-v2:property:temperature:00000020:other:1"}),
            json!(-4.95),
            false,
            false,
        ),
        (
            json!({"format":"int8","value-range":[-128,128,1]}),
            json!(1),
            false,
            false,
        ),
        (
            json!({"format":"int64","value-range":[0,9007199254740991_i64,1]}),
            json!(9007199254740991_i64),
            true,
            false,
        ),
        (
            json!({"format":"float","value-range":[0,9007199254740992_i64,1]}),
            json!(9007199254740992.0),
            false,
            false,
        ),
        (json!({"value-range":[0,1,0.0001]}), json!(0.5), true, false),
        (
            json!({"format":"int64","value-range":[-2500,2500,5]}),
            json!(-55),
            true,
            true,
        ),
        (
            json!({"format":"int8","value-range":[-4,5,0.5]}),
            json!(1),
            false,
            false,
        ),
    ] {
        let mut spec = doc.clone();
        let p = &mut spec["services"][0]["properties"][0];
        p.as_object_mut()
            .unwrap()
            .extend(patch.as_object().unwrap().clone());
        let (mi, catalog, target) = fixture(&spec).await;
        let services = report(&mi, &catalog, &target, &[row(71, 19, value.clone())]).await;
        let r = &services[0]["properties"][0];
        assert_eq!(r["state"]["value"], value, "{patch}");
        assert_eq!(r["unit"], spec["services"][0]["properties"][0]["unit"]);
        assert_eq!(
            r.get("detail"),
            detail.then_some(&json!("ReadOnly")),
            "{patch}"
        );
        assert_eq!(r.get("control").is_some(), editable, "{patch}");
        assert!(r.get("hint").is_none());
        assert_eq!(mi.transport.finish().len(), 4);
    }

    let mut duplicate = doc.clone();
    let mut other = doc["services"][0]["properties"][0].clone();
    other["iid"] = json!(20);
    duplicate["services"][0]["properties"]
        .as_array_mut()
        .unwrap()
        .push(other);
    for (spec, pinned) in [(doc, false), (duplicate, true)] {
        let (mi, catalog, target) = appliance(&spec, pinned).await;
        let mut rows = vec![row(71, 19, json!(-4.95))];
        if pinned {
            rows.push(row(71, 20, json!(-4.95)));
        }
        let services = report(&mi, &catalog, &target, &rows).await;
        for r in services[0]["properties"].as_array().unwrap() {
            assert_eq!(r["state"]["value"], -4.95);
            assert!(r.get("detail").is_none() && r.get("control").is_none());
        }
        mi.transport.finish();
    }
}

#[tokio::test]
async fn decimal_details_stay_standard_beside_a_vendor_setting() {
    let mut spec = vendor_station();
    let mut sample = json!({"iid":19,"type":"urn:upstream-spec:property:depth:00000123:example-north:2",
        "description":"Depth","format":"float","access":["read","write"],"unit":"cm","value-range":[0,1,0.01]});
    spec["services"][1]["properties"]
        .as_array_mut()
        .unwrap()
        .push(sample.clone());
    sample["type"] = json!("urn:miot-spec-v2:property:depth:00000123:example-north:2");
    spec["services"].as_array_mut().unwrap().push(
        json!({"iid":71,"type":"urn:miot-spec-v2:service:meter:000078EF:example-north:1",
        "description":"Tank","properties":[sample]}),
    );
    let (mi, catalog, t) = fixture(&spec).await;
    let services = report(
        &mi,
        &catalog,
        &t,
        &[
            row(83, 17, json!(false)),
            row(83, 19, json!(0.05)),
            row(71, 19, json!(0.05)),
        ],
    )
    .await;
    let vendor = &services[0]["properties"];
    assert_eq!(vendor[0]["control"]["vendor"], true);
    assert_eq!(vendor[0]["control"]["domain"]["kind"], "Toggle");
    assert!(vendor[1].get("detail").is_none());
    assert_eq!(vendor[1]["control"]["vendor"], true);
    let standard = &services[1]["properties"][0];
    assert_eq!(standard["detail"], "ReadOnly");
    assert_eq!(standard["control"]["setting"], true);
    assert_eq!(mi.transport.finish().len(), 4);
}

#[tokio::test]
async fn panel_keeps_private_opaque_and_ambiguous_values_in_diagnostics() {
    let prop = json!({"iid":1,"type":"urn:miot-spec-v2:property:state:00000A02","format":"uint8","access":["read"],"unit":"percentage","value-range":[0,100,1]});
    let mut props = vec![];
    for patch in [
        json!({"type":"urn:vendor-spec:property:state:00000A02"}),
        json!({"type":"urn:miot-spec-v2:property:on:00000A02"}),
        json!({"type":"urn:miot-spec-v2:property:rfid-tag:00000A02"}),
        json!({"description":"Serial number"}),
        json!({"description":"Temp\u{202e}erature"}),
        json!({"description":"<script>"}),
        json!({"unit":"\u{200b}hours"}),
        json!({"value-range":[0,200,1]}),
        json!({"value-range":[0,100,3]}),
        json!({"value-range":null,"value-list":[{"value":1,"description":"Same"},{"value":7,"description":"same"}]}),
        json!({"value-range":null,"format":"string"}),
        json!({"value-range":null,"format":"uint32","unit":"none"}),
        json!({}),
    ] {
        let mut p = prop.clone();
        p.as_object_mut()
            .unwrap()
            .extend(patch.as_object().unwrap().clone());
        p["iid"] = json!(props.len() + 1);
        props.push(p);
    }
    let spec = json!({"type":"urn:miot-spec-v2:device:station:0000ABCD:example-north:3","services":[
        {"iid":71,"type":"urn:miot-spec-v2:service:meter:000078EF","properties":props}]});
    let (mi, catalog, t) = fixture(&spec).await;
    let rows: Vec<_> = (1..=props.len())
        .map(|i| {
            row(
                71,
                i as u32,
                if i == 12 { json!("sample") } else { json!(1) },
            )
        })
        .collect();
    let services = report(&mi, &catalog, &t, &rows).await;
    let p = services[0]["properties"].as_array().unwrap();
    assert_eq!(p.last().unwrap()["detail"], "ReadOnly");
    assert!(p[..p.len() - 1].iter().all(|r| r.get("detail").is_none()));
    mi.transport.finish();
}

fn settings() -> Value {
    serde_json::from_str(include_str!("settings.json")).unwrap()
}

fn vendor_settings() -> Value {
    serde_json::from_str(include_str!("vendor-settings.json")).unwrap()
}

fn vendor_rows() -> [Value; 3] {
    [
        row(83, 17, json!(false)),
        row(83, 23, json!(9)),
        row(83, 27, json!(12)),
    ]
}

fn station() -> Vec<Value> {
    vec![
        row(71, 29, json!(9)),
        row(71, 37, json!(10)),
        row(71, 6, json!(true)),
        row(19, 17, json!(false)),
        row(71, 4, json!(true)),
        row(19, 4, json!(25)),
    ]
}

#[tokio::test]
async fn localized_controls_still_require_safe_distinct_labels_and_exact_domains() {
    let original: Value = serde_json::from_str(include_str!("localized-fan.json")).unwrap();
    let rows = [
        row(2, 1, json!(true)),
        row(2, 9, json!(17)),
        row(2, 7, json!(1)),
        row(11, 10, json!(9)),
        row(11, 14, json!(25)),
        row(11, 15, json!(1)),
    ];
    let (mi, catalog, t) = fixture(&original).await;
    let services = report(&mi, &catalog, &t, &rows).await;
    let fan = &services[0]["properties"];
    let panel = &services[1]["properties"];
    assert_eq!(fan[1]["hint"], "Speed");
    assert_eq!(fan[2]["hint"], "Mode");
    assert_eq!(
        panel[0]["control"]["domain"]["options"],
        json!([
            {"value":9, "label":"30°"}, {"value":3, "label":"60°"}, {"value":5, "label":"90°"}
        ])
    );
    assert_eq!(
        panel[1]["control"]["domain"],
        json!({"kind":"Range","min":25,"max":2025,"step":50})
    );
    assert_eq!(
        panel[2]["control"]["domain"],
        json!({"kind":"Range","min":1,"max":13,"step":2})
    );
    mi.transport.finish();

    for (service, field, path, bad) in [
        (0, 1, "/value-list/1/description", json!("強\u{200b}風")),
        (0, 1, "/value-list/1/value", json!(17)),
        (
            0,
            1,
            "/type",
            json!("urn:miot-spec-v2:property:fan-level:00000016:other:1"),
        ),
        (1, 0, "/value-list/1/description", json!("30°\u{202e}")),
        (1, 0, "/value-list/1/description", json!("30°\u{0301}")),
        (1, 0, "/value-list/1/description", json!("\u{3164}")),
        (1, 0, "/value-list/1/description", json!("\u{2800}")),
        (1, 1, "/description", json!("等待、密码")),
        (1, 1, "/unit", json!("ms\u{200b}")),
        (1, 1, "/unit", json!("rgb")),
        (1, 2, "/value-range/2", json!(5)),
    ] {
        let mut spec = original.clone();
        *spec["services"][service]["properties"][field]
            .pointer_mut(path)
            .unwrap() = bad.clone();
        let (mi, catalog, t) = fixture(&spec).await;
        let services = report(&mi, &catalog, &t, &rows).await;
        assert!(
            services[service]["properties"][field]
                .get("control")
                .is_none(),
            "{path} {bad}"
        );
        mi.transport.finish();
    }
}

#[tokio::test]
async fn settings_preflight_only_the_exact_target_and_peers_then_consume_the_view() {
    for (siid, piid, value, peer) in [
        (71, 4, json!(false), Some(6)),
        (71, 29, json!(2), Some(6)),
        (71, 37, json!(13), Some(6)),
        (19, 4, json!(30), Some(17)),
        (83, 17, json!(true), None),
        (83, 23, json!(2), None),
        (83, 27, json!(35), None),
    ] {
        let mut spec = settings();
        spec["services"]
            .as_array_mut()
            .unwrap()
            .push(vendor_settings()["services"][0].take());
        let (mi, catalog, t) = fixture(&spec).await;
        let mut rows = station();
        rows.extend(vendor_rows());
        let services = report(&mi, &catalog, &t, &rows).await;
        let target = &services
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["siid"] == siid)
            .unwrap()["properties"];
        let p = target
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["piid"] == piid)
            .unwrap();
        assert_eq!(p["control"]["setting"], true);
        let change = request(&t, siid, p, value.clone());
        let write = |c| mi.set_property(&catalog, "ru", c, || true);
        let other = request(&t, if siid == 71 { 19 } else { 71 }, p, value.clone());
        assert!(matches!(write(&other).await, Ok(WriteResult::Stale)));
        let fresh = rows
            .iter()
            .filter(|r| {
                r["siid"] == siid && (r["piid"] == piid || peer.is_some_and(|id| r["piid"] == id))
            })
            .collect::<Vec<_>>();
        for result in [
            json!(fresh),
            json!([{"did":"d1","siid":siid,"piid":piid,"code":0}]),
            json!([row(siid, piid, value.clone())]),
        ] {
            mi.transport.append_response(response(
                200,
                &json!({"code":0,"result":result}).to_string(),
            ));
        }
        let result = serde_json::to_value(write(&change).await.unwrap()).unwrap();
        assert_eq!(result["check"]["kind"], "Matched");
        assert!(result["check"].get("ticket").is_none());
        assert!(matches!(write(&change).await, Ok(WriteResult::Stale)));
        let requests = mi.transport.finish();
        assert_eq!(requests.len(), 7);
        let keys = peer
            .into_iter()
            .chain([piid])
            .map(|id| json!({"did":"d1","siid":siid,"piid":id}))
            .collect::<Vec<_>>();
        assert_request(
            &mi,
            &requests[4],
            "/miotspec/prop/get",
            json!({"datasource":1,"params":keys}),
        );
        assert_request(
            &mi,
            &requests[5],
            "/miotspec/prop/set",
            json!({"params":[{"did":"d1","siid":siid,"piid":piid,"value":value}]}),
        );
    }
}

#[tokio::test]
async fn setting_requires_a_complete_stable_report() {
    for fresh in [
        vec![row(19, 4, json!(25))],
        vec![row(19, 4, json!(25)), row(19, 17, json!(true))],
        vec![row(19, 4, json!(35)), row(19, 17, json!(false))],
        vec![row(19, 4, json!(25)), row(19, 4, json!(25))],
        vec![row(19, 4, json!(25)), row(71, 17, json!(false))],
    ] {
        let (mi, catalog, t) = fixture(&settings()).await;
        let services = report(&mi, &catalog, &t, &station()).await;
        let change = request(&t, 19, &services[0]["properties"][0], json!(30));
        mi.transport
            .append_response(response(200, &json!({"code":0,"result":fresh}).to_string()));
        assert!(matches!(
            mi.set_property(&catalog, "ru", &change, || true).await,
            Ok(WriteResult::Stale)
        ));
        assert_eq!(mi.transport.finish().len(), 5);
    }
    let (mi, catalog, t) = fixture(&settings()).await;
    for mut rows in [station()[1..].to_vec(), station()] {
        if rows.len() == station().len() {
            rows.push(rows[0].clone());
        }
        let services = report(&mi, &catalog, &t, &rows).await;
        assert!(!services.to_string().contains("ticket"));
    }
    for value in [json!(25), json!(26), json!(100), json!("30"), json!(false)] {
        let services = report(&mi, &catalog, &t, &station()).await;
        let change = request(&t, 19, &services[0]["properties"][0], value);
        assert!(matches!(
            mi.set_property(&catalog, "ru", &change, || true).await,
            Ok(WriteResult::Invalid)
        ));
    }
    mi.transport.finish();
}

#[tokio::test]
async fn settings_require_unambiguous_metadata_and_valid_peers() {
    let spec = settings().to_string();
    for (from, to) in [
        ("miot-spec-v2:service", "vendor-spec:service"),
        ("miot-spec-v2:property", "vendor-spec:property"),
    ] {
        let doc: Value = serde_json::from_str(&spec.replace(from, to)).unwrap();
        let (mi, catalog, t) = fixture(&doc).await;
        assert!(!report(&mi, &catalog, &t, &station())
            .await
            .to_string()
            .contains("ticket"));
        mi.transport.finish();
    }
    for (from, to) in [
        ("on:00000006", "unlock:00000006"),
        ("on:00000006", "on:00000077"),
        ("theme:00000A20", "theme:00000A20:other:1"),
        ("theme:00000A20", "theme:00000008"),
        ("theme:00000A20", "chime:00000A20"),
        ("theme:00000A20", "theme:00000A19"),
        ("亮", "暗\u{202e}"),
    ] {
        let (mi, catalog, t) =
            fixture(&serde_json::from_str(&spec.replace(from, to)).unwrap()).await;
        let services = report(&mi, &catalog, &t, &station()).await;
        assert!(services[1]["properties"][1].get("control").is_none());
        mi.transport.finish();
    }
}

#[tokio::test]
async fn sensitive_joined_and_localized_captions_are_neither_presented_nor_granted() {
    for label in [
        "UserID",
        "DeviceID",
        "Passwd",
        "用户ID",
        "用户密码",
        "MAC地址",
        "设备ID",
        "SSID名称",
        "序列号",
        "手机号",
        "账号",
        "PinCode",
    ] {
        let mut spec = settings();
        spec["services"][1]["properties"][1]["description"] = json!(label);
        let (mi, catalog, t) = fixture(&spec).await;
        let services = report(&mi, &catalog, &t, &station()).await;
        let p = &services[1]["properties"][1];
        assert!(p.get("detail").is_none() && p.get("control").is_none());
        assert!(services[1]["properties"][0].get("control").is_some());
        mi.transport.finish();
    }
}

#[tokio::test]
async fn same_setting_in_two_named_panels_uses_only_its_own_power() {
    let mut spec = settings();
    let mut left = spec["services"][1].clone();
    left["properties"]
        .as_array_mut()
        .unwrap()
        .retain(|p| p["iid"] == 4 || p["iid"] == 6);
    left["description"] = json!("Left panel");
    let mut right = left.clone();
    right["iid"] = json!(52);
    right["description"] = json!("Right panel");
    spec["services"] = json!([left, right]);
    let rows = [
        row(52, 6, json!(true)),
        row(71, 4, json!(false)),
        row(71, 6, json!(false)),
        row(52, 4, json!(false)),
    ];
    let (mi, catalog, t) = fixture(&spec).await;
    let services = report(&mi, &catalog, &t, &rows).await;
    assert!(services[0]["properties"][0].get("control").is_none());
    let field = &services[1]["properties"][0];
    assert_eq!(field["control"]["setting"], true);
    let write = |c| mi.set_property(&catalog, "ru", c, || true);
    let wrong = request(&t, 71, field, json!(true));
    assert!(matches!(write(&wrong).await, Ok(WriteResult::Stale)));
    let change = request(&t, 52, field, json!(true));
    for result in [
        json!([rows[3], rows[0]]),
        json!([{"did":"d1","siid":52,"piid":4,"code":0}]),
        json!([row(52, 4, json!(true))]),
    ] {
        mi.transport.append_response(response(
            200,
            &json!({"code":0,"result":result}).to_string(),
        ));
    }
    let result = serde_json::to_value(write(&change).await.unwrap()).unwrap();
    assert_eq!(result["check"]["kind"], "Matched");
    assert!(matches!(write(&change).await, Ok(WriteResult::Stale)));
    let sent = mi.transport.finish();
    assert_eq!(sent.len(), 7);
    assert_request(
        &mi,
        &sent[5],
        "/miotspec/prop/set",
        json!({"params":[{"did":"d1","siid":52,"piid":4,"value":true}]}),
    );
    spec["services"][1]["description"] = json!(" LEFT  PANEL ");
    let (mi, catalog, t) = fixture(&spec).await;
    let services = report(&mi, &catalog, &t, &rows).await;
    assert!(services[0]["properties"][0].get("control").is_none());
    assert_eq!(services[1]["properties"][0]["control"]["setting"], true);
    mi.transport.finish();
}

#[tokio::test]
async fn specialized_service_does_not_claim_unrelated_settings() {
    let mut spec = humidifier();
    spec["services"][0]["properties"]
        .as_array_mut()
        .unwrap()
        .push(settings()["services"][1]["properties"][0].clone());
    let mut rows = reports();
    rows.push(row(6, 4, json!(false)));
    let (mi, catalog, t) = fixture(&spec).await;
    let services = report(&mi, &catalog, &t, &rows).await;
    let main = &services[0]["properties"];
    assert_eq!(main[3]["control"]["setting"], true);
    assert!(main[1]["control"]["setting"].is_null());
    let change = request(&t, 6, &main[3], json!(true));
    mi.transport.append_response(response(
        200,
        &json!({"code":0,"result":[row(6,9,json!(false)),row(6,4,json!(false))]}).to_string(),
    ));
    assert!(matches!(
        mi.set_property(&catalog, "ru", &change, || true).await,
        Ok(WriteResult::Stale)
    ));
    assert_eq!(mi.transport.finish().len(), 5);

    // The power declaration still matters even when omitted from the report.
    for duplicate in [false, true] {
        let mut spec = spec.clone();
        let fields = spec["services"][0]["properties"].as_array_mut().unwrap();
        let mut power = fields[0].clone();
        power["access"] = json!(["notify"]);
        if duplicate {
            power["iid"] = json!(25);
            power["description"] = json!("Other");
            fields.push(power);
        } else {
            fields[0] = power;
        }
        let (mi, catalog, t) = fixture(&spec).await;
        let mut rows = rows.clone();
        rows.retain(|r| duplicate || r["siid"] != 6 || r["piid"] != 9);
        let services = report(&mi, &catalog, &t, &rows).await;
        let chime = services[0]["properties"]
            .as_array()
            .unwrap()
            .last()
            .unwrap();
        assert_eq!(chime["piid"], 4);
        assert!(chime.get("control").is_none());
        mi.transport.finish();
    }
}

#[tokio::test]
async fn only_a_keyed_property_error_can_leave_unrelated_settings_writable() {
    let (mi, catalog, t) = fixture(&settings()).await;
    let mut rows = station();
    let failed = json!({"did":"d1","siid":71,"piid":29,"code":-704220043});
    for bad in [
        Value::Null,
        rows[1].clone(),
        row(71, 29, json!("9")),
        json!({"did":"d1","siid":71,"piid":29,"code":-704042011}),
        json!({"did":"other","siid":71,"piid":29,"code":-704220043}),
        json!({"did":"d1","siid":71,"piid":99,"code":-704220043}),
        json!({"did":"d1","siid":71,"piid":29,"code":"-704220043"}),
        json!({"did":"d1","siid":71,"piid":29,"code":-704220043,"error":true}),
        json!({"did":"d1","siid":71,"piid":29,"code":-704220043,"value":9}),
        json!({"did":"d1","siid":71,"piid":29,"code":-9999}),
    ] {
        rows[0] = bad;
        let view = report(&mi, &catalog, &t, &rows).await;
        assert!(!view.to_string().contains("ticket"), "{view}");
    }
    for i in [2, 4] {
        let mut rows = station();
        rows[i] = json!({"did":"d1","siid":71,"piid":rows[i]["piid"],"code":-4003});
        let view = report(&mi, &catalog, &t, &rows).await;
        assert!(view[1]["properties"][0].get("control").is_none());
        assert_eq!(view[0]["properties"][0]["control"]["setting"], true);
    }
    rows[0] = json!({"did":"d1","siid":71,"piid":29,"code":-4004});
    let partial = report(&mi, &catalog, &t, &rows).await;
    assert_eq!(partial[0]["properties"][0]["control"]["setting"], true);
    assert_eq!(partial[1]["properties"][1]["state"]["kind"], "Unavailable");
    rows[0] = failed;
    let view = report(&mi, &catalog, &t, &rows).await;
    let props = &view[1]["properties"];
    assert!(props[1].get("control").is_none());
    let change = request(&t, 71, &props[0], json!(false));
    for result in [
        json!([rows[4], rows[2]]),
        json!([{"did":"d1","siid":71,"piid":4,"code":0}]),
        json!([row(71, 4, json!(false))]),
    ] {
        mi.transport.append_response(response(
            200,
            &json!({"code":0,"result":result}).to_string(),
        ));
    }
    let write = || mi.set_property(&catalog, "ru", &change, || true);
    let result = serde_json::to_value(write().await.unwrap()).unwrap();
    assert_eq!(result["check"]["kind"], "Matched");
    assert!(result["check"].get("ticket").is_none());
    assert!(matches!(write().await, Ok(WriteResult::Stale)));
    let requests = mi.transport.finish();
    assert_request(
        &mi,
        &requests[requests.len() - 2],
        "/miotspec/prop/set",
        json!({"params":[{"did":"d1","siid":71,"piid":4,"value":false}]}),
    );
}

#[tokio::test]
async fn full_width_unitless_codes_remain_readable_without_a_slider() {
    for (unit, max, step, allowed) in [
        (None, u32::MAX, 1, false),
        (Some("none"), u32::MAX, 1, false),
        (Some("none"), u32::MAX - 1, 1, true),
        (None, u32::MAX, 5, true),
        (Some("seconds"), u32::MAX, 1, true),
    ] {
        let mut spec = settings();
        let p = &mut spec["services"][1]["properties"][2];
        p["format"] = json!("uint32");
        p["unit"] = json!(unit);
        p["value-range"] = json!([0, max, step]);
        let (mi, catalog, t) = fixture(&spec).await;
        let services = report(&mi, &catalog, &t, &station()).await;
        let row = &services[1]["properties"][2];
        assert_eq!(row["state"]["value"], 10);
        assert_eq!(row.get("control").is_some(), allowed);
        mi.transport.finish();
    }
}

#[tokio::test]
async fn matched_dimming_retires_generic_and_action_tickets_but_allows_another_dim() {
    use crate::miot::Invocation;
    let mut spec = super::actions::fixture();
    spec["services"].as_array_mut().unwrap().push(json!({
        "iid":71,"type":"urn:miot-spec-v2:service:palette:00007F91",
        "properties":[settings()["services"][1]["properties"][0]]
    }));
    let (mi, catalog, t) = fixture(&spec).await;
    let mut rows: Value = serde_json::from_str(RESULT).unwrap();
    let rows = rows["result"].as_array_mut().unwrap();
    rows.push(row(71, 4, json!(false)));
    let view = report(&mi, &catalog, &t, rows).await;
    let setting = request(&t, 71, &view[2]["properties"][0], json!(true));
    let light = &view[0];
    assert_eq!(light["actions"][0]["aiid"], 6);
    let action = Invocation {
        target: t.clone(),
        siid: 2,
        aiid: 6,
        ticket: light["actions"][0]["ticket"].as_str().unwrap().into(),
        inputs: serde_json::from_value(json!([{"piid":3,"value":45},{"piid":2,"value":3}]))
            .unwrap(),
    };
    let mut dim = request(&t, 2, &light["properties"][1], json!(40));
    for value in [40, 60] {
        let write = |c| mi.set_property(&catalog, "ru", c, || true);
        dim.value = json!(value);
        for result in [
            json!([{"did":"d1","siid":2,"piid":3,"code":0}]),
            json!([row(2, 3, json!(value))]),
        ] {
            mi.transport.append_response(response(
                200,
                &json!({"code":0,"result":result}).to_string(),
            ));
        }
        let result = serde_json::to_value(write(&dim).await.unwrap()).unwrap();
        assert_eq!(result["check"]["kind"], "Matched");
        assert!(matches!(write(&dim).await, Ok(WriteResult::Stale)));
        assert!(matches!(write(&setting).await, Ok(WriteResult::Stale)));
        let outcome = mi
            .invoke_action(&catalog, "ru", &action, || true)
            .await
            .unwrap();
        assert_eq!(serde_json::to_value(outcome).unwrap()["kind"], "Stale");
        dim.ticket = result["check"]["ticket"].as_str().unwrap().into();
    }
    assert_eq!(mi.transport.finish().len(), 8);
}

fn extended_station() -> Value {
    let mut spec = settings();
    spec["type"] = json!("urn:miot-spec-v2:device:station:0000ABCD:example-north:3:0000C808");
    let service = &mut spec["services"][1];
    service["type"] = json!("urn:miot-spec-v2:service:palette:00007F91:example-north:2:0000C808");
    for p in service["properties"].as_array_mut().unwrap() {
        p["type"] = json!(format!("{}:example-north:1", p["type"].as_str().unwrap()));
    }
    spec
}

#[tokio::test]
async fn omitted_property_extension_needs_an_exact_pin_and_matching_owners() {
    let doc = extended_station();
    let (mi, catalog, t) = fixture(&doc).await;
    let services = report(&mi, &catalog, &t, &station()).await;
    let p = &services[1]["properties"][1];
    assert_eq!(p["detail"], "Choice");
    assert_eq!(p["control"]["setting"], true);
    let change = request(&t, 71, p, json!(2));
    // Power has the same omission. It must still be true at preflight.
    let fresh = [row(71, 6, json!(false)), row(71, 29, json!(9))];
    mi.transport
        .append_response(response(200, &json!({"code":0,"result":fresh}).to_string()));
    assert!(matches!(
        mi.set_property(&catalog, "ru", &change, || true).await,
        Ok(WriteResult::Stale)
    ));
    assert_eq!(mi.transport.finish().len(), 5);

    let (mi, catalog, t) = appliance(&doc, false).await;
    let services = report(&mi, &catalog, &t, &station()).await;
    let p = &services[1]["properties"][1];
    assert_eq!(p["piid"], 29);
    assert!(p.get("detail").is_none() && p.get("control").is_none());
    mi.transport.finish();

    for (from, to) in [
        (
            "theme:00000A20:example-north:1",
            "theme:00000A20:example-north:1:0000C809",
        ),
        ("theme:00000A20:example-north:1", "theme:00000A20"),
        ("theme:00000A20:example-north", "theme:00000A20:other"),
        ("miot-spec-v2:property:theme", "vendor-spec:property:theme"),
        ("palette:00007F91:example-north", "palette:00007F91:other"),
        ("2:0000C808", "2:0000C809"),
        (
            "on:00000006:example-north:1",
            "on:00000006:example-north:1:0000C809",
        ),
        ("on:00000006:example-north", "on:00000006:other"),
    ] {
        let mutated: Value = serde_json::from_str(&doc.to_string().replace(from, to)).unwrap();
        assert_ne!(doc, mutated);
        let (mi, catalog, t) = fixture(&mutated).await;
        let services = report(&mi, &catalog, &t, &station()).await;
        assert!(
            services[1]["properties"][1].get("control").is_none(),
            "{to}"
        );
        mi.transport.finish();
    }
    let mut reverse = doc;
    reverse["services"][1]["type"] =
        json!("urn:miot-spec-v2:service:palette:00007F91:example-north:2");
    reverse["services"][1]["properties"][1]["type"] =
        json!("urn:miot-spec-v2:property:theme:00000A20:example-north:1:0000C808");
    let (mi, catalog, t) = fixture(&reverse).await;
    let services = report(&mi, &catalog, &t, &station()).await;
    let p = &services[1]["properties"][1];
    assert!(p.get("detail").is_none() && p.get("control").is_none());
    mi.transport.finish();
}

#[tokio::test]
async fn omitted_extension_does_not_turn_an_opaque_word_into_a_slider() {
    for (unit, max, allowed) in [
        ("none", u32::MAX, false),
        ("none", 97, true),
        ("minutes", u32::MAX, true),
    ] {
        let mut spec = extended_station();
        let p = &mut spec["services"][1]["properties"][2];
        p["format"] = json!("uint32");
        p["unit"] = json!(unit);
        p["value-range"] = json!([0, max, 1]);
        let (mi, catalog, t) = fixture(&spec).await;
        let services = report(&mi, &catalog, &t, &station()).await;
        assert_eq!(
            services[1]["properties"][2]["control"]["setting"] == true,
            allowed
        );
        mi.transport.finish();
    }
}

#[tokio::test]
async fn omitted_extension_never_repairs_a_specialized_power_denial() {
    for (device, service) in [
        ("switch:0000A003", "switch:0000780C"),
        ("light:0000A001", "light:00007802"),
    ] {
        let mut spec = extended_station();
        spec["type"] = json!(format!(
            "urn:miot-spec-v2:device:{device}:example-north:3:0000C808"
        ));
        spec["services"][1]["type"] = json!(format!(
            "urn:miot-spec-v2:service:{service}:example-north:1:0000C808"
        ));
        spec["services"][1]["properties"][3]["access"] = json!(["read", "write"]);
        let (mi, catalog, t) = fixture(&spec).await;
        let services = report(&mi, &catalog, &t, &station()).await;
        let fields = services[1]["properties"].as_array().unwrap();
        assert_eq!(fields.len(), 4);
        assert!(fields.iter().all(|p| p.get("control").is_none()));
        mi.transport.finish();
    }
}

fn single_mode() -> Value {
    let mut doc = settings();
    doc["services"][1]["properties"][0] = json!({
        "iid":43, "type":"urn:miot-spec-v2:property:mode:00000008",
        "format":"uint8","access":["read","write"],
        "value-list":[{"value":7,"description":"自动"}]
    });
    doc
}

#[tokio::test]
async fn power_does_not_require_unmute_or_a_known_mode() {
    let mut spec = single_mode();
    let props = spec["services"][1]["properties"].as_array_mut().unwrap();
    let power = props.iter_mut().find(|p| p["iid"] == 6).unwrap();
    power["access"] = json!(["read", "write"]);
    let mut values = station();
    values[4] = row(71, 43, json!(99));
    let (mi, catalog, t) = fixture(&spec).await;
    let services = report(&mi, &catalog, &t, &values).await;
    let fields = services[1]["properties"].as_array().unwrap();
    let on = fields.iter().find(|p| p["piid"] == 6).unwrap();
    assert_eq!(on["control"]["setting"], true, "{services}");
    assert!(fields[1].get("control").is_none());
    mi.transport.finish();
}

#[tokio::test]
async fn singleton_mode_is_read_evidence_only_and_must_still_match() {
    let mut rows = station();
    rows[4] = row(71, 43, json!(7));
    for mode in [
        row(71, 43, json!(0)),
        json!({"did":"d1","siid":71,"piid":43,"code":-704220043}),
        row(71, 43, json!(7)),
    ] {
        let matched = mode["value"] == 7;
        let (mi, catalog, t) = fixture(&single_mode()).await;
        let services = report(&mi, &catalog, &t, &rows).await;
        let fields = &services[1]["properties"];
        assert_eq!(fields[0]["piid"], 43);
        assert!(fields[0].get("control").is_none());
        let change = request(&t, 71, &fields[1], json!(2));
        let fresh = [row(71, 29, json!(9)), mode, row(71, 6, json!(true))];
        let reply = |result: Value| {
            mi.transport.append_response(response(
                200,
                &json!({"code":0,"result":result}).to_string(),
            ))
        };
        reply(json!(fresh));
        if matched {
            reply(json!([{"did":"d1","siid":71,"piid":29,"code":0}]));
            reply(json!([row(71, 29, json!(2))]));
        }
        let write = || mi.set_property(&catalog, "ru", &change, || true);
        let result = serde_json::to_value(write().await.unwrap()).unwrap();
        assert!(matches!(write().await, Ok(WriteResult::Stale)));
        let sent = mi.transport.finish();
        if matched {
            assert_eq!(result["check"]["kind"], "Matched");
            assert_eq!(sent.len(), 7);
            assert_request(
                &mi,
                &sent[5],
                "/miotspec/prop/set",
                json!({"params":[{"did":"d1","siid":71,"piid":29,"value":2}]}),
            );
        } else {
            assert_eq!(result["kind"], "Stale");
            assert_eq!(sent.len(), 5);
        }
        let keys = [6, 43, 29].map(|piid| json!({"did":"d1","siid":71,"piid":piid}));
        assert_request(
            &mi,
            &sent[4],
            "/miotspec/prop/get",
            json!({"datasource":1,"params":keys}),
        );
    }
}

#[tokio::test]
async fn singleton_mode_needs_a_unique_readable_typed_value() {
    let doc = single_mode();
    let mut rows = station();
    rows[4] = row(71, 43, json!(7));
    for (field, bad) in [
        ("access", json!(["write"])),
        ("format", json!("float")),
        ("unit", json!("minutes")),
        ("type", json!("urn:vendor-spec:property:mode:00000008")),
        (
            "type",
            json!("urn:miot-spec-v2:property:mode:00000008:other:1"),
        ),
        ("type", json!("urn:miot-spec-v2:property:profile:00000008")),
        ("value-list", json!([{"value":7,"description":"  "}])),
        (
            "value-list",
            json!([{"value":7,"description":"Auto"},{"value":7,"description":"Other"}]),
        ),
        ("value-list", json!([{"value":8,"description":"Auto"}])),
    ] {
        let mut spec = doc.clone();
        spec["services"][1]["properties"][0][field] = bad;
        let (mi, catalog, t) = fixture(&spec).await;
        let services = report(&mi, &catalog, &t, &rows).await;
        let target = services[1]["properties"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["piid"] == 29)
            .unwrap();
        assert!(target.get("control").is_none(), "{field}");
        mi.transport.finish();
    }
    let (mi, catalog, t) = fixture(&doc).await;
    // A keyed failure can spare an unrelated speaker but never the
    // adjustment that depends on the unavailable singleton.
    rows[4] = json!({"did":"d1","siid":71,"piid":43,"code":-704220043});
    let services = report(&mi, &catalog, &t, &rows).await;
    assert!(services[1]["properties"][1].get("control").is_none());
    assert_eq!(services[0]["properties"][0]["control"]["setting"], true);
    rows.remove(4);
    let services = report(&mi, &catalog, &t, &rows).await;
    assert!(services[1]["properties"][1].get("control").is_none());
    mi.transport.finish();
}

// Unknown manufacturer, unrelated numeric namespace, explicit service and field labels.
fn vendor_station() -> Value {
    json!({"type":"urn:miot-spec-v2:device:station:0000ABCD:example-north:3","services":[
        {"iid":1,"type":"urn:miot-spec-v2:service:device-information:00007801"},
        {"iid":83,"type":"urn:upstream-spec:service:panel:00007801:example-north:1",
         "description":"Status panel","properties":[
          {"iid":17,"type":"urn:upstream-spec:property:quiet:00000006:example-north:2",
           "access":["read","write"],"description":"静音提示","format":"bool"}]}
    ]})
}

#[tokio::test]
async fn published_numeric_domains_preserve_codes_grids_and_color_endpoints() {
    let mut doc = settings();
    let cases = [
        (
            json!({"format":"int16","value-list":[{"value":-2,"description":"User"},{"value":1,"description":"User"},{"value":0}]}),
            json!(-2.0),
            "Choice",
            json!(-2),
        ),
        (
            json!({"format":"int16","value-range":[-5,5,1]}),
            json!(-2),
            "Range",
            json!(-2),
        ),
        (
            json!({"format":"float","unit":"celsius","value-range":[10,30,0.1]}),
            json!(23.4_f32 as f64),
            "Range",
            json!(23.4),
        ),
        (
            json!({"format":"uint32","unit":"rgb","value-range":[0,16777215,1]}),
            json!(0),
            "Rgb",
            json!(0),
        ),
    ];
    for (patch, value, kind, expected) in cases {
        let mut p = settings()["services"][1]["properties"][1].take();
        p.as_object_mut().unwrap().remove("value-list");
        p.as_object_mut()
            .unwrap()
            .extend(patch.as_object().unwrap().clone());
        doc["services"][1]["properties"][1] = p;
        let mut rows = station();
        rows[0] = row(71, 29, value);
        let (mi, catalog, t) = fixture(&doc).await;
        let s = report(&mi, &catalog, &t, &rows).await;
        let field = &s[1]["properties"][1];
        let domain = &field["control"]["domain"];
        assert_eq!(field["state"]["value"], expected, "{field}");
        assert_eq!(domain["kind"], kind, "{field}");
        if kind == "Choice" {
            assert_eq!(domain["options"][0]["label"], "User (-2)");
            assert_eq!(domain["options"][2]["label"], "Code 0");
        }
        if kind == "Rgb" {
            assert_eq!(domain["allowBlack"], true);
        }
        mi.transport.finish();
    }
}

#[tokio::test]
async fn vendor_power_can_prove_a_peer_only_in_its_own_namespace() {
    for (namespace, on) in [
        ("upstream-spec", true),
        ("other-spec", true),
        ("upstream-spec", false),
    ] {
        let mut doc = vendor_settings();
        doc["services"][0]["properties"]
            .as_array_mut()
            .unwrap()
            .push(json!({
                "iid":31,"type":format!("urn:{namespace}:property:on:00000001:example-north:1"),
                "format":"bool","access":["read"]
            }));
        let (mi, catalog, t) = fixture(&doc).await;
        let mut rows = vendor_rows().to_vec();
        rows.push(row(83, 31, json!(on)));
        let result = report(&mi, &catalog, &t, &rows).await;
        assert_eq!(
            result[0]["properties"][0].get("control").is_some(),
            namespace == "upstream-spec" && on,
            "{result}"
        );
        mi.transport.finish();
    }
}

#[tokio::test]
async fn vendor_setting_requires_valid_captions_identity_and_state() {
    let original = vendor_station();
    let declaration = &original["services"][1]["properties"][0];
    for (field, bad) in [
        ("description", json!("Quiet\u{200b}")),
        ("description", json!("Serial number")),
        ("description", json!("用户ID")),
        (
            "type",
            json!("urn:other-spec:property:quiet:00000006:example-north:2"),
        ),
        (
            "type",
            json!("urn:upstream-spec:property:quiet:00000006:example-west:2"),
        ),
        ("type", json!("urn:upstream-spec:property:quiet:00000006")),
        (
            "type",
            json!("urn:upstream-spec:property:quiet:00000006:example-north:2:ABC"),
        ),
        (
            "type",
            json!("urn:upstream-spec:property:on:00000006:example-north:2"),
        ),
        (
            "type",
            json!("urn:upstream-spec:property:brightness:0000000D:example-north:2"),
        ),
        ("access", json!(["read", "notify"])),
        ("access", json!(["read", "write", "write"])),
        ("unit", json!("percentage")),
    ] {
        let mut spec = original.clone();
        spec["services"][1]["properties"][0][field] = bad;
        let (mi, catalog, t) = fixture(&spec).await;
        let services = report(&mi, &catalog, &t, &[row(83, 17, json!(true))]).await;
        assert!(!services.to_string().contains("ticket"), "{field}");
        mi.transport.finish();
    }
    for case in [
        "service", "name", "code", "label", "fallback", "mode", "power", "off_grid", "opaque",
        "type",
    ] {
        let mut spec = original.clone();
        let service = &mut spec["services"][1];
        let mut other = declaration.clone();
        other["iid"] = json!(18);
        other["access"] = json!(["notify"]);
        other["description"] = json!("Companion");
        let mut current = json!(true);
        match case {
            "service" => service["description"] = json!("User account"),

            "off_grid" | "opaque" => {
                let field = &mut service["properties"][0];
                current = json!(0);
                field["format"] = json!("uint32");
                field["value-range"] = json!([0, 31, 4]);
                if case == "opaque" {
                    field["value-range"] = json!([0, 4294967295_u32, 1]);
                }
            }
            "type" => current = json!(1),
            _ => {
                let (name, code) = match case {
                    "mode" => ("mode", "00000008"),
                    "power" => ("on", "00000006"),
                    "code" => ("different", "00000006"),
                    "name" => ("quiet", "00000005"),
                    "fallback" => {
                        service["properties"][0]["description"] = json!("");
                        other["description"] = json!("Quiet");
                        ("different", "00000005")
                    }
                    _ => {
                        other["description"] = json!("静音提示");
                        ("different", "00000005")
                    }
                };
                other["type"] = json!(format!(
                    "urn:upstream-spec:property:{name}:{code}:example-north:1"
                ));
                service["properties"].as_array_mut().unwrap().push(other);
            }
        }
        let (mi, catalog, t) = fixture(&spec).await;
        let services = report(&mi, &catalog, &t, &[row(83, 17, current)]).await;
        assert_eq!(
            services.to_string().contains("ticket"),
            matches!(case, "label" | "fallback"),
            "{case}"
        );
        mi.transport.finish();
    }
}

#[tokio::test]
async fn vendor_whole_words_need_a_scale_but_bounded_numbers_do_not() {
    for (min, max, unit, writable) in [
        (1, u32::MAX, "none", false),
        (0, u32::MAX, "seconds", true),
        (1, u32::MAX, "seconds", true),
        (1, 36000, "none", true),
    ] {
        let mut spec = vendor_station();
        let p = &mut spec["services"][1]["properties"][0];
        p["format"] = json!("uint32");
        p["unit"] = json!(unit);
        p["value-range"] = json!([min, max, 1]);
        let (mi, catalog, t) = fixture(&spec).await;
        let services = report(&mi, &catalog, &t, &[row(83, 17, json!(1))]).await;
        let field = &services[0]["properties"][0];
        assert_eq!(field["state"]["value"], 1);
        assert_eq!(field["control"]["ticket"].is_string(), writable);
        mi.transport.finish();
    }
}

#[tokio::test]
async fn vendor_setting_rechecks_ticket_session_and_exact_current_value() {
    for case in [
        "session",
        "changed",
        "foreign",
        "duplicate",
        "noop",
        "domain",
    ] {
        let (mi, catalog, t) = fixture(&vendor_station()).await;
        let services = report(&mi, &catalog, &t, &[row(83, 17, json!(true))]).await;
        let p = &services[0]["properties"][0];
        assert_eq!(p["control"]["setting"], true);
        assert_eq!(p["control"]["vendor"], true);
        assert!(p.get("hint").is_none_or(Value::is_null));
        let value = match case {
            "noop" => json!(true),
            "domain" => json!(0),
            _ => json!(false),
        };
        let change = request(&t, 83, p, value);
        let wrong = request(&t, 84, p, json!(false));
        assert!(matches!(
            mi.set_property(&catalog, "ru", &wrong, || true).await,
            Ok(WriteResult::Stale)
        ));
        let fresh = match case {
            "changed" => vec![row(83, 17, json!(false))],
            "foreign" => vec![row(83, 18, json!(true))],
            "duplicate" => vec![row(83, 17, json!(true)); 2],
            _ => vec![],
        };
        if !fresh.is_empty() {
            mi.transport
                .append_response(response(200, &json!({"code":0,"result":fresh}).to_string()));
        }
        let result = mi
            .set_property(&catalog, "ru", &change, || case != "session")
            .await
            .unwrap();
        if matches!(case, "noop" | "domain") {
            assert!(matches!(result, WriteResult::Invalid));
        } else {
            assert!(matches!(result, WriteResult::Stale));
        }
        assert!(matches!(
            mi.set_property(&catalog, "ru", &change, || true).await,
            Ok(WriteResult::Stale)
        ));
        assert_eq!(
            mi.transport.finish().len(),
            4 + usize::from(!fresh.is_empty())
        );
    }
}

#[tokio::test]
async fn fallback_names_preserve_vendor_targets_and_domains() {
    let rows = vendor_rows();
    let mut spec = vendor_settings();
    let (mi, catalog, t) = fixture(&spec).await;
    let fallback = report(&mi, &catalog, &t, &rows).await;
    mi.transport.finish();
    assert_eq!(fallback[0]["label"], "status panel");
    assert_eq!(fallback[0]["properties"][0]["label"], "quiet alert");

    let service = &mut spec["services"][0];
    service["description"] = json!("Display");
    service["properties"][0]["description"] = json!("Sound");
    service["properties"][1]["description"] = json!("Theme");
    service["properties"][2]["description"] = json!("Timeout");
    let (mi, catalog, t) = fixture(&spec).await;
    let named = report(&mi, &catalog, &t, &rows).await;
    mi.transport.finish();
    assert_eq!(named[0]["label"], "Display");
    assert_eq!(named[0]["properties"][0]["label"], "Sound");
    assert_eq!(named[0]["siid"], fallback[0]["siid"]);
    for i in 0..3 {
        let a = &fallback[0]["properties"][i];
        let b = &named[0]["properties"][i];
        assert_eq!(a["piid"], b["piid"]);
        assert!(a["control"]["ticket"].is_string() && b["control"]["ticket"].is_string());
        assert_eq!(a["control"]["domain"], b["control"]["domain"]);
    }
}

#[tokio::test]
async fn vendor_settings_share_a_service_without_adopting_roles_or_actions() {
    let mut spec = vendor_settings();
    let s = &mut spec["services"][0];
    s["properties"].as_array_mut().unwrap().push(
        json!({"iid":33,"type":"urn:upstream-spec:property:message:00000041:example-north:2",
            "description":"message","format":"string","access":["read","write"]}),
    );
    s["actions"] = json!([{"iid":1,"type":"urn:upstream-spec:action:example:00002801:example-north:1","description":"Example","in":[],"out":[]}]);
    let (mi, catalog, t) = fixture(&spec).await;
    let services = report(
        &mi,
        &catalog,
        &t,
        &[
            row(83, 27, json!(12)),
            row(83, 23, json!(9)),
            row(83, 17, json!(false)),
            row(83, 33, json!("sample")),
        ],
    )
    .await;
    let fields = services[0]["properties"].as_array().unwrap();
    assert_eq!(fields.len(), 4);
    for p in fields {
        let kind = match p["piid"].as_u64().unwrap() {
            17 => "Toggle",
            23 => "Choice",
            27 => "Range",
            33 => {
                assert!(p.get("control").is_none());
                continue;
            }
            _ => unreachable!(),
        };
        assert_eq!(p["control"]["domain"]["kind"], kind);
        assert_eq!(p["control"]["vendor"], true);
        assert!(p.get("hint").is_none_or(Value::is_null));
    }
    assert!(services[0]
        .get("actions")
        .is_none_or(|v| v.as_array().unwrap().is_empty()));
    mi.transport.finish();
}

#[tokio::test]
async fn key_mode_exempts_only_the_exact_button_enum_from_key_privacy() {
    // 090615.switch.akps2 16.1
    let original = json!({"type":"urn:miot-spec-v2:device:switch:0000A003:090615-akps2:1:0000C809",
        "services":[{"iid":16,"type":"urn:090615-spec:service:other:00007803:090615-akps2:1",
        "description":"other","properties":[{"iid":1,"type":"urn:090615-spec:property:key-mode:00000001:090615-akps2:1",
        "description":"key-mode","format":"uint8","unit":"none","access":["read","write","notify"],
        "value-list":[{"value":0,"description":"Standard Mode"},{"value":1,"description":"High Speed Mode"}]}]}]});
    for (path, replacement) in [
        ("/description", json!("other")),
        ("/description", json!("Access key")),
        ("/properties/0/description", json!("Secret key mode")),
        (
            "/properties/0/type",
            json!("urn:090615-spec:property:api-key-mode:00000001:090615-akps2:1"),
        ),
        ("/properties/0/value-list/1/description", json!("Key")),
        ("/properties/0/unit", json!("seconds")),
        ("/properties/0/value-list", json!([])),
    ] {
        let mut spec = original.clone();
        *spec["services"][0].pointer_mut(path).unwrap() = replacement.clone();
        if replacement == json!([]) {
            spec["services"][0]["properties"][0]["value-range"] = json!([0, 255, 1]);
        }
        let (mi, catalog, t) = fixture(&spec).await;
        let services = report(&mi, &catalog, &t, &[row(16, 1, json!(0))]).await;
        let p = &services[0]["properties"][0];
        if replacement == "other" || replacement == "Key" {
            assert_eq!(p["control"]["domain"]["options"][1]["value"], 1);
            assert_eq!(
                p["control"]["domain"]["options"][1]["label"],
                if replacement == "Key" {
                    "Key"
                } else {
                    "High Speed Mode"
                }
            );
        } else {
            assert!(p.get("control").is_none(), "{path}");
        }
        mi.transport.finish();
    }
}

#[tokio::test]
async fn purifier_mode_preserves_declared_labels_and_codes_on_an_unknown_model() {
    // tyzhjt.airpurifier.001 2.4 with a synthetic inventory and power peer.
    let doc = json!({"type":"urn:miot-spec-v2:device:air-purifier:0000A007:tyzhjt-001:1",
        "services":[{"iid":2,"type":"urn:miot-spec-v2:service:air-purifier:00007811:tyzhjt-001:1",
        "properties":[{"iid":1,"type":"urn:miot-spec-v2:property:on:00000006","format":"bool","access":["read"]},
        {"iid":4,"type":"urn:miot-spec-v2:property:mode:00000008:tyzhjt-001:1","format":"uint8","access":["read","write","notify"],
        "value-list":[{"value":0,"description":"自动"},{"value":1,"description":"除尘"},{"value":2,"description":"除味"},
        {"value":3,"description":"智能"},{"value":4,"description":"静音"},{"value":5,"description":"睡眠"}]}]}]});
    let (mi, catalog, t) = fixture(&doc).await;
    let rows = [row(2, 1, json!(true)), row(2, 4, json!(0))];
    let services = report(&mi, &catalog, &t, &rows).await;
    let field = &services[0]["properties"][1];
    assert_eq!(
        field["control"]["domain"]["options"][2],
        json!({"value":2,"label":"除味"})
    );
    let change = request(&t, 2, field, json!(2));
    for result in [
        json!(rows),
        json!([{"did":"d1","siid":2,"piid":4,"code":0}]),
        json!([row(2, 4, json!(2))]),
    ] {
        mi.transport.append_response(response(
            200,
            &json!({"code":0,"result":result}).to_string(),
        ));
    }
    let write = || mi.set_property(&catalog, "ru", &change, || true);
    assert_eq!(
        serde_json::to_value(write().await.unwrap()).unwrap()["check"]["kind"],
        "Matched"
    );
    assert!(matches!(write().await, Ok(WriteResult::Stale)));
    assert_request(
        &mi,
        &mi.transport.finish()[5],
        "/miotspec/prop/set",
        json!({"params":[{"did":"d1","siid":2,"piid":4,"value":2}]}),
    );
}

#[tokio::test]
async fn decimal_preflight_and_readback_compare_numbers_without_rounding_or_replay() {
    // Composite of aden.aircondition.a2 2.3, lge.fridge.fridge 8.2,
    // miot.inskil.1154 6.1 and a synthetic offset, with a shared test owner.
    let spec: Value = serde_json::from_str(include_str!("numbers.json")).unwrap();
    for (requested, fresh, actual, expected) in [
        (json!(16), json!(16.0), json!(16), "Invalid"),
        (json!(16.25), json!(16), json!(16), "Invalid"),
        (json!(31.5), json!(16), json!(16), "Invalid"),
        (json!(16.5), json!(16.5), json!(16.5), "Stale"),
        (json!(17), json!(16.0), json!(17.0), "Matched"),
        (json!(16.5), json!(16.0), json!(16.5), "Matched"),
        (json!(17), json!(16), json!(17.00001), "Different"),
    ] {
        let (mi, catalog, t) = fixture(&spec).await;
        let rows = [
            row(2, 1, json!(true)),
            row(2, 3, json!(16.0)),
            row(8, 2, json!(-23)),
            row(6, 1, json!(2)),
            row(6, 4, json!(-0.25)),
        ];
        let view = report(&mi, &catalog, &t, &rows).await;
        let field = &view[0]["properties"][1];
        assert_eq!(
            field["control"]["domain"],
            json!({"kind":"Range","min":16,"max":31,"step":0.5})
        );
        let change = request(&t, 2, field, requested.clone());
        let reply = |result: Value| {
            mi.transport.append_response(response(
                200,
                &json!({"code":0,"result":result}).to_string(),
            ))
        };
        if expected != "Invalid" {
            reply(json!([rows[0], row(2, 3, fresh)]));
        }
        let sent = matches!(expected, "Matched" | "Different");
        if sent {
            reply(json!([{"did":"d1","siid":2,"piid":3,"code":0}]));
            reply(json!([row(2, 3, actual)]));
        }
        let write = || mi.set_property(&catalog, "ru", &change, || true);
        let result = serde_json::to_value(write().await.unwrap()).unwrap();
        assert_eq!(
            if sent {
                &result["check"]["kind"]
            } else {
                &result["kind"]
            },
            expected
        );
        assert!(matches!(write().await, Ok(WriteResult::Stale)));
        let calls = mi.transport.finish();
        if sent {
            assert_eq!(calls.len(), 7);
            assert_request(
                &mi,
                &calls[5],
                "/miotspec/prop/set",
                json!({"params":[{"did":"d1","siid":2,"piid":3,"value":requested}]}),
            );
        } else {
            assert_eq!(calls.len(), if expected == "Invalid" { 4 } else { 5 });
        }
    }
}
