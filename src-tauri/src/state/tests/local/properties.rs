// A pinned fan with non-default IIDs. The transport scripts only replies,
// leaving session, inventory, catalog, packet and control validation intact.
use super::*;
use miio::miot::Change;

pub(super) const MODEL: &str = "example.fan.wifi";
const URN: &str = "urn:miot-spec-v2:device:fan:0000A005:example-fan:1";

const PEER: &str = "example.fan.peer";
const PEER_URN: &str = "urn:miot-spec-v2:device:fan:0000A005:example-peer:1";

pub(super) fn catalog(request: &HttpRequest, extra_fields: u32) -> Value {
    if request.url.ends_with("/instances") {
        return json!({"instances":[
            {"model":MODEL,"version":1,"type":URN},
            {"model":PEER,"version":1,"type":PEER_URN}
        ]});
    }
    assert!(request.url.ends_with("/instance"));
    if request.query.iter().any(|(_, value)| value == PEER_URN) {
        return json!({"type":PEER_URN,"services":[{"iid":2,"type":"urn:miot-spec-v2:service:fan:00007808:example-peer:1",
            "properties":[{"iid":1,"type":"urn:miot-spec-v2:property:on:00000006:example-peer:1","format":"bool","access":["read"]}]}]});
    }
    let mut spec = json!({"type":URN,"services":[{"iid":7,"type":"urn:miot-spec-v2:service:fan:00007808:example-fan:1",
    "properties":[
        {"iid":4,"type":"urn:miot-spec-v2:property:on:00000006:example-fan:1",
        "description":"Power","format":"bool","access":["read","write"]},
        {"iid":9,"type":"urn:miot-spec-v2:property:fan-level:00000016:example-fan:1",
        "description":"Fan Level","format":"uint8","access":["read","write"],"value-range":[1,4,1]}
    ]}]});
    let fields = spec["services"][0]["properties"].as_array_mut().unwrap();
    for i in 0..extra_fields {
        fields.push(json!({
            "iid":100+i,"type":format!("urn:example-spec:property:counter-{i}:000000AB"),
            "format":"uint8","access":["read"]
        }));
    }
    spec
}

pub(super) fn rows(speed: u32) -> Value {
    json!([{"did":DID,"siid":7,"piid":9,"code":0,"value":speed},
           {"did":DID,"siid":7,"piid":4,"code":0,"value":true}])
}

fn fan() -> ReadTarget {
    ReadTarget {
        did: DID.into(),
        model: MODEL.into(),
        spec_type: Some(URN.into()),
    }
}

fn ack(code: i32) -> Value {
    json!([{"did":DID,"siid":7,"piid":9,"code":code}])
}

impl Rig {
    async fn fan(only: bool) -> Self {
        let rig = Self::new(false).await;
        rig.home.bulb.lock().unwrap().miot = true;
        let mut item = device(DID, MODEL);
        item["spec_type"] = json!(URN);
        item["isOnline"] = json!(!only);
        rig.cloud.lock().unwrap().inventory = vec![item];
        rig.list().await;
        assert!(rig.state.set_lan_only(only));
        rig
    }
    fn script(&self, replies: impl IntoIterator<Item = Value>) {
        self.home.bulb.lock().unwrap().replies.extend(replies);
    }
    async fn status(&self) -> Value {
        serde_json::to_value(
            self.state
                .report(self.info.id, &fan(), false)
                .await
                .unwrap(),
        )
        .unwrap()
    }
    async fn speed(&self, view: &Value, speed: u32) -> Value {
        let change = Change {
            target: fan(),
            siid: 7,
            piid: 9,
            value: json!(speed),
            ticket: view["services"][0]["properties"][1]["control"]["ticket"]
                .as_str()
                .unwrap()
                .into(),
        };
        serde_json::to_value(
            self.state
                .change_property(self.info.id, &change)
                .await
                .unwrap(),
        )
        .unwrap()
    }
}

#[tokio::test(start_paused = true)]
async fn powered_down_fan_keeps_display_range_without_a_grant() {
    let rig = Rig::fan(true).await;
    let mut off = rows(1);
    off[1]["value"] = json!(false);
    rig.script([off]);
    let report = rig.status().await;
    let speed = &report["services"][0]["properties"][1];
    assert_eq!(speed["sleepDomain"]["kind"], "Range");
    assert!(speed.get("control").is_none());
}

#[tokio::test(start_paused = true)]
async fn fan_uses_published_iids_even_if_cloud_reports_offline() {
    let rig = Rig::fan(true).await;
    rig.script([rows(1), rows(1), ack(0), rows(3)]);
    let report = rig.status().await;
    assert_eq!(report["local"], "Active", "{report}");
    let properties = &report["services"][0]["properties"];
    assert_eq!(properties[0]["state"]["value"], true);
    assert_eq!(properties[1]["state"]["value"], 1);
    assert_eq!(rig.speed(&report, 5).await["kind"], "Invalid");
    let result = rig.speed(&report, 3).await;
    assert_eq!(result["check"]["kind"], "Matched");
    assert_eq!(result["view"]["local"], "Active");
    assert_eq!(
        result["view"]["services"][0]["properties"][1]["state"]["value"],
        3
    );
    assert_eq!(rig.speed(&report, 2).await["kind"], "Stale");
    let bulb = rig.home.bulb.lock().unwrap();
    assert_eq!(bulb.calls.len(), 4);
    assert_eq!(
        bulb.calls[0],
        (
            "get_properties".into(),
            json!([
                {"did":DID,"siid":7,"piid":4},{"did":DID,"siid":7,"piid":9}
            ])
        )
    );
    assert_eq!(
        bulb.calls[2],
        (
            "set_properties".into(),
            json!([{"did":DID,"siid":7,"piid":9,"value":3}])
        )
    );
    assert_eq!(rig.cloud.lock().unwrap().calls, 0);
}

#[tokio::test(start_paused = true)]
async fn missing_duplicate_foreign_or_ill_typed_properties_cannot_grant() {
    let rig = Rig::fan(false).await;
    for key in [
        "missing",
        "duplicate",
        "did",
        "code",
        "error",
        "value",
        "siid",
    ] {
        let mut bad = rows(1);
        match key {
            "missing" => {
                bad.as_array_mut().unwrap().pop();
            }
            "duplicate" => bad[1] = bad[0].clone(),
            "did" => bad[0][key] = json!("222"),
            "code" => bad[0][key] = Value::Null,
            "error" => bad[0][key] = json!(-4001),
            "value" => bad[0][key] = json!("1"),
            _ => bad[0][key] = json!(2),
        }
        rig.script([bad]);
        let view = rig.status().await;
        assert_eq!(view["local"], "Standby", "{key}: {view}");
        assert_eq!(view["kind"], "Available");
        assert!(!view.to_string().contains("local-"));
        tokio::time::advance(Duration::from_secs(60)).await;
    }
    assert_eq!(rig.home.connects(), 7);
    assert_eq!(rig.cloud.lock().unwrap().calls, 7);
}

#[tokio::test(start_paused = true)]
async fn stale_dependencies_epoch_or_catalog_prevent_delivery() {
    let rig = Rig::fan(true).await;
    let mut off = rows(1);
    off[1]["value"] = json!(false);
    rig.script([rows(1), off, rows(1), rows(1)]);
    let view = rig.status().await;
    assert_eq!(rig.speed(&view, 2).await["kind"], "Stale");
    let view = rig.status().await;
    rig.state.set_lan_only(false);
    assert_eq!(rig.speed(&view, 2).await["kind"], "Stale");
    let view = rig.status().await;
    let _ = rig.state.clear_cache().await;
    assert_eq!(rig.speed(&view, 2).await["kind"], "Stale");
    assert!(rig
        .home
        .bulb
        .lock()
        .unwrap()
        .calls
        .iter()
        .all(|(m, _)| m == "get_properties"));
    assert_eq!(rig.cloud.lock().unwrap().calls, 0);
}

#[tokio::test(start_paused = true)]
async fn no_replay_after_ambiguous_ack_and_pending_is_not_confirmation() {
    let rig = Rig::fan(false).await;
    for (reply, expected) in [
        (Value::Null, "Unknown"),
        (ack(-4002), "Rejected"),
        (ack(99), "Unknown"),
        (json!([{"did":DID,"siid":7,"piid":4,"code":0}]), "Unknown"),
        (ack(1), "Acknowledged"),
    ] {
        rig.script([rows(1), rows(1), reply]);
        if expected == "Acknowledged" {
            rig.script([rows(2)]);
        }
        let view = rig.status().await;
        let result = rig.speed(&view, 2).await;
        assert_eq!(result["kind"], expected);
        assert!(result.get("view").is_none());
        if expected == "Acknowledged" {
            assert_eq!(result["pending"], true);
        }
        assert_eq!(rig.speed(&view, 2).await["kind"], "Stale");
    }
    assert_eq!(
        rig.home
            .bulb
            .lock()
            .unwrap()
            .calls
            .iter()
            .filter(|(m, _)| m == "set_properties")
            .count(),
        5
    );
    assert_eq!(rig.cloud.lock().unwrap().calls, 0);
}

#[tokio::test(start_paused = true)]
async fn off_and_incomplete_preflight_do_not_offer_an_adjustment_on_either_route() {
    let rig = Rig::fan(false).await;
    let mut off = rows(1);
    off[1]["value"] = json!(false);
    let mut partial = off.clone();
    partial[0]["code"] = json!(-4003);
    rig.script([off, rows(2), partial]);
    let view = rig.status().await;
    assert_eq!(view["local"], "Active");
    assert!(view["services"][0]["properties"][0]
        .get("control")
        .is_some());
    assert!(view["services"][0]["properties"][1]
        .get("control")
        .is_none());
    let view = rig.status().await;
    assert_eq!(rig.speed(&view, 3).await["kind"], "Stale");
    assert_eq!(rig.cloud.lock().unwrap().calls, 0);
    assert_eq!(rig.home.bulb.lock().unwrap().calls.len(), 3);
}

#[tokio::test(start_paused = true)]
async fn different_or_missing_readback_never_reissues_a_ticket() {
    let rig = Rig::fan(false).await;
    for (reply, check) in [(rows(1), "Different"), (Value::Null, "Unavailable")] {
        rig.script([rows(1), rows(1), ack(0), reply]);
        let view = rig.status().await;
        let result = rig.speed(&view, 2).await;
        assert_eq!(result["kind"], "Acknowledged");
        assert_eq!(result["check"]["kind"], check);
        assert!(result.get("view").is_none());
        assert_eq!(rig.speed(&view, 2).await["kind"], "Stale");
    }
    assert_eq!(rig.cloud.lock().unwrap().calls, 0);
}

#[tokio::test(start_paused = true)]
async fn only_a_failed_connection_offers_a_fresh_cloud_route() {
    let rig = Rig::fan(false).await;
    rig.script([rows(1)]);
    let view = rig.status().await;
    *rig.home.reachable.lock().unwrap() = false;
    assert_eq!(rig.speed(&view, 2).await["kind"], "Unsent");
    let cloud = rig.status().await;
    assert_eq!(cloud["local"], "Cooldown");
    assert!(!cloud.to_string().contains("local-"));
    assert_eq!(rig.home.connects(), 2);
    assert_eq!(rig.cloud.lock().unwrap().calls, 1);
    assert_eq!(rig.speed(&view, 2).await["kind"], "Stale");
}

#[tokio::test(start_paused = true)]
async fn property_route_checks_the_full_did_before_asking_for_status() {
    let rig = Rig::fan(true).await;
    rig.home.bulb.lock().unwrap().miot = false;
    assert_eq!(rig.status().await["kind"], "LanOnly");
    assert_eq!(rig.home.connects(), 1);
    assert!(rig.home.bulb.lock().unwrap().calls.is_empty());
    assert_eq!(rig.cloud.lock().unwrap().calls, 0);
}

#[tokio::test(start_paused = true)]
async fn another_cards_catalog_outage_keeps_verified_lan_reads_and_preflight() {
    for only in [false, true] {
        for (model, manual) in [(PEER, true), (PEER, false), ("example.unlisted", false)] {
            let rig = Rig::fan(only).await;
            let id = rig.info.id;
            let mut peer = device("100000002", model);
            peer["spec_type"] = json!(PEER_URN);
            peer["localip"] = json!("192.168.1.21");
            rig.cloud.lock().unwrap().inventory.push(peer);
            rig.list().await;
            rig.script([
                rows(1),
                rows(1),
                ack(0),
                rows(2),
                rows(2),
                rows(2),
                ack(0),
                rows(3),
            ]);
            let before = rig.status().await;
            assert_eq!(before["local"], "Active");
            if manual {
                assert!(rig
                    .state
                    .get_spec(id, model, Some(PEER_URN), false)
                    .await
                    .unwrap()
                    .is_some());
            }
            rig.cloud.lock().unwrap().catalog_down = true;
            if manual {
                assert!(
                    rig.state
                        .get_spec(id, model, Some(PEER_URN), true)
                        .await
                        .unwrap()
                        .unwrap()
                        .stale
                );
            } else {
                let peer = ReadTarget {
                    did: "100000002".into(),
                    model: model.into(),
                    spec_type: Some(PEER_URN.into()),
                };
                let report = rig.state.report(id, &peer, true).await.unwrap();
                assert_ne!(serde_json::to_value(report).unwrap()["local"], "Active");
            }
            // The original ticket and a new one each require their own preflight.
            assert_eq!(rig.speed(&before, 2).await["check"]["kind"], "Matched");
            assert_eq!(rig.speed(&before, 2).await["kind"], "Stale");
            let after = rig.status().await;
            assert_eq!(after["local"], "Active");
            assert_eq!(rig.speed(&after, 3).await["check"]["kind"], "Matched");
            let cloud = rig.cloud.lock().unwrap();
            assert_eq!(cloud.catalog_calls, if manual { 4 } else { 3 });
            assert_eq!(cloud.calls, 0);
            let bulb = rig.home.bulb.lock().unwrap();
            assert_eq!(bulb.calls.len(), 8);
            assert_eq!(
                bulb.calls
                    .iter()
                    .filter(|(method, _)| method == "set_properties")
                    .count(),
                2
            );
        }
    }
}

#[tokio::test(start_paused = true)]
async fn failed_cloud_fallback_preserves_the_local_attempt() {
    let rig = Rig::fan(false).await;
    *rig.home.reachable.lock().unwrap() = false;
    rig.cloud.lock().unwrap().batches.push_back(Value::Null);
    assert_eq!(
        rig.status().await,
        json!({"kind":"ReadFailed","local":"Standby"})
    );
    assert_eq!(rig.calls(), 1);
    assert_eq!(rig.home.connects(), 1);
}

#[tokio::test(start_paused = true)]
async fn desktop_reports_skips_omissions_and_incomplete_cloud_batches_separately() {
    for (count, fault) in [
        (14, ""),
        (15, ""),
        (70, ""),
        (71, ""),
        (71, "late"),
        (15, "offline"),
        (15, "all"),
    ] {
        let rig = Rig::fan(false).await;
        *rig.home.reachable.lock().unwrap() = false;
        let mut fields = rows(1).as_array().unwrap().clone();
        for i in 0..count - 2 {
            fields.push(json!({"did":DID,"siid":7,"piid":100+i,"code":0,"value":1}));
        }
        for (i, row) in fields.iter_mut().enumerate() {
            if fault == "all" || (fault == "offline" && i == 0) {
                row["code"] = json!(-700000011);
            }
        }
        {
            let mut cloud = rig.cloud.lock().unwrap();
            cloud.extra_fields = count - 2;
            cloud.batches = fields[..fields.len().min(70)]
                .chunks(14)
                .map(|batch| json!(batch))
                .collect();
            if fault == "late" {
                cloud.batches[1] = Value::Null;
            }
        }
        let report = rig.status().await;
        let props = report["services"][0]["properties"].as_array().unwrap();
        assert_eq!(props.len(), fields.len().min(70));
        assert_eq!(
            report["omitted"].as_u64().unwrap_or(0),
            u64::from(count.saturating_sub(70))
        );
        assert_eq!(report["batchFailed"] == true, fault == "late");
        assert_eq!(
            rig.calls(),
            if fault == "late" {
                2
            } else {
                props.len().div_ceil(14)
            }
        );
        if count > 18 {
            assert_eq!(report["local"], json!({"Skipped":"TooManyProperties"}));
            assert_eq!(rig.home.connects(), 0);
        } else {
            assert_eq!(report["local"], "Standby");
            assert_eq!(rig.home.connects(), 1);
        }
        assert_eq!(
            props[0]["state"]["kind"],
            if fault == "all" { "Offline" } else { "Value" }
        );
        if fault == "offline" {
            assert_eq!(props[1]["state"]["kind"], "Offline");
        }
        if !fault.is_empty() {
            assert!(!report.to_string().contains("ticket"));
        }
    }
}

#[tokio::test(start_paused = true)]
async fn lan_only_keeps_partial_values_but_never_issues_or_reuses_incomplete_grants() {
    for missing in [4, 9, 100] {
        let rig = Rig::fan(true).await;
        rig.cloud.lock().unwrap().extra_fields = 1;
        let mut full = rows(1);
        full.as_array_mut()
            .unwrap()
            .push(json!({"did":DID,"siid":7,"piid":100,"code":0,"value":5}));
        let mut partial = full.clone();
        partial
            .as_array_mut()
            .unwrap()
            .retain(|v| v["piid"] != missing);
        rig.script([partial.clone(), full, partial]);
        let read = rig.status().await;
        assert_eq!(read["local"], "Active", "{read}");
        assert_eq!(read["batchFailed"], true);
        assert!(!read.to_string().contains("ticket"));
        assert!(read.to_string().contains("Unavailable"));
        let view = rig.status().await;
        assert_eq!(rig.speed(&view, 2).await["kind"], "Stale");
        assert_eq!(rig.speed(&view, 2).await["kind"], "Stale");
        assert_eq!(rig.calls(), 0);
        assert!(rig
            .home
            .bulb
            .lock()
            .unwrap()
            .calls
            .iter()
            .all(|(method, _)| method == "get_properties"));
    }
}

#[tokio::test(start_paused = true)]
async fn bounded_lan_read_preflight_and_readback_use_the_same_three_batches() {
    let rig = Rig::fan(true).await;
    rig.cloud.lock().unwrap().extra_fields = 17;
    rig.script([automatic(1)[0].clone(), Value::Null]);
    let partial = rig.status().await;
    assert_eq!(partial["batchFailed"], true);
    assert_eq!(partial["omitted"], 1);
    assert!(!partial.to_string().contains("ticket"));
    rig.script(automatic(1));
    rig.script(automatic(1));
    rig.script([ack(0)]);
    rig.script(automatic(3));
    let view = rig.status().await;
    assert_eq!(view["omitted"], 1);
    let result = rig.speed(&view, 3).await;
    assert_eq!(result["check"]["kind"], "Matched");
    assert_eq!(result["view"]["omitted"], 1);
    assert_eq!(rig.speed(&view, 2).await["kind"], "Stale");
    assert_eq!(rig.calls(), 0);
    let bulb = rig.home.bulb.lock().unwrap();
    let calls = &bulb.calls[2..];
    assert_eq!(calls.len(), 10);
    assert_eq!(calls[..3], calls[3..6]);
    assert_eq!(calls[..3], calls[7..]);
    assert_eq!(calls[6].0, "set_properties");
}

#[tokio::test(start_paused = true)]
async fn setting_uses_the_same_local_field_once_after_checking_even_unhinted_peers() {
    let spec: Value = serde_json::from_str(include_str!(
        "../../../../miio/src/tests/e2e_miot/readings/settings.json"
    ))
    .unwrap();
    let vendor: Value = serde_json::from_str(include_str!(
        "../../../../miio/src/tests/e2e_miot/readings/vendor-settings.json"
    ))
    .unwrap();
    let localized: Value = serde_json::from_str(include_str!(
        "../../../../miio/src/tests/e2e_miot/readings/localized-fan.json"
    ))
    .unwrap();
    let numbers: Value = serde_json::from_str(include_str!(
        "../../../../miio/src/tests/e2e_miot/readings/numbers.json"
    ))
    .unwrap();
    for (siid, piid, value, drift) in [
        (2, 3, json!(17), None),
        (2, 3, json!(16.5), Some((2, 1, json!(false)))),
        (2, 3, json!(16.5), Some((2, 3, json!(17)))),
        (8, 2, json!(-22), None),
        (6, 1, json!(2.012), None),
        (6, 4, json!(0.25), None),
        (2, 7, json!(2), None),
        (2, 9, json!(0), None),
        (2, 9, json!(0), Some((2, 1, json!(false)))),
        (11, 10, json!(3), None),
        (11, 14, json!(1025), None),
        (11, 15, json!(9), None),
        (83, 17, json!(true), None),
        (83, 23, json!(2), None),
        (83, 27, json!(35), None),
        (83, 27, json!(35), Some((83, 27, json!(15)))),
        (71, 4, json!(false), None),
        (71, 29, json!(2), None),
        (71, 37, json!(13), None),
        (19, 4, json!(30), None),
        (19, 4, json!(30), Some((19, 17, json!(true)))),
        (19, 4, json!(30), Some((19, 4, json!(35)))),
        (71, 29, json!(2), Some((71, 37, json!(13)))),
        (71, 29, json!(2), Some((71, 6, json!(false)))),
        (71, 29, json!(2), Some((71, 29, json!(2)))),
        (71, 37, json!(13), Some((71, 4, json!(0)))),
    ] {
        let numeric = matches!((siid, piid), (2, 3) | (6 | 8, _));
        let mut spec = match siid {
            _ if numeric => numbers.clone(),
            2 | 11 => localized.clone(),
            83 => vendor.clone(),
            _ => spec.clone(),
        };
        let mut companion = json!(true);
        if matches!(drift, Some((71, 4, _))) {
            spec["services"][1]["properties"][0] = json!({
                "iid":4,"type":"urn:miot-spec-v2:property:mode:00000008",
                "format":"uint8","access":["read"],
                "value-list":[{"value":7,"description":"Auto"}]
            });
            companion = json!(7);
        }
        let rig = Rig::new(false).await;
        rig.home.bulb.lock().unwrap().miot = true;
        let target = ReadTarget {
            did: DID.into(),
            model: "unseen.console.other".into(),
            spec_type: Some(spec["type"].as_str().unwrap().into()),
        };
        let mut item = device(DID, &target.model);
        item["spec_type"] = spec["type"].clone();
        {
            let mut cloud = rig.cloud.lock().unwrap();
            cloud.spec = Some(spec.clone());
            cloud.inventory = vec![item];
        }
        rig.list().await;
        assert!(rig.state.set_lan_only(true));
        let replies = |update: Option<(u32, u32, Value)>| {
            let mut rows = match siid {
                _ if numeric => json!([
                    [2, 1, true],
                    [2, 3, 16],
                    [8, 2, -23],
                    [6, 1, 2],
                    [6, 4, -0.25]
                ]),
                2 | 11 => json!([
                    [2, 1, true],
                    [2, 9, 17],
                    [2, 7, 1],
                    [11, 10, 9],
                    [11, 14, 25],
                    [11, 15, 1]
                ]),
                83 => json!([[83, 27, 12], [83, 23, 9], [83, 17, false]]),
                _ => json!([
                    [71, 29, 9],
                    [71, 37, 10],
                    [71, 6, true],
                    [71, 4, companion],
                    [19, 17, false],
                    [19, 4, 25]
                ]),
            };
            for r in rows.as_array_mut().unwrap() {
                if let Some((s, p, v)) = &update {
                    if r[0] == *s && r[1] == *p {
                        r[2] = v.clone();
                    }
                }
                *r = json!({"did":DID,"siid":r[0],"piid":r[1],"code":0,"value":r[2]});
            }
            rows
        };
        rig.script([
            replies(None),
            replies(
                drift
                    .clone()
                    .or_else(|| numeric.then(|| (2, 3, json!(16.0)))),
            ),
            json!([{"did":DID,"siid":siid,"piid":piid,"code":0}]),
            replies(Some((
                siid,
                piid,
                if value == 17 {
                    json!(17.0)
                } else {
                    value.clone()
                },
            ))),
        ]);
        let report =
            serde_json::to_value(rig.state.report(rig.info.id, &target, false).await.unwrap())
                .unwrap();
        assert_eq!(report["local"], "Active", "{report}");
        let service = report["services"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["siid"] == siid)
            .unwrap();
        let row = service["properties"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["piid"] == piid)
            .unwrap();
        let change = Change {
            target,
            siid,
            piid,
            value: value.clone(),
            ticket: row["control"]["ticket"].as_str().unwrap().into(),
        };
        let write = || rig.state.change_property(rig.info.id, &change);
        let result = serde_json::to_value(write().await.unwrap()).unwrap();
        assert_eq!(
            serde_json::to_value(write().await.unwrap()).unwrap()["kind"],
            "Stale"
        );
        let bulb = rig.home.bulb.lock().unwrap();
        if drift.is_some_and(|(_, id, _)| id != 37) {
            assert_eq!(result["kind"], "Stale");
            assert_eq!(bulb.calls.len(), 2);
        } else {
            assert_eq!(result["check"]["kind"], "Matched");
            assert_eq!(bulb.calls.len(), 4);
            assert_eq!(
                bulb.calls[2],
                (
                    "set_properties".into(),
                    json!([{"did":DID,"siid":siid,"piid":piid,"value":value}])
                )
            );
        }
        assert_eq!(rig.cloud.lock().unwrap().calls, 0);
    }
}

#[tokio::test(start_paused = true)]
async fn a_ticking_timer_does_not_mask_a_changed_fan_target_or_power() {
    // Same timer domain as dmaker.fan.p10 2.6, with unrelated IIDs.
    for (speed, power, permitted) in [(1, true, true), (2, true, false), (1, false, false)] {
        let rig = Rig::fan(false).await;
        rig.cloud.lock().unwrap().spec = Some(json!({"type":URN,"services":[
            {"iid":7,"type":"urn:miot-spec-v2:service:fan:00007808","properties":[
                {"iid":4,"type":"urn:miot-spec-v2:property:on:00000006","format":"bool","access":["read","write"]},
                {"iid":9,"type":"urn:miot-spec-v2:property:fan-level:00000016","format":"uint8","access":["read","write"],"value-range":[1,4,1]},
                {"iid":11,"type":"urn:miot-spec-v2:property:off-delay-time:00000054","format":"uint32","unit":"minutes","access":["read","write"],"value-range":[0,480,1]}
            ]}
        ]}));
        let timed = |speed, power: bool, minutes: u32| {
            let mut reply = rows(speed);
            reply[1]["value"] = json!(power);
            reply
                .as_array_mut()
                .unwrap()
                .push(json!({"did":DID,"siid":7,"piid":11,"code":0,"value":minutes}));
            reply
        };
        rig.script([
            timed(1, true, 60),
            timed(speed, power, 59),
            ack(0),
            timed(3, true, 59),
        ]);
        let view = rig.status().await;
        assert_eq!(
            view["services"][0]["properties"][2]["control"]["setting"],
            true
        );
        let result = rig.speed(&view, 3).await;
        assert_eq!(
            result["kind"],
            if permitted { "Acknowledged" } else { "Stale" }
        );
        assert_eq!(rig.speed(&view, 3).await["kind"], "Stale");
        let bulb = rig.home.bulb.lock().unwrap();
        assert_eq!(
            bulb.calls
                .iter()
                .filter(|(m, _)| m == "set_properties")
                .count(),
            usize::from(permitted)
        );
        assert_eq!(rig.cloud.lock().unwrap().calls, 0);
    }
}

fn automatic(speed: u32) -> Vec<Value> {
    let mut all = rows(speed).as_array().unwrap().clone();
    all.extend((100..116).map(|piid| json!({"did":DID,"siid":7,"piid":piid,"code":0,"value":1})));
    all.chunks(6).map(|batch| json!(batch)).collect()
}

async fn listed_fan(online: bool) -> (Rig, miio::RawTarget) {
    let rig = Rig::fan(true).await;
    {
        let mut cloud = rig.cloud.lock().unwrap();
        cloud.extra_fields = 23;
        cloud.inventory[0]["isOnline"] = json!(online);
    }
    let list = serde_json::to_value(rig.state.get_devices(rig.info.id).await.unwrap()).unwrap();
    let listed = miio::RawTarget {
        target: fan(),
        revision: rig.info.revision,
        row_ref: serde_json::from_value(list[0]["rowRef"].clone()).unwrap(),
    };
    (rig, listed)
}

#[tokio::test(start_paused = true)]
async fn omitted_pages_are_one_read_each_and_never_replace_the_control_snapshot() {
    let (rig, listed) = listed_fan(true).await;
    let read = |page| rig.state.omitted(rig.info.id, &listed, page);
    assert!(read(0).await.is_none());
    assert_eq!(rig.home.connects(), 0);
    rig.script(automatic(1));
    let view = rig.status().await;
    assert_eq!(view["omitted"], 7);
    assert_eq!(rig.home.bulb.lock().unwrap().calls.len(), 3);
    assert!(read(2).await.is_none());
    assert!(read(usize::MAX).await.is_none());
    assert_eq!(rig.home.connects(), 1);
    let registry = rig.cloud.lock().unwrap().catalog_calls;
    rig.script([
        json!([
            {"did":DID,"siid":7,"piid":119,"code":-700000011},
            {"did":DID,"siid":7,"piid":118,"code":0,"value":"bad"},
            {"did":DID,"siid":7,"piid":117,"code":-4001},
            {"did":DID,"siid":7,"piid":116,"code":0,"value":42}
        ]),
        json!([{"did":DID,"siid":7,"piid":122,"code":-4001}]),
    ]);
    let page = serde_json::to_value(read(0).await.unwrap()).unwrap();
    let props = page[0]["properties"].as_array().unwrap();
    assert_eq!(props.len(), 6);
    assert_eq!(props[0]["state"]["value"], 42);
    for (row, kind) in props[1..].iter().zip([
        "Unsupported",
        "Unavailable",
        "Offline",
        "Unavailable",
        "Unavailable",
    ]) {
        assert_eq!(row["state"]["kind"], kind);
    }
    assert!(!page.to_string().contains("ticket"));
    let last = read(1).await.unwrap();
    assert_eq!(last[0].properties.len(), 1);
    assert_eq!(last[0].properties[0].piid, 122);
    assert!(last[0].properties[0].control.is_none());
    {
        let bulb = rig.home.bulb.lock().unwrap();
        assert_eq!(bulb.calls.len(), 5);
        assert!(bulb.calls.iter().all(|(name, _)| name == "get_properties"));
        assert_eq!(bulb.calls[3].1.as_array().unwrap().len(), 6);
        assert_eq!(bulb.calls[4].1.as_array().unwrap().len(), 1);
    }
    assert_eq!(rig.cloud.lock().unwrap().catalog_calls, registry);
    assert_eq!(rig.calls(), 0);
    rig.script(automatic(1));
    rig.script([ack(0)]);
    rig.script(automatic(3));
    assert_eq!(rig.speed(&view, 3).await["check"]["kind"], "Matched");
    assert_eq!(rig.speed(&view, 2).await["kind"], "Stale");
    let bulb = rig.home.bulb.lock().unwrap();
    assert_eq!(&bulb.calls[..3], &bulb.calls[5..8]);
    assert_eq!(&bulb.calls[..3], &bulb.calls[9..12]);
}

// The app counts only a missing page as failed. An answered page is never empty.
#[tokio::test(start_paused = true)]
async fn an_answered_omitted_page_lists_every_field_even_without_values() {
    let (rig, listed) = listed_fan(true).await;
    rig.script(automatic(1));
    rig.status().await;
    rig.script([json!([])]);
    let page = rig.state.omitted(rig.info.id, &listed, 0).await.unwrap();
    let page = serde_json::to_value(page).unwrap();
    let props = page[0]["properties"].as_array().unwrap();
    assert_eq!(props.len(), 6);
    assert!(props.iter().all(|p| p["state"]["kind"] == "Unavailable"));
}

#[tokio::test(start_paused = true)]
async fn omitted_pages_reject_foreign_duplicate_and_late_replies_and_allow_explicit_retry() {
    let (rig, listed) = listed_fan(true).await;
    rig.script([automatic(1)[0].clone(), Value::Null]);
    let report = rig.status().await;
    assert_eq!(report["batchFailed"], true);
    let read = || rig.state.omitted(rig.info.id, &listed, 1);
    let row = json!({"did":DID,"siid":7,"piid":122,"code":0,"value":1});
    for bad in [
        Value::Null,
        json!([row, row]),
        json!([{ "did":"other","siid":7,"piid":122,"code":0,"value":1}]),
        json!([{"did":DID,"siid":7,"piid":116,"code":0,"value":1}]),
    ] {
        rig.script([bad]);
        assert!(read().await.is_none());
    }
    rig.script([json!([row]), json!([row])]);
    assert!(read().await.is_some());
    let (late, ()) = tokio::join!(biased;read(),async{
        tokio::task::yield_now().await;
        rig.state.set_lan_only(false);
        rig.state.set_lan_only(true);
    });
    assert!(late.is_none());
    assert!(read().await.is_none());
    assert_eq!(rig.calls(), 0);
}

#[tokio::test(start_paused = true)]
async fn omitted_pages_require_the_current_row_session_spec_and_original_home_interface() {
    for online in [false, true] {
        let (rig, mut listed) = listed_fan(online).await;
        rig.script(automatic(1));
        assert_eq!(rig.status().await["local"], "Active");
        let id = rig.info.id;
        assert!(rig.state.omitted(id + 1, &listed, 0).await.is_none());
        listed.revision += 1;
        assert!(rig.state.omitted(id, &listed, 0).await.is_none());
        listed.revision -= 1;
        listed.target.spec_type = None;
        assert!(rig.state.omitted(id, &listed, 0).await.is_none());
        listed.target = fan();
        assert_eq!(rig.home.connects(), 1);
        let read = || rig.state.omitted(id, &listed, 1);
        *rig.home.reachable.lock().unwrap() = false;
        assert!(read().await.is_none());
        *rig.home.reachable.lock().unwrap() = true;
        *rig.home.interface.lock().unwrap() = 1;
        assert!(read().await.is_none());
        *rig.home.interface.lock().unwrap() = 0;
        rig.behave(Behavior::OtherDevice);
        assert!(read().await.is_none());
        rig.behave(Behavior::Normal);
        assert_eq!(rig.home.bulb.lock().unwrap().calls.len(), 3);
        rig.script([json!([{"did":DID,"siid":7,"piid":122,"code":0,"value":1}])]);
        assert!(read().await.is_some());
        let before = rig.home.connects();
        rig.list().await;
        assert!(read().await.is_none());
        assert_eq!(rig.home.connects(), before);
        assert_eq!(rig.calls(), 0);
    }
}

#[tokio::test(start_paused = true)]
async fn raw_reauthenticates_with_the_active_miot_spec_before_custom_json() {
    let rig = Rig::fan(false).await;
    rig.script([rows(1), rows(1)]);
    assert_eq!(rig.status().await["local"], "Active");
    let id = rig.info.id;
    let raw = rig.state.current_raw(id).await;
    let result = rig
        .state
        .raw_command(id, &raw, RawRoute::AutoLan, "custom", "custom", Some("[5]"))
        .await;
    assert_eq!(result, Ok(json!([5])));
    let bulb = rig.home.bulb.lock().unwrap();
    assert_eq!(bulb.calls.len(), 3);
    assert_eq!(bulb.calls[0], bulb.calls[1]);
    assert_eq!(bulb.calls[2], ("custom".into(), json!([5])));
    assert_eq!(rig.calls(), 0);
}
