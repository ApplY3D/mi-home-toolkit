// Exercise a real one-property outlet from the shipped snapshot. All device
// traffic and subsequent registry responses are scripted.
use super::*;
use crate::miot::{Change, ReadTarget, WriteResult};

const PLUG: &str = "feibit.plug.tskt106w";
const PIN: &str = "urn:miot-spec-v2:device:outlet:0000A002:feibit-tskt106w:1";

fn target() -> ReadTarget {
    ReadTarget {
        did: "d1".into(),
        model: PLUG.into(),
        spec_type: Some(PIN.into()),
    }
}

fn registry() -> Value {
    json!({"instances":[{"model":PLUG,"type":PIN,"version":1,"ts":1557282027}]})
}

#[tokio::test]
async fn one_signed_read_enables_the_outlet_until_the_registry_withdraws_it() {
    let store = FakeStore::default();
    let mut catalog = store.open(0);
    let target = target();
    let mut item = device("d1", "Outlet", PLUG, true);
    item["spec_type"] = json!(PIN);
    let mi = authenticated(vec![inventory(vec![item]), response(200, ON)]);
    mi.get_devices(None, Some("ru")).await.unwrap();
    let report = mi
        .read_properties(&catalog, "ru", &target, false, || true)
        .await
        .unwrap();
    let report = serde_json::to_value(report).unwrap();
    let row = &report["services"][0]["properties"][0];
    assert_eq!(row["state"]["value"], true);
    let change = Change {
        target: target.clone(),
        siid: 2,
        piid: 1,
        value: json!(false),
        ticket: row["control"]["ticket"].as_str().unwrap().into(),
    };
    let plan = catalog
        .local_plan(&mi.transport, &target, false, false)
        .await
        .unwrap();
    assert!(catalog
        .local_plan(&mi.transport, &target, true, true)
        .await
        .is_some());
    assert_eq!(catalog.size().await, Some(0));
    let requests = mi.transport.finish();
    assert_eq!(requests.len(), 2);
    assert!(requests[1].url.ends_with("/prop/get"));

    mi.transport.append_response(response(503, "offline"));
    catalog.prepare(&mi.transport).await;
    catalog.prepare(&mi.transport).await;
    assert!(plan.current(&catalog, &target));
    assert_eq!(mi.transport.finish().len(), 1);

    catalog.clock = Some(START + 61);
    mi.transport.append_response(response(200, INDEX));
    catalog.prepare(&mi.transport).await;
    assert!(!plan.current(&catalog, &target));
    assert!(matches!(
        mi.set_property(&catalog, "ru", &change, || true)
            .await
            .unwrap(),
        WriteResult::Stale
    ));
    assert_eq!(mi.transport.finish().len(), 1);
    // Even an expired registry can veto a packaged definition after restart.
    mi.transport.append_response(response(503, "offline"));
    assert!(store
        .open(8 * DAY)
        .local_plan(&mi.transport, &target, false, true)
        .await
        .is_none());
    assert_eq!(mi.transport.finish().len(), 1);
}

#[tokio::test]
async fn matching_registry_survives_restart_and_mismatch_retires_active_plans() {
    for conflict in [
        json!({"model":PLUG,"type":PIN,"version":1,"ts":1557282028}),
        json!({"model":PLUG,"type":PIN,"version":1,"status":"withdrawn"}),
        json!({"model":PLUG,"type":PIN.replace(":1",":2"),"version":2}),
    ] {
        let store = FakeStore::default();
        let transport = ScriptedTransport::new(vec![response(200, &registry().to_string())]);
        store.open(0).prepare(&transport).await;
        let mut catalog = store.open(1);
        catalog.prepare(&transport).await;
        let plan = catalog
            .local_plan(&transport, &target(), false, true)
            .await
            .unwrap();
        assert_eq!(transport.finish().len(), 1);
        let mut update = registry();
        if conflict["version"] == 2 {
            update["instances"].as_array_mut().unwrap().push(conflict);
        } else {
            update["instances"][0] = conflict;
        }
        transport.append_response(response(200, &update.to_string()));
        catalog.clock = Some(START + 7 * DAY);
        catalog.prepare(&transport).await;
        assert!(!plan.current(&catalog, &target()));
        transport.append_response(response(503, "offline"));
        assert!(store
            .open(7 * DAY + 1)
            .local_plan(&transport, &target(), false, true)
            .await
            .is_none());
        assert_eq!(transport.finish().len(), 2);
    }
}

#[tokio::test]
async fn manual_same_urn_change_or_invalid_document_survives_slot_reuse() {
    for document in [SPEC.replace(URN, PIN), SPEC.into(), "malformed".into()] {
        let store = FakeStore::default();
        let transport = ScriptedTransport::new(vec![
            response(200, &registry().to_string()),
            response(200, &document),
        ]);
        let catalog = store.open(0);
        let plan = catalog
            .local_plan(&transport, &target(), false, true)
            .await
            .unwrap();
        let updated = catalog.inspect(&transport, PLUG, Some(PIN), true).await;
        if document.contains(PIN) {
            assert_eq!(updated.unwrap().unwrap().label, "Two lights");
        } else {
            assert!(updated.is_err());
        }
        assert!(!plan.current(&catalog, &target()));
        assert_eq!(transport.finish().len(), 2);
        store
            .0
            .lock()
            .unwrap()
            .retain(|key, _| matches!(key, 0 | 255));
        transport.append_response(response(503, "offline"));
        assert!(store
            .open(1)
            .local_plan(&transport, &target(), false, true)
            .await
            .is_none());
        assert_eq!(transport.finish().len(), 1);
    }
}

#[tokio::test]
async fn unpinned_wrong_missing_and_old_releases_use_live_lookup() {
    for (model, pin) in [
        (PLUG, None),
        (MODEL, Some(PIN)),
        (PLUG, Some(URN)),
        (
            "zhimi.fan.za5",
            Some("urn:miot-spec-v2:device:fan:0000A005:zhimi-za5:1"),
        ),
        (
            "chuangmi.gateway.ipc011",
            Some("urn:miot-spec-v2:device:camera:0000A01C:chuangmi-ipc011:1"),
        ),
    ] {
        let catalog = FakeStore::default().open(0);
        let transport = ScriptedTransport::new(vec![response(503, "offline")]);
        assert!(catalog.lookup(&transport, model, pin).await.is_err());
        assert_eq!(transport.finish().len(), 1);
    }
}

#[tokio::test]
async fn exact_pins_survive_manual_outage_restart_and_clear_without_reviving_old_grants() {
    let other = "lfsmt.plug.ls002";
    let pin = "urn:miot-spec-v2:device:outlet:0000A002:lfsmt-ls002:1";
    let mut index = registry();
    index["instances"].as_array_mut().unwrap().push(json!({
        "model":other,"type":pin,"version":1,"ts":1527766827
    }));
    for failure in ["cold", "index", "spec"] {
        let store = FakeStore::default();
        let catalog = store.open(0);
        let transport = ScriptedTransport::new(vec![]);
        if failure != "cold" {
            transport.append_response(response(200, &index.to_string()));
            catalog.prepare(&transport).await;
        }
        let plan = catalog
            .local_plan(&transport, &target(), false, true)
            .await
            .unwrap();
        if failure == "spec" {
            transport.append_response(response(200, &index.to_string()));
        }
        transport.append_response(response(503, "offline"));
        assert!(catalog
            .inspect(&transport, PLUG, Some(PIN), true)
            .await
            .is_err());
        assert!(!plan.current(&catalog, &target()));
        transport.finish();
        for cleared in [false, true] {
            if cleared {
                assert!(catalog.clear().await);
            }
            for launch in [&catalog, &store.open(1)] {
                assert!(launch
                    .lookup(&transport, PLUG, Some(PIN))
                    .await
                    .unwrap()
                    .is_some());
                assert!(launch
                    .lookup(&transport, other, Some(pin))
                    .await
                    .unwrap()
                    .is_some());
                assert!(!plan.current(&catalog, &target()));
                assert!(transport.finish().is_empty());
            }
        }
    }
}

#[tokio::test]
async fn an_empty_slot_or_an_identical_unpinned_download_is_not_a_conflict() {
    let store = FakeStore::default();
    for slot in 1..=64 {
        store.0.lock().unwrap().insert(slot, String::new());
    }
    let transport = ScriptedTransport::new(vec![]);
    let spec = store
        .open(0)
        .lookup(&transport, PLUG, Some(PIN))
        .await
        .unwrap()
        .unwrap();
    let mut json = serde_json::Serializer::new(Vec::new());
    spec.serialize_document(&mut json).unwrap();
    transport.append_response(response(200, &registry().to_string()));
    transport.append_response(response(
        200,
        &String::from_utf8(json.into_inner()).unwrap(),
    ));
    assert!(store
        .open(1)
        .inspect(&transport, PLUG, None, true)
        .await
        .unwrap()
        .is_some());
    assert_eq!(transport.finish().len(), 2);
    assert!(!store.0.lock().unwrap().contains_key(&255));
    assert!(store
        .open(2)
        .lookup(&transport, PLUG, Some(PIN))
        .await
        .unwrap()
        .is_some());
    assert!(transport.finish().is_empty());
}
