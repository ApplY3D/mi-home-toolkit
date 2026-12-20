// Synthetic releases and reports. Deliberately use unrelated models and IIDs.
// Compare released metadata for outlet 0000A002, switch 0000A003, humidifier
// 0000A00E and air-purifier 0000A007. No live account or device.
use super::*;
use crate::miot::{Change, WriteResult};

async fn fixture(spec: &Value) -> (Client, Catalog, ReadTarget) {
    let model = "example.appliance.north";
    let urn = spec["type"].as_str().unwrap();
    let version: u32 = urn.split(':').nth(6).unwrap().parse().unwrap();
    let index = json!({"instances":[{"model":model,"type":urn,"version":version}]});
    let mut item = device("d1", "Example", model, true);
    item["spec_type"] = json!(urn);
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
            spec_type: Some(urn.into()),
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
async fn load_power_requires_the_standard_pair_unique_channel_and_valid_identity() {
    let spec = json!({"type":"urn:miot-spec-v2:device:outlet:0000A002:example-north:2",
        "services":[channel(8,"Socket","switch:0000780C"),channel(6,"Indicator","indicator-light:00007803")]});
    let text = spec.to_string();
    for (doc, allowed) in [
        (text.clone(), true),
        (text.replace("outlet:0000A002", "heater:0000A01A"), false),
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
    assert!(view.unchanged(&fresh));
    fresh[0].siid = 99;
    assert!(!view.unchanged(&fresh));
    for (i, value) in [json!(7), json!(0), json!(46), json!(false), json!(false)]
        .into_iter()
        .enumerate()
    {
        let mut rows = reports();
        rows[i]["value"] = value;
        assert!(!view.unchanged(&decode(rows.clone()).unwrap()));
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
    assert!(!services.to_string().contains("ticket"));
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
    assert!(view
        .validate(&catalog, &request(&t, 10, unit, json!(9)))
        .is_ok());
    assert!(view.unchanged(&decode(540)));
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
        assert!(rows[0]["properties"][0].get("control").is_none());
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
    assert!(view
        .validate(&catalog, &request(&t, 6, target, json!(46)))
        .is_ok());
    assert!(!view.unchanged(&decode(Some(1))));
    assert!(!view.unchanged(&decode(None)));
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
    assert!(!services.to_string().contains("ticket"));
    let plan = catalog
        .local_plan(&mi.transport, &t, false, true)
        .await
        .unwrap();
    let fresh = plan
        .decode(&t, vec![serde_json::from_value(json!(rows)).unwrap()])
        .unwrap();
    let (local, _) = plan.issue(&catalog, &t, fresh).unwrap();
    let local = serde_json::to_value(local).unwrap();
    assert_eq!(local["services"][0], services[1]);
    assert_eq!(local["services"][1]["properties"][0], p[1]);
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
async fn panel_keeps_private_opaque_and_ambiguous_values_in_diagnostics() {
    let prop = json!({"iid":1,"type":"urn:miot-spec-v2:property:state:00000A02","format":"uint8","access":["read"],"unit":"percentage","value-range":[0,100,1]});
    let mut props = vec![];
    for patch in [
        json!({"type":"urn:vendor-spec:property:state:00000A02"}),
        json!({"type":"urn:miot-spec-v2:property:on:00000A02"}),
        json!({"type":"urn:miot-spec-v2:property:rfid-tag:00000A02"}),
        json!({"description":"Serial number"}),
        json!({"type":"urn:miot-spec-v2:property:state:00000A02:other:1"}),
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
