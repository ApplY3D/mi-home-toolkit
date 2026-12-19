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
    let batches = |speed| {
        let mut all = rows(speed).as_array().unwrap().clone();
        all.extend(
            (100..116).map(|piid| json!({"did":DID,"siid":7,"piid":piid,"code":0,"value":1})),
        );
        all.chunks(6).map(|batch| json!(batch)).collect::<Vec<_>>()
    };
    rig.script([batches(1)[0].clone(), Value::Null]);
    let partial = rig.status().await;
    assert_eq!(partial["batchFailed"], true);
    assert_eq!(partial["omitted"], 1);
    assert!(!partial.to_string().contains("ticket"));
    rig.script(batches(1));
    rig.script(batches(1));
    rig.script([ack(0)]);
    rig.script(batches(3));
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
