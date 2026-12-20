// Replay the public HTTP examples in the parent module over multiple launches.
mod packaged;
use super::*;
use crate::miot::{FileStore, Slot, Store};
use std::{
    collections::HashMap,
    fs,
    sync::{Arc, Mutex},
};

const DAY: u64 = 24 * 3600;
const START: u64 = 1_800_000_000;

#[derive(Clone, Default)]
struct FakeStore(Arc<Mutex<HashMap<u8, String>>>);

impl Store for FakeStore {
    async fn read(&self, slot: Slot) -> Option<String> {
        self.0.lock().unwrap().get(&slot.number()).cloned()
    }

    async fn replace(&self, slot: Slot, previous: Option<String>, value: String) {
        assert!(value.len() <= slot.limit());
        let mut records = self.0.lock().unwrap();
        if records.get(&slot.number()) == previous.as_ref() {
            records.insert(slot.number(), value);
        }
    }

    async fn size(&self) -> Option<u64> {
        Some(
            self.0
                .lock()
                .unwrap()
                .values()
                .map(|v| v.len() as u64)
                .sum(),
        )
    }

    async fn clear(&self) -> bool {
        self.0.lock().unwrap().clear();
        true
    }
}

impl FakeStore {
    fn open(&self, elapsed: u64) -> Catalog<Self> {
        let mut catalog = Catalog::new(self.clone());
        catalog.clock = Some(START + elapsed);
        catalog
    }

    fn edit(&self, index: bool, change: impl FnOnce(&mut Value)) {
        let mut records = self.0.lock().unwrap();
        let (_, text) = records
            .iter_mut()
            .find(|(k, _)| (**k == 0) == index)
            .unwrap();
        let mut record: Value = serde_json::from_str(text).unwrap();
        change(&mut record);
        *text = record.to_string();
    }
}

#[tokio::test]
async fn preparing_shares_one_registry_check_with_the_first_controls() {
    let (store, mi, target) = restored_lamp().await;
    let before = mi.transport.count();
    let catalog = store.open(1);
    // A card joins the check, and the spec and device reads follow once.
    mi.transport.append_response(response(200, INDEX));
    mi.transport.append_response(response(200, SPEC));
    mi.transport.append_response(response(200, ON));
    let ((), view) = tokio::join!(
        catalog.prepare(&mi.transport),
        mi.read_properties(&catalog, "ru", &target, false, || true)
    );
    let view = serde_json::to_value(view.unwrap()).unwrap();
    assert!(view.to_string().contains("\"ticket\""));
    assert_eq!(mi.transport.count(), before + 3);
    // Once verified in this process, preparing again sends nothing.
    catalog.prepare(&mi.transport).await;
    assert_eq!(mi.transport.count(), before + 3);
    mi.transport.finish();
}

#[tokio::test]
async fn a_card_joining_preparation_keeps_read_only_values_during_a_registry_outage() {
    struct DelayedRegistry(ScriptedTransport);

    impl crate::HttpTransport for DelayedRegistry {
        type Jar = reqwest::cookie::Jar;

        async fn execute(
            &self,
            request: crate::HttpRequest,
        ) -> Result<crate::HttpResponse, TransportError> {
            let result = self.0.execute(request).await;
            // Let the card join the in-flight registry request.
            tokio::task::yield_now().await;
            result
        }
    }

    let (store, mi, target) = restored_lamp().await;
    let catalog = store.open(1);
    let registry = DelayedRegistry(mi.transport.clone());
    mi.transport.append_response(response(503, "unavailable"));
    mi.transport.append_response(response(200, ON));
    let ((), view) = tokio::join!(
        biased;
        catalog.prepare(&registry),
        mi.read_properties(&catalog, "ru", &target, false, || true)
    );
    assert_read_only(view.unwrap());
    // Once a card shares the failure, other cards respect the backoff.
    // A late prepare must not clear it either.
    for prepare in [false, true] {
        let before = mi.transport.count();
        if prepare {
            catalog.prepare(&registry).await;
        }
        mi.transport.append_response(response(200, ON));
        let next = mi
            .read_properties(&catalog, "ru", &target, false, || true)
            .await;
        assert_read_only(next.unwrap());
        assert_eq!(mi.transport.count(), before + 1);
    }
    mi.transport.finish();
}

#[tokio::test]
async fn a_failed_preparation_does_not_hold_back_the_first_lookup() {
    for failure in [response(503, "unavailable"), response(200, "malformed")] {
        let transport =
            ScriptedTransport::new(vec![failure, response(200, INDEX), response(200, SPEC)]);
        let catalog = FakeStore::default().open(0);
        catalog.prepare(&transport).await;
        catalog.prepare(&transport).await;
        assert_eq!(transport.count(), 1);
        assert!(catalog
            .lookup(&transport, MODEL, None)
            .await
            .unwrap()
            .is_some());
        transport.finish();
    }
}

#[tokio::test]
async fn clearing_removes_both_records_everywhere_and_ends_their_controls() {
    let (store, mi, target) = restored_lamp().await;
    let catalog = store.open(1);
    for body in [INDEX, SPEC, ON] {
        mi.transport.append_response(response(200, body));
    }
    let view = mi
        .read_properties(&catalog, "ru", &target, false, || true)
        .await
        .unwrap();
    let view = serde_json::to_value(view).unwrap();
    let row = &view["services"][0]["properties"][0];
    let ticket = row["control"]["ticket"].as_str().unwrap().to_owned();
    let value = !row["state"]["value"].as_bool().unwrap();
    assert!(catalog.size().await.unwrap() > 0);

    assert!(catalog.clear().await);
    assert_eq!(catalog.size().await, Some(0));
    let before = mi.transport.count();
    let change = serde_json::from_value(json!({
        "target": {"did": "d1", "model": MODEL},
        "siid": view["services"][0]["siid"], "piid": row["piid"],
        "ticket": ticket, "value": value
    }))
    .unwrap();
    let result = mi
        .set_property(&catalog, "ru", &change, || true)
        .await
        .unwrap();
    assert_eq!(serde_json::to_value(result).unwrap()["kind"], "Stale");
    assert_eq!(mi.transport.count(), before);

    // The next read downloads, checks and stores both again.
    for body in [INDEX, SPEC, ON] {
        mi.transport.append_response(response(200, body));
    }
    let view = mi
        .read_properties(&catalog, "ru", &target, false, || true)
        .await
        .unwrap();
    assert!(serde_json::to_string(&view).unwrap().contains("\"ticket\""));
    assert!(catalog.size().await.unwrap() > 0);
    mi.transport.finish();
}

#[tokio::test]
async fn clearing_also_ends_an_outage_so_the_next_lookup_tries_again() {
    let transport = ScriptedTransport::new(vec![
        response(503, "unavailable"),
        response(200, INDEX),
        response(200, SPEC),
    ]);
    let catalog = FakeStore::default().open(0);
    for _ in 0..2 {
        assert!(catalog.lookup(&transport, MODEL, None).await.is_err());
    }
    assert_eq!(transport.count(), 1);
    assert!(catalog.clear().await);
    assert!(catalog
        .lookup(&transport, MODEL, None)
        .await
        .unwrap()
        .is_some());
    transport.finish();
}

#[tokio::test]
async fn independent_expiry_across_restarts_with_and_without_revision_hints() {
    for index in [INDEX.to_string(), INDEX.replace(",\"ts\":1720000000", "")] {
        let store = FakeStore::default();
        let transport = ScriptedTransport::new(vec![
            response(200, &index),
            response(200, SPEC),
            response(200, &index),
            response(200, &index),
            response(200, SPEC),
        ]);
        for (age, requests) in [
            (0, 2),
            (7 * DAY - 1, 2),
            (7 * DAY, 3),
            (30 * DAY - 1, 4),
            (30 * DAY, 5),
        ] {
            let spec = store
                .open(age)
                .lookup(&transport, MODEL, None)
                .await
                .unwrap()
                .unwrap();
            assert!(!spec.stale);
            assert_eq!(spec.services[0].properties[2].values[1].label, "Night");
            assert_eq!(transport.count(), requests);
        }
        transport.finish();
    }
}

#[tokio::test]
async fn revision_is_an_equality_hint_never_a_version_or_a_permission_to_reuse_old_labels() {
    let store = FakeStore::default();
    let revised = INDEX.replace("1720000000", "1700000000");
    let transport = ScriptedTransport::new(vec![
        response(200, INDEX),
        response(200, SPEC),
        response(200, &revised),
        response(503, "offline"),
        response(200, &SPEC.replace("Night", "Changed")),
    ]);
    let catalog = store.open(0);
    catalog
        .lookup(&transport, MODEL, None)
        .await
        .unwrap()
        .unwrap();
    let catalog = store.open(7 * DAY);
    assert!(catalog.lookup(&transport, MODEL, None).await.is_err());
    let updated = store
        .open(7 * DAY)
        .lookup(&transport, MODEL, None)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(updated.urn, URN);
    assert_eq!(updated.services[0].properties[2].values[1].label, "Changed");
    assert_eq!(transport.finish().len(), 5);
}

#[tokio::test]
async fn manual_refresh_checks_both_public_documents_and_only_transient_errors_allow_fallback() {
    let store = FakeStore::default();
    let transport = ScriptedTransport::new(vec![
        response(200, INDEX),
        response(200, SPEC),
        response(200, INDEX),
        response(503, "private diagnostic"),
        response(200, &SPEC.replace("Two lights", "Updated")),
        response(200, INDEX),
        response(200, &SPEC.replace(URN, OLD)),
        response(503, "offline"),
    ]);
    let mut catalog = store.open(0);
    catalog
        .lookup(&transport, MODEL, Some(URN))
        .await
        .unwrap()
        .unwrap();
    let fallback = catalog
        .inspect(&transport, MODEL, Some(URN), true)
        .await
        .unwrap()
        .unwrap();
    assert!(fallback.stale);
    assert_eq!(fallback.label, "Two lights");
    assert_eq!(
        fallback.services[0].properties[0].access,
        ["read", "notify"]
    );
    assert!(
        catalog
            .lookup(&transport, MODEL, Some(URN))
            .await
            .unwrap()
            .unwrap()
            .stale
    );
    assert_eq!(transport.count(), 4);
    catalog.clock = Some(START + 60);
    let updated = catalog
        .lookup(&transport, MODEL, Some(URN))
        .await
        .unwrap()
        .unwrap();
    assert!(!updated.stale);
    assert_eq!(updated.label, "Updated");
    assert_eq!(
        updated.services[0].properties[0].access,
        ["read", "write", "notify"]
    );
    assert!(catalog
        .inspect(&transport, MODEL, Some(URN), true)
        .await
        .is_err());
    assert!(store.open(1).lookup(&transport, MODEL, None).await.is_err());
    assert_eq!(transport.finish().len(), 8);
}

#[tokio::test]
async fn offline_registry_only_permits_exact_cached_inspection_and_recovers_on_retry() {
    let store = FakeStore::default();
    let transport = ScriptedTransport::new(vec![response(200, INDEX), response(200, SPEC)]);
    store.open(0).lookup(&transport, MODEL, None).await.unwrap();
    let mut catalog = store.open(7 * DAY);
    transport.append_failure(TransportError::Timeout);
    let fallback = catalog
        .lookup(&transport, MODEL, None)
        .await
        .unwrap()
        .unwrap();
    assert!(fallback.stale);
    catalog.clock = Some(START + 7 * DAY + 60);
    transport.append_failure(TransportError::Connection);
    assert!(catalog.lookup(&transport, MODEL, Some(OLD)).await.is_err());
    catalog.clock = Some(START + 7 * DAY + 120);
    transport.append_response(response(200, INDEX));
    assert!(
        !catalog
            .lookup(&transport, MODEL, None)
            .await
            .unwrap()
            .unwrap()
            .stale
    );
    assert_eq!(transport.finish().len(), 5);
}

#[tokio::test]
async fn changes_to_membership_or_version_never_retarget_a_pin() {
    let store = FakeStore::default();
    let mut old_only: Value = serde_json::from_str(INDEX).unwrap();
    old_only["instances"].as_array_mut().unwrap().remove(0);
    let mut ambiguous: Value = serde_json::from_str(INDEX).unwrap();
    ambiguous["instances"][1] =
        json!({"model":MODEL,"version":10,"type":URN.replace("dummy-demo","other")});
    let transport = ScriptedTransport::new(vec![
        response(200, INDEX),
        response(200, SPEC),
        response(200, &old_only.to_string()),
        response(200, &SPEC.replace(URN, OLD)),
        response(200, &ambiguous.to_string()),
        response(503, "offline"),
    ]);
    store.open(0).lookup(&transport, MODEL, None).await.unwrap();
    let catalog = store.open(7 * DAY);
    assert!(catalog
        .lookup(&transport, MODEL, Some(URN))
        .await
        .unwrap()
        .is_none());
    assert!(store
        .open(7 * DAY)
        .lookup(&transport, MODEL, Some(URN))
        .await
        .unwrap()
        .is_none());
    let spec = catalog
        .lookup(&transport, MODEL, None)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(spec.urn, OLD);
    assert!(catalog
        .inspect(&transport, MODEL, None, true)
        .await
        .is_err());
    assert!(catalog.lookup(&transport, MODEL, None).await.is_err());
    assert_eq!(transport.count(), 5);
    assert!(catalog
        .inspect(&transport, MODEL, None, true)
        .await
        .is_err());
    assert_eq!(transport.finish().len(), 6);
}

#[tokio::test]
async fn one_early_check_per_hour_across_unknown_models_and_missing_pins_even_on_failure() {
    let store = FakeStore::default();
    let transport = ScriptedTransport::new(vec![
        response(200, INDEX),
        response(503, "offline"),
        response(200, INDEX),
    ]);
    let mut catalog = store.open(0);
    for model in ["dummy.unknown", "dummy.other"] {
        assert!(catalog
            .lookup(&transport, model, None)
            .await
            .unwrap()
            .is_none());
    }
    assert_eq!(transport.count(), 1);
    catalog.clock = Some(START + 3600);
    let missing = URN.replace("dummy-demo", "other");
    assert!(catalog
        .lookup(&transport, MODEL, Some(&missing))
        .await
        .is_err());
    for _ in 0..10 {
        assert!(catalog
            .lookup(&transport, "dummy.unknown", None)
            .await
            .unwrap()
            .is_none());
    }
    assert_eq!(transport.count(), 2);
    catalog.clock = Some(START + 7200);
    assert!(catalog
        .lookup(&transport, MODEL, Some(&missing))
        .await
        .unwrap()
        .is_none());
    assert_eq!(transport.finish().len(), 3);
}

#[tokio::test]
async fn untrusted_storage_is_bounded_validated_and_repaired() {
    for (index, path, bad) in [
        (true, "/format", json!(42)),
        (true, "/fetched_at", json!(START + 100)),
        (true, "/data/instances/0/status", json!("preview")),
        (false, "/data/release/model", json!("other.model")),
        (false, "/data/release/version", json!(2)),
        (false, "/data/spec/type", json!(OLD)),
        (false, "/data/spec/services/0/iid", json!(0)),
        (false, "/format", json!(null)),
        (
            false,
            "/data/spec/description",
            json!("x".repeat(512 * 1024)),
        ),
    ] {
        let store = FakeStore::default();
        let transport = ScriptedTransport::new(vec![response(200, INDEX), response(200, SPEC)]);
        store.open(0).lookup(&transport, MODEL, None).await.unwrap();
        store.edit(index, |record| {
            if path.ends_with("status") {
                record["data"]["instances"][0]["status"] = bad;
            } else {
                *record.pointer_mut(path).unwrap() = bad;
            }
        });
        if path.ends_with("status") {
            assert!(store
                .open(0)
                .lookup(&transport, MODEL, Some(URN))
                .await
                .unwrap()
                .is_none());
            assert_eq!(transport.finish().len(), 2);
            continue;
        }
        transport.append_response(response(200, if index { INDEX } else { SPEC }));
        for _ in 0..2 {
            assert_eq!(
                store
                    .open(0)
                    .lookup(&transport, MODEL, None)
                    .await
                    .unwrap()
                    .unwrap()
                    .urn,
                URN
            );
        }
        assert_eq!(transport.finish().len(), 3);
    }
}

#[tokio::test]
async fn native_cache_round_trips_only_public_fields_and_recovers_from_partial_files() {
    let dir = std::env::temp_dir().join(format!("miot-{}", uuid::Uuid::new_v4()));
    let open = || Catalog::new(FileStore(Some(dir.clone())));
    let index = INDEX.replace("\"ts\":", "\"did\":\"private-id\",\"ts\":");
    // A round trip through f64 loses 2^53 + 1 even when i64::MAX survives by saturation.
    let range = [9_007_199_254_740_993, i64::MAX, 1];
    let spec = SPEC
        .replace("\"services\":", "\"token\":\"private-token\",\"services\":")
        .replace(
            "\"uint8\",\"access\":[\"read\",\"write\"]",
            "\"int64\",\"access\":[\"read\",\"write\"]",
        )
        .replace("[1,100,1]", &json!(range).to_string());
    let transport = ScriptedTransport::new(vec![
        response(200, &index).set_cookie("serviceToken=secret"),
        response(200, &spec),
        response(200, &spec),
        response(200, INDEX),
    ]);
    let first = open();
    assert!(!dir.exists());
    first
        .lookup(&transport, MODEL, None)
        .await
        .unwrap()
        .unwrap();
    let reloaded = open()
        .lookup(&transport, MODEL, None)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        reloaded.services[0].properties[1].range,
        Some(range.map(Into::into))
    );
    assert_eq!(transport.count(), 2);
    for item in fs::read_dir(&dir).unwrap() {
        let path = item.unwrap().path();
        let text = fs::read_to_string(&path).unwrap();
        assert!(!text.contains("private") && !text.contains("secret"));
        if text.contains("services") {
            fs::write(path, "{").unwrap();
        }
    }
    fs::write(dir.join("0.pending"), "incomplete").unwrap();
    open()
        .lookup(&transport, MODEL, None)
        .await
        .unwrap()
        .unwrap();
    fs::write(dir.join("0.json"), vec![b'x'; 4 * 1024 * 1024 + 1]).unwrap();
    open()
        .lookup(&transport, MODEL, None)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(transport.finish().len(), 4);
    assert!(!dir.join("0.pending").exists());
    fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn storage_collisions_are_misses_even_for_models_sharing_a_urn() {
    let store = FakeStore::default();
    let mut models = (0..80)
        .map(|id| format!("dummy.light.model{id}"))
        .collect::<Vec<_>>();
    let rows: Vec<_> = models
        .iter()
        .map(|m| json!({"model":m, "type":URN, "version":10}))
        .collect();
    let transport =
        ScriptedTransport::new(vec![response(200, &json!({"instances": rows}).to_string())]);
    let catalog = store.open(0);
    for model in &models {
        transport.append_response(response(200, &SPEC.replace("Two lights", model)));
        let spec = catalog
            .lookup(&transport, model, None)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(spec.label, *model);
    }
    {
        let records = store.0.lock().unwrap();
        assert!(records.len() <= 65);
        models.retain(|model| {
            !records
                .iter()
                .any(|(&slot, text)| slot != 0 && text.contains(&format!("\"{model}\"")))
        });
    }
    transport.append_response(response(503, "offline"));
    assert!(store
        .open(0)
        .lookup(&transport, &models[0], None)
        .await
        .is_err());
    assert_eq!(transport.finish().len(), 82);
}

#[tokio::test]
async fn wall_clock_rollback_rechecks_both_documents_in_memory_and_on_disk() {
    let store = FakeStore::default();
    let transport = ScriptedTransport::default();
    let mut catalog = store.open(2 * DAY);
    for offset in [2 * DAY, DAY, 0] {
        if offset == 0 {
            catalog = store.open(0);
        }
        catalog.clock = Some(START + offset);
        transport.append_response(response(200, INDEX));
        transport.append_response(response(200, SPEC));
        let spec = catalog
            .lookup(&transport, MODEL, None)
            .await
            .unwrap()
            .unwrap();
        assert!(!spec.stale);
    }
    assert_eq!(transport.finish().len(), 6);
}

async fn inconclusive_refresh(index: bool) {
    for manual in [true, false] {
        let mut oversized = response(200, if index { INDEX } else { SPEC });
        oversized
            .body
            .resize(if index { 4 * 1024 * 1024 } else { 512 * 1024 } + 1, b' ');
        for result in [
            Err(TransportError::Response),
            Err(TransportError::Request),
            Ok(response(403, "blocked")),
            Ok(response(404, "offline")),
            Ok(response(200, "<html>Sign in</html>")),
            Ok(response(200, "{")),
            Ok(if index {
                response(200, r#"{"instances":[]}"#)
            } else {
                response(200, &SPEC.replace(r#""iid":5"#, r#""iid":2"#))
            }),
            Ok(oversized),
        ] {
            let store = FakeStore::default();
            let transport = ScriptedTransport::new(vec![response(200, INDEX), response(200, SPEC)]);
            let mut catalog = store.open(0);
            catalog.lookup(&transport, MODEL, Some(URN)).await.unwrap();
            let age = if manual { 1 } else { 30 * DAY };
            catalog.clock = Some(START + age);
            if !index {
                transport.append_response(response(200, INDEX));
            }
            match result {
                Ok(reply) => transport.append_response(reply),
                Err(error) => transport.append_failure(error),
            }
            for (i, instance) in [
                &catalog,
                &catalog,
                &store.open(age + 1),
                &store.open(age + 2),
            ]
            .into_iter()
            .enumerate()
            {
                if i > 1 {
                    transport.append_failure(TransportError::Connection);
                }
                let cached = instance
                    .inspect(&transport, MODEL, Some(URN), manual && i == 0)
                    .await
                    .unwrap()
                    .unwrap();
                assert_eq!(cached.urn, URN);
                assert_eq!(cached.label, "Two lights");
                assert!(cached.stale);
                assert_eq!(cached.services[0].properties[0].access, ["read", "notify"]);
            }
            assert_eq!(transport.finish().len(), if index { 5 } else { 6 });
        }
    }
}

#[tokio::test]
async fn inconclusive_registry_refresh_preserves_read_only_fallback() {
    inconclusive_refresh(true).await;
}

#[tokio::test]
async fn inconclusive_spec_refresh_preserves_read_only_fallback() {
    inconclusive_refresh(false).await;
}

#[tokio::test]
async fn conflicting_and_malformed_models_share_the_miss_limit_without_affecting_good_models() {
    let mut index: Value = serde_json::from_str(INDEX).unwrap();
    index["instances"].as_array_mut().unwrap().extend([
        json!({"model":"bad.row","type":URN,"version":"broken"}),
        json!({"model":"bad.conflict","type":URN,"version":10}),
        json!({"model":"bad.conflict","type":URN.replace("dummy-demo", "other"),"version":10}),
    ]);
    let index = index.to_string();
    let transport = ScriptedTransport::new(vec![response(200, &index), response(200, SPEC)]);
    let mut catalog = FakeStore::default().open(0);
    catalog
        .lookup(&transport, MODEL, None)
        .await
        .unwrap()
        .unwrap();
    for hour in [0, 1, 2] {
        catalog.clock = Some(START + hour * 3600);
        if hour == 1 {
            transport.append_response(response(200, &index));
        } else if hour == 2 {
            transport.append_failure(TransportError::Response);
        }
        for bad in ["bad.row", "bad.conflict"].into_iter().cycle().take(10) {
            assert!(catalog.lookup(&transport, bad, None).await.is_err());
            let good = catalog
                .lookup(&transport, MODEL, None)
                .await
                .unwrap()
                .unwrap();
            assert!(!good.stale);
        }
        assert_eq!(transport.count(), 2 + hour as usize);
    }
    transport.append_response(response(200, INDEX));
    assert!(catalog
        .inspect(&transport, "bad.row", None, true)
        .await
        .unwrap()
        .is_none());
    assert_eq!(transport.finish().len(), 5);
}

// Yield exactly once on the spec GET. A biased join can now complete a
// second registry exchange between dispatch and delivery, without timers.
struct Staggered(ScriptedTransport);

impl crate::HttpTransport for Staggered {
    type Jar = reqwest::cookie::Jar;

    async fn execute(
        &self,
        request: crate::HttpRequest,
    ) -> Result<crate::HttpResponse, TransportError> {
        let spec = request.query[0].0 == "type";
        let result = self.0.execute(request).await;
        if spec {
            tokio::task::yield_now().await;
        }
        result
    }
}

#[tokio::test]
async fn staggered_refreshes_share_a_spec_across_equivalent_registry_replacements() {
    for other in [MODEL, "dummy.light.other"] {
        let store = FakeStore::default();
        let catalog = store.open(0);
        let mut next: Value = serde_json::from_str(INDEX).unwrap();
        next["instances"][1]["model"] = json!("dummy.light.other");
        let transport = Staggered(ScriptedTransport::new(vec![
            response(200, INDEX),
            response(200, SPEC),
            response(200, INDEX),
            response(200, &SPEC.replace("Two lights", "New labels")),
            response(200, &next.to_string()),
        ]));
        catalog.lookup(&transport, MODEL, None).await.unwrap();
        if other != MODEL {
            transport
                .0
                .append_response(response(200, &SPEC.replace(URN, OLD)));
        }
        let (a, b) = tokio::join!(
            biased;
            catalog.inspect(&transport, MODEL, Some(URN), true),
            catalog.inspect(&transport, other, None, true)
        );
        let first = a.unwrap().unwrap();
        let second = b.unwrap().unwrap();
        assert!(!first.stale && !second.stale);
        assert_eq!(first.label, "New labels");
        if other == MODEL {
            assert_eq!(second.label, first.label);
        } else {
            assert_eq!(second.urn, OLD);
        }
        let saved = store
            .open(1)
            .lookup(&transport, MODEL, None)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(saved.label, first.label);
        assert_eq!(
            transport.0.finish().len(),
            if other == MODEL { 5 } else { 6 }
        );
    }
}

#[tokio::test]
async fn each_reader_rechecks_its_own_pin_after_a_new_default_release() {
    let mut next: Value = serde_json::from_str(INDEX).unwrap();
    next["instances"][1] = json!({
        "model":MODEL, "type":URN.replace(":10:",":11:"), "version":11
    });
    for first_pinned in [false, true] {
        let store = FakeStore::default();
        let catalog = store.open(0);
        let transport = Staggered(ScriptedTransport::new(vec![
            response(200, INDEX),
            response(200, SPEC),
            response(200, &next.to_string()),
        ]));
        let (a, b, _) = tokio::join!(
            biased;
            catalog.lookup(&transport, MODEL, first_pinned.then_some(URN)),
            catalog.lookup(&transport, MODEL, (!first_pinned).then_some(URN)),
            catalog.inspect(&transport, "dummy.unknown", None, true)
        );
        let (pinned, latest) = if first_pinned { (a, b) } else { (b, a) };
        assert!(latest.is_err());
        assert!(!pinned.unwrap().unwrap().stale);
        let saved = store
            .open(1)
            .lookup(&transport, MODEL, Some(URN))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(saved.urn, URN);
        assert_eq!(transport.0.finish().len(), 3);
    }
}

#[tokio::test]
async fn superseded_in_flight_metadata_is_neither_returned_nor_persisted() {
    let mut ambiguous: Value = serde_json::from_str(INDEX).unwrap();
    ambiguous["instances"][1] = json!({
        "model":MODEL, "type":URN.replace("dummy-demo","other"), "version":10
    });
    for (hint, next) in [
        (Some(URN), INDEX.replace(MODEL, "dummy.other")),
        (None, INDEX.replace("1720000000", "1710000000")),
        (Some(URN), INDEX.replace(",\"ts\":1720000000", "")),
        (None, ambiguous.to_string()),
        (
            None,
            INDEX
                .replace(":2\"", ":11\"")
                .replace("\"version\":2", "\"version\":11"),
        ),
    ] {
        let store = FakeStore::default();
        let catalog = store.open(0);
        let transport = Staggered(ScriptedTransport::new(vec![
            response(200, INDEX),
            response(200, SPEC),
            response(200, &next),
        ]));
        let (late, _) = tokio::join!(
            biased;
            catalog.lookup(&transport, MODEL, hint),
            catalog.inspect(&transport, "dummy.unknown", None, true)
        );
        assert!(late.is_err());
        assert_eq!(transport.0.finish().len(), 3);
        assert_eq!(store.0.lock().unwrap().len(), 1);
    }
}

#[tokio::test]
async fn wrong_identity_even_on_an_incomplete_spec_forbids_fallback_after_restart() {
    let store = FakeStore::default();
    let transport = ScriptedTransport::new(vec![
        response(200, INDEX),
        response(200, SPEC),
        response(200, INDEX),
        response(200, &json!({"type": OLD}).to_string()),
        response(503, "offline"),
    ]);
    let catalog = store.open(0);
    catalog.lookup(&transport, MODEL, Some(URN)).await.unwrap();
    assert!(catalog
        .inspect(&transport, MODEL, Some(URN), true)
        .await
        .is_err());
    assert!(store
        .open(1)
        .lookup(&transport, MODEL, Some(URN))
        .await
        .is_err());
    assert_eq!(transport.finish().len(), 5);
}

#[tokio::test]
async fn one_backoff_across_models_even_for_a_manual_waiter_on_an_early_miss() {
    let store = FakeStore::default();
    let mut catalog = store.open(0);
    let mut index: Value = serde_json::from_str(INDEX).unwrap();
    let other = "dummy.light.other";
    index["instances"][1]["model"] = json!(other);
    let index = index.to_string();
    let transport = ScriptedTransport::new(vec![
        response(200, &index),
        response(200, SPEC),
        response(200, &SPEC.replace(URN, OLD)),
    ]);
    for model in [MODEL, other] {
        catalog.lookup(&transport, model, None).await.unwrap();
    }
    catalog.clock = Some(START + 3600);
    struct Slow(ScriptedTransport);
    impl crate::HttpTransport for Slow {
        type Jar = reqwest::cookie::Jar;
        async fn execute(
            &self,
            req: crate::HttpRequest,
        ) -> Result<crate::HttpResponse, TransportError> {
            tokio::task::yield_now().await;
            self.0.execute(req).await
        }
    }
    let slow = Slow(transport.clone());
    transport.append_response(response(
        200,
        r#"{"instances":[{"model":"dummy.light.demo","version":"broken"}]}"#,
    ));
    let (miss, manual) = tokio::join!(
        biased;
        catalog.lookup(&slow, "dummy.unknown", None),
        catalog.inspect(&slow, MODEL, None, true)
    );
    assert!(miss.is_err());
    assert!(manual.unwrap().unwrap().stale);
    for age in 0..60 {
        catalog.clock = Some(START + 3600 + age);
        for model in [MODEL, other] {
            assert!(
                catalog
                    .lookup(&transport, model, None)
                    .await
                    .unwrap()
                    .unwrap()
                    .stale
            );
        }
    }
    assert_eq!(transport.count(), 4);
    transport.append_failure(TransportError::Connection);
    assert!(
        store
            .open(3601)
            .lookup(&transport, other, None)
            .await
            .unwrap()
            .unwrap()
            .stale
    );
    assert_eq!(transport.count(), 5);
    transport.append_response(response(200, &index));
    transport.append_response(response(200, SPEC));
    assert!(
        !catalog
            .inspect(&transport, MODEL, None, true)
            .await
            .unwrap()
            .unwrap()
            .stale
    );
    assert!(
        !catalog
            .lookup(&transport, other, None)
            .await
            .unwrap()
            .unwrap()
            .stale
    );
    assert_eq!(transport.finish().len(), 7);
}

#[tokio::test]
async fn cold_registry_and_expired_records_retry_once_per_minute() {
    let store = FakeStore::default();
    let mut catalog = store.open(0);
    let transport = ScriptedTransport::default();
    transport.append_failure(TransportError::Connection);
    for _ in 0..5 {
        assert!(catalog.lookup(&transport, MODEL, None).await.is_err());
    }
    assert_eq!(transport.count(), 1);
    catalog.clock = Some(START + 60);
    transport.append_response(response(200, INDEX));
    transport.append_response(response(200, SPEC));
    catalog.lookup(&transport, MODEL, None).await.unwrap();
    for (age, count) in [(7 * DAY, 4), (30 * DAY, 7)] {
        if age == 30 * DAY {
            transport.append_response(response(200, INDEX));
        }
        transport.append_failure(TransportError::Timeout);
        for offset in [0, 1, 59] {
            catalog.clock = Some(START + 60 + age + offset);
            assert!(
                catalog
                    .lookup(&transport, MODEL, None)
                    .await
                    .unwrap()
                    .unwrap()
                    .stale
            );
            assert_eq!(transport.count(), count);
        }
        catalog.clock = Some(START + 120 + age);
        transport.append_response(response(200, if age == 7 * DAY { INDEX } else { SPEC }));
        assert!(
            !catalog
                .lookup(&transport, MODEL, None)
                .await
                .unwrap()
                .unwrap()
                .stale
        );
    }
    assert_eq!(transport.finish().len(), 8);
}

#[tokio::test]
async fn failed_manual_registry_refresh_retries_before_the_miss_budget() {
    let mut index: Value = serde_json::from_str(INDEX).unwrap();
    index["instances"].as_array_mut().unwrap().extend([
        json!({"model":"bad.row","type":URN,"version":"broken"}),
        json!({"model":"bad.conflict","type":URN,"version":10}),
        json!({"model":"bad.conflict","type":URN.replace("dummy-demo","other"),"version":10}),
    ]);
    let missing = URN.replace("dummy-demo", "missing");
    for restart in [false, true] {
        for (model, pin) in [
            ("dummy.unknown", None),
            (MODEL, Some(missing.as_str())),
            ("bad.row", None),
            ("bad.conflict", None),
            (MODEL, None),
        ] {
            let store = FakeStore::default();
            let mut catalog = store.open(0);
            let transport = ScriptedTransport::new(vec![
                response(200, &index.to_string()),
                response(200, SPEC),
                response(503, "offline"),
                response(200, INDEX),
            ]);
            catalog.lookup(&transport, MODEL, None).await.unwrap();
            catalog.clock = Some(START + 10);
            assert!(
                catalog
                    .inspect(&transport, MODEL, None, true)
                    .await
                    .unwrap()
                    .unwrap()
                    .stale
            );
            catalog.clock = Some(START + 69);
            assert!(catalog
                .lookup(&transport, "dummy.unknown", None)
                .await
                .is_err());
            assert!(
                catalog
                    .lookup(&transport, MODEL, None)
                    .await
                    .unwrap()
                    .unwrap()
                    .stale
            );
            assert_eq!(transport.count(), 3);
            if restart {
                catalog = store.open(70);
            }
            catalog.clock = Some(START + 70);
            let recovered = catalog.lookup(&transport, model, pin).await;
            assert_eq!(transport.count(), 4, "model={model}, restart={restart}");
            assert_eq!(
                recovered.unwrap().is_some(),
                model == MODEL && pin.is_none()
            );
            for current in [&catalog, &store.open(71)] {
                assert!(current
                    .lookup(&transport, "dummy.other", None)
                    .await
                    .unwrap()
                    .is_none());
                assert!(
                    !current
                        .lookup(&transport, MODEL, None)
                        .await
                        .unwrap()
                        .unwrap()
                        .stale
                );
            }
            assert_eq!(transport.finish().len(), 4);
        }
    }
}

const ON: &str = r#"{"code":0,"result":[{"did":"d1","siid":2,"piid":1,"code":0,"value":true}]}"#;

#[tokio::test]
async fn automatic_controls_verify_restored_metadata_once_and_respect_backoff() {
    for index_outage in [true, false] {
        let store = FakeStore::default();
        let mi = authenticated(vec![
            inventory(vec![device("d1", "Lamp", MODEL, true)]),
            response(200, INDEX),
            response(200, SPEC),
        ]);
        mi.get_devices(None, Some("ru")).await.unwrap();
        store
            .open(0)
            .lookup(&mi.transport, MODEL, None)
            .await
            .unwrap();
        store.edit(false, |v| {
            v["data"]["spec"]["services"][0]["description"] = json!("Other")
        });
        let mut catalog = store.open(1);
        let target = crate::miot::ReadTarget {
            did: "d1".into(),
            model: MODEL.into(),
            spec_type: None,
        };
        if !index_outage {
            mi.transport.append_response(response(200, INDEX));
        }
        mi.transport.append_response(response(503, "unavailable"));
        // Each fallback still needs a signed response. The second attempt
        // shares backoff, and neither view may authorize any operation.
        for verified in [false, true] {
            if verified {
                catalog.clock = Some(START + 70);
                if index_outage {
                    mi.transport.append_response(response(200, INDEX));
                }
                mi.transport.append_response(response(200, SPEC));
            }
            for _ in 0..2 {
                mi.transport.append_response(response(200, ON));
                let view = mi
                    .read_properties(&catalog, "ru", &target, false, || true)
                    .await
                    .unwrap();
                let view = serde_json::to_value(view).unwrap();
                assert_eq!(view["kind"], "Available");
                assert_eq!(view["verifySpec"], !verified);
                let service = &view["services"][0];
                assert_eq!(service["label"], if verified { "Left" } else { "Other" });
                let row = &service["properties"][0];
                assert_eq!(row["state"]["value"], true);
                assert_eq!(row.get("control").is_some(), verified);
                if !verified {
                    assert!(service.get("actions").is_none());
                    assert!(view.get("lights").is_none());
                }
            }
        }
        assert_eq!(mi.transport.finish().len(), 10);
    }
}

async fn restored_lamp() -> (
    FakeStore,
    crate::tests::fixtures::Client,
    crate::miot::ReadTarget,
) {
    let store = FakeStore::default();
    let mi = authenticated(vec![
        inventory(vec![device("d1", "Lamp", MODEL, true)]),
        response(200, INDEX),
        response(200, SPEC),
    ]);
    mi.get_devices(None, Some("ru")).await.unwrap();
    store
        .open(0)
        .lookup(&mi.transport, MODEL, None)
        .await
        .unwrap();
    let target = crate::miot::ReadTarget {
        did: "d1".into(),
        model: MODEL.into(),
        spec_type: None,
    };
    (store, mi, target)
}

#[tokio::test]
async fn restored_reads_require_fresh_matching_records_and_a_temporary_outage() {
    for case in [
        "invalid-index",
        "invalid-spec",
        "wrong-urn",
        "expired",
        "revoked",
        "corrupt",
        "changed",
        "inspection",
        "not-found",
    ] {
        let (store, mi, target) = restored_lamp().await;
        let catalog = store.open(if case == "expired" { 7 * DAY } else { 1 });
        match case {
            "invalid-index" => mi.transport.append_response(response(200, "invalid")),
            "not-found" => mi.transport.append_response(response(404, "missing")),
            "invalid-spec" | "wrong-urn" => {
                mi.transport.append_response(response(200, INDEX));
                mi.transport.append_response(response(
                    200,
                    if case == "wrong-urn" {
                        r#"{"type":"other"}"#
                    } else {
                        "{}"
                    },
                ));
            }
            "revoked" => mi.transport.append_response(response(
                200,
                &INDEX
                    .replace("\"version\":10", "\"status\":\"withdrawn\",\"version\":10")
                    .replace("\"version\":2", "\"status\":\"withdrawn\",\"version\":2"),
            )),
            "changed" => {
                mi.transport
                    .append_response(response(200, &INDEX.replace("1720000000", "1720000001")));
                mi.transport.append_response(response(503, "unavailable"));
            }
            _ => {
                if case == "corrupt" {
                    store.edit(false, |v| v["data"]["spec"]["type"] = json!("other"));
                }
                mi.transport.append_response(response(503, "unavailable"));
            }
        }
        if case == "inspection" {
            assert!(
                catalog
                    .inspect(&mi.transport, MODEL, None, true)
                    .await
                    .unwrap()
                    .unwrap()
                    .stale
            );
        }
        let view = mi
            .read_properties(&catalog, "ru", &target, false, || true)
            .await
            .unwrap();
        assert!(
            !matches!(view, crate::miot::Readings::Available { .. }),
            "{case}"
        );
        let calls = mi.transport.finish();
        assert!(calls[1..].iter().all(|call| call.method == HttpMethod::Get));
    }
}

#[tokio::test]
async fn retrying_restored_readings_during_an_outage_keeps_only_signed_values() {
    for registry in [true, false] {
        let (store, mi, target) = restored_lamp().await;
        let mut catalog = store.open(1);
        for (at, manual, restart, fetch) in [
            (1, false, false, true),
            (2, true, false, true),
            (30, false, false, false),
            (62, false, false, true),
            (63, false, true, true),
            (66, false, false, false),
            (123, false, false, true),
        ] {
            if restart {
                catalog = store.open(at);
            }
            catalog.clock = Some(START + at);
            if fetch {
                if !registry && (at == 1 || manual || restart) {
                    mi.transport.append_response(response(200, INDEX));
                }
                if at == 123 {
                    if registry {
                        mi.transport.append_response(response(200, INDEX));
                    }
                    mi.transport.append_response(response(200, SPEC));
                } else {
                    mi.transport.append_response(response(503, "offline"));
                }
            }
            mi.transport.append_response(response(200, ON));
            let view = mi
                .read_properties(&catalog, "ru", &target, manual, || true)
                .await
                .unwrap();
            let view = serde_json::to_value(view).unwrap();
            assert_eq!(view["kind"], "Available", "registry={registry} at={at}");
            assert_eq!(view["verifySpec"], at != 123);
            let service = &view["services"][0];
            let row = &service["properties"][0];
            assert_eq!(row["state"]["value"], true);
            assert_eq!(row.get("control").is_some(), at == 123);
            if at != 123 {
                assert!(service.get("actions").is_none() && view.get("lights").is_none());
            }
        }
        mi.transport.finish();
    }
}

#[tokio::test]
async fn outage_never_clears_a_previous_failed_validation_or_retry_marker() {
    for manual in [true, false] {
        for restart in [true, false] {
            let (store, mi, target) = restored_lamp().await;
            mi.transport.append_response(response(404, "missing"));
            mi.transport.append_response(response(503, "unavailable"));
            let mut catalog = store.open(1);
            for at in [1, 62] {
                if restart {
                    catalog = store.open(at);
                }
                catalog.clock = Some(START + at);
                let view = mi
                    .read_properties(&catalog, "ru", &target, manual && at == 1, || true)
                    .await
                    .unwrap();
                assert!(matches!(view, crate::miot::Readings::Stale));
            }
            assert_eq!(mi.transport.finish().len(), 5);
        }
    }
}

fn assert_read_only(view: crate::miot::Readings) {
    let view = serde_json::to_value(view).unwrap();
    assert_eq!(view["kind"], "Available");
    assert_eq!(view["verifySpec"], true);
    let service = &view["services"][0];
    assert_eq!(service["properties"][0]["state"]["value"], true);
    assert!(service.get("actions").is_none() && view.get("lights").is_none());
    assert!(service["properties"][0].get("control").is_none());
}

async fn switch_outage(first_index: bool) {
    let (store, mi, target) = restored_lamp().await;
    let catalog = store.open(1);
    let restarted = store.open(3);
    for (current, registry_outage, retry) in [
        (&catalog, first_index, false),
        (&catalog, !first_index, true),
        (&restarted, true, false),
    ] {
        if !registry_outage {
            mi.transport.append_response(response(200, INDEX));
        }
        mi.transport.append_response(response(503, "unavailable"));
        mi.transport.append_response(response(200, ON));
        assert_read_only(
            mi.read_properties(current, "ru", &target, retry, || true)
                .await
                .unwrap(),
        );
    }
    mi.transport.finish();
}

#[tokio::test]
async fn retry_after_registry_outage_survives_a_spec_outage() {
    switch_outage(true).await;
}

#[tokio::test]
async fn retry_after_spec_outage_survives_a_registry_outage() {
    switch_outage(false).await;
}

#[tokio::test]
async fn retry_joining_a_registry_outage_does_not_invalidate_restored_values() {
    let (store, mi, target) = restored_lamp().await;
    // Yield during the leader's store read to let another client join the GET.
    struct Slow(FakeStore);
    impl Store for Slow {
        async fn read(&self, slot: Slot) -> Option<String> {
            tokio::task::yield_now().await;
            self.0.read(slot).await
        }
        async fn replace(&self, slot: Slot, previous: Option<String>, value: String) {
            self.0.replace(slot, previous, value).await
        }
        async fn size(&self) -> Option<u64> {
            self.0.size().await
        }
        async fn clear(&self) -> bool {
            self.0.clear().await
        }
    }
    let mut catalog = Catalog::new(Slow(store.clone()));
    catalog.clock = Some(START + 1);
    let other = authenticated(vec![
        inventory(vec![device("d1", "Lamp", MODEL, true)]),
        response(200, ON),
    ]);
    other.get_devices(None, Some("ru")).await.unwrap();
    mi.transport.append_response(response(503, "unavailable"));
    mi.transport.append_response(response(200, ON));
    let (first, retry) = tokio::join!(
        biased;
        mi.read_properties(&catalog, "ru", &target, false, || true),
        other.read_properties(&catalog, "ru", &target, true, || true)
    );
    assert_read_only(first.unwrap());
    assert_read_only(retry.unwrap());
    mi.transport.append_response(response(503, "unavailable"));
    mi.transport.append_response(response(200, ON));
    assert_read_only(
        mi.read_properties(&store.open(2), "ru", &target, false, || true)
            .await
            .unwrap(),
    );
    assert_eq!(other.transport.finish().len(), 2);
    assert_eq!(mi.transport.finish().len(), 7);
}

#[tokio::test]
async fn retry_rechecks_a_previously_verified_registry_before_reusing_a_restored_spec() {
    for index in [
        INDEX.replace("1720000000", "1720000001"),
        INDEX.replace("\"version\":10", "\"status\":\"withdrawn\",\"version\":10"),
        "malformed".into(),
    ] {
        let (store, mi, target) = restored_lamp().await;
        let catalog = store.open(1);
        mi.transport.append_response(response(200, INDEX));
        mi.transport.append_response(response(503, "unavailable"));
        mi.transport.append_response(response(200, ON));
        assert_read_only(
            mi.read_properties(&catalog, "ru", &target, false, || true)
                .await
                .unwrap(),
        );
        mi.transport.append_response(response(200, &index));
        if index != "malformed" {
            mi.transport.append_response(response(503, "unavailable"));
        }
        let next = mi
            .read_properties(&catalog, "ru", &target, true, || true)
            .await
            .unwrap();
        assert!(!matches!(next, crate::miot::Readings::Available { .. }));
        let calls = mi.transport.finish();
        assert!(calls[6].url.ends_with("/instances"));
        assert!(calls[6..].iter().all(|r| r.method == HttpMethod::Get));
    }
}

// An hourly miss for another model can fail for its own reasons. A sibling
// that reused the verified registry may still fall back when its own spec
// refresh hits an outage, but it never receives a grant.
#[tokio::test]
async fn unrelated_registry_failure_leaves_a_sibling_spec_outage_read_only() {
    use crate::miot::{ReadTarget, Readings};
    let target = |did: &str, pin: Option<&str>| ReadTarget {
        did: did.into(),
        model: MODEL.into(),
        spec_type: pin.map(Into::into),
    };
    for failure in ["not-found", "interrupted", "outage"] {
        let store = FakeStore::default();
        let mut pinned = device("d2", "Pinned", MODEL, true);
        pinned["spec_type"] = json!(OLD);
        let mi = authenticated(vec![
            inventory(vec![device("d1", "Lamp", MODEL, true), pinned]),
            response(200, INDEX),
            response(200, SPEC),
            response(200, &SPEC.replace(URN, OLD)),
        ]);
        mi.get_devices(None, Some("ru")).await.unwrap();
        let boot = store.open(0);
        boot.lookup(&mi.transport, MODEL, None).await.unwrap();
        boot.lookup(&mi.transport, MODEL, Some(OLD)).await.unwrap();
        mi.transport.finish();

        // This process verifies the registry and the default release only.
        let mut catalog = store.open(1);
        for body in [INDEX, SPEC, ON] {
            mi.transport.append_response(response(200, body));
        }
        let lamp = mi
            .read_properties(&catalog, "ru", &target("d1", None), false, || true)
            .await
            .unwrap();
        assert!(matches!(
            lamp,
            Readings::Available {
                verify_spec: false,
                ..
            }
        ));

        catalog.clock = Some(START + 2 + 3600);
        match failure {
            "not-found" => mi.transport.append_response(response(404, "missing")),
            "interrupted" => mi.transport.append_failure(TransportError::Response),
            _ => mi.transport.append_response(response(503, "offline")),
        }
        assert!(catalog
            .lookup(&mi.transport, "dummy.light.other", None)
            .await
            .is_err());

        // The pinned spec was restored, so it needs its own GET.
        mi.transport.append_response(response(503, "offline"));
        mi.transport
            .append_response(response(200, &ON.replace("d1", "d2")));
        let view = mi
            .read_properties(&catalog, "ru", &target("d2", Some(OLD)), false, || true)
            .await
            .unwrap();
        assert_read_only(view);
        mi.transport.append_response(response(200, ON));
        let lamp = mi
            .read_properties(&catalog, "ru", &target("d1", None), false, || true)
            .await
            .unwrap();
        assert!(matches!(
            lamp,
            Readings::Available {
                verify_spec: false,
                ..
            }
        ));
        let calls = mi.transport.finish();
        assert_eq!(calls.len(), 7, "{failure}");
        assert!(calls.iter().all(|call| !call.url.contains("/prop/set")));

        // An explicit inspection refresh still invalidates the fallback.
        catalog.clock = Some(START + 3 + 3600);
        mi.transport.append_response(response(503, "offline"));
        assert!(
            catalog
                .inspect(&mi.transport, MODEL, Some(OLD), true)
                .await
                .unwrap()
                .unwrap()
                .stale
        );
        let view = mi
            .read_properties(&catalog, "ru", &target("d2", Some(OLD)), false, || true)
            .await
            .unwrap();
        assert!(matches!(view, Readings::Stale), "{failure}");
        mi.transport.finish();
    }
}

#[tokio::test]
async fn local_adjustments_need_a_unique_trusted_power_reading() {
    use crate::miot::{local::Rows, ReadTarget};
    for case in ["duplicate", "foreign", "read-only"] {
        let mut doc: Value = serde_json::from_str(SPEC).unwrap();
        doc["services"].as_array_mut().unwrap().truncate(1);
        let properties = doc["services"][0]["properties"].as_array_mut().unwrap();
        match case {
            "duplicate" => {
                let mut other = properties[0].clone();
                other["iid"] = json!(5);
                other["description"] = json!("Auxiliary");
                properties.push(other);
            }
            "foreign" => {
                properties[0]["type"] =
                    json!("urn:miot-spec-v2:property:on:00000006:other-product:1");
            }
            _ => properties[0]["access"] = json!(["read"]),
        }
        let transport =
            ScriptedTransport::new(vec![response(200, INDEX), response(200, &doc.to_string())]);
        let catalog = FakeStore::default().open(0);
        let target = ReadTarget {
            did: "100000001".into(),
            model: MODEL.into(),
            spec_type: Some(URN.into()),
        };
        let plan = catalog
            .local_plan(&transport, &target, false, true)
            .await
            .unwrap();
        let mut batch = plan.batches(&target).pop().unwrap();
        for item in batch.as_array_mut().unwrap() {
            item["code"] = json!(0);
            item["value"] = match item["piid"].as_u64().unwrap() {
                1 => json!(case != "duplicate"),
                5 => json!(true),
                3 => json!(70),
                _ => json!(0),
            };
        }
        let rows: Rows = serde_json::from_value(batch).unwrap();
        let services = plan.decode(&target, vec![rows]).unwrap();
        let (report, _) = plan.issue(&catalog, &target, services).unwrap();
        let report = serde_json::to_value(report).unwrap();
        let rows = &report["services"][0]["properties"];
        assert!(rows[0].get("control").is_none());
        assert_eq!(rows[1]["piid"], 3);
        assert_eq!(
            rows[1].get("control").is_some(),
            case == "read-only",
            "{case}"
        );
        transport.finish();
    }
}

#[tokio::test]
async fn local_retry_bypasses_a_failed_check_but_reuses_a_verified_registry() {
    let transport = ScriptedTransport::new(vec![
        response(200, INDEX),
        response(503, "unavailable"),
        response(200, SPEC),
    ]);
    let catalog = FakeStore::default().open(0);
    let target = crate::miot::ReadTarget {
        did: "100000001".into(),
        model: MODEL.into(),
        spec_type: Some(URN.into()),
    };
    for retry in [false, false, true] {
        let plan = catalog.local_plan(&transport, &target, retry, true).await;
        assert_eq!(plan.is_some(), retry);
    }
    assert_eq!(transport.finish().len(), 3);
}

#[tokio::test]
async fn local_light_batches_preserve_property_ids_and_expire_without_reloading() {
    use crate::miot::{local::Rows, Change, ReadTarget};
    let mut doc: Value = serde_json::from_str(SPEC).unwrap();
    doc["services"].as_array_mut().unwrap().truncate(1);
    let properties = doc["services"][0]["properties"].as_array_mut().unwrap();
    for iid in 5..=9 {
        properties.push(json!({"iid":iid,"type":format!("urn:dummy-spec:property:counter-{iid}:00000022:dummy-demo:1"),
            "format":"uint8","access":["read"]}));
    }
    let transport =
        ScriptedTransport::new(vec![response(200, INDEX), response(200, &doc.to_string())]);
    let mut catalog = FakeStore::default().open(0);
    let target = ReadTarget {
        did: "100000001".into(),
        model: MODEL.into(),
        spec_type: Some(URN.into()),
    };
    let plan = catalog
        .local_plan(&transport, &target, false, false)
        .await
        .unwrap();
    // Retrying a missing LAN peer must not invalidate another card's plan.
    assert!(catalog
        .local_plan(&transport, &target, true, true)
        .await
        .is_some());
    assert!(plan.current(&catalog, &target));
    let batches = plan.batches(&target);
    assert_eq!(
        batches
            .iter()
            .map(|b| b.as_array().unwrap().len())
            .collect::<Vec<_>>(),
        [6, 2]
    );
    let replies: Vec<Rows> = batches
        .into_iter()
        .map(|mut batch| {
            for item in batch.as_array_mut().unwrap() {
                item["code"] = json!(0);
                item["value"] = match item["piid"].as_u64().unwrap() {
                    1 => json!(true),
                    3 => json!(70),
                    _ => json!(0),
                };
            }
            serde_json::from_value(batch).unwrap()
        })
        .collect();
    let services = plan.decode(&target, replies).unwrap();
    assert_eq!(services.len(), 1);
    assert_eq!(services[0].properties.len(), 8);
    let (report, view) = plan.issue(&catalog, &target, services).unwrap();
    let report = serde_json::to_value(report).unwrap();
    let service = &report["services"][0];
    assert!(service.get("actions").is_none());
    assert!(service["properties"][2].get("control").is_none());
    let mut change = Change {
        target,
        siid: 2,
        piid: 3,
        value: json!(42),
        ticket: service["properties"][1]["control"]["ticket"]
            .as_str()
            .unwrap()
            .to_owned(),
    };
    assert!(view.validate(&catalog, &change).is_ok());
    change.value = json!(101);
    assert!(matches!(
        view.validate(&catalog, &change),
        Err(crate::miot::WriteResult::Invalid)
    ));
    catalog.clock = Some(START + 300);
    assert!(!view.current(&catalog, &change.target));
    assert_eq!(transport.finish().len(), 2);
}

fn local_lamp() -> crate::miot::ReadTarget {
    crate::miot::ReadTarget {
        did: "100000001".into(),
        model: MODEL.into(),
        spec_type: Some(URN.into()),
    }
}

#[tokio::test]
async fn local_registry_outage_keeps_original_age_and_backoff_but_never_survives_restart() {
    let target = local_lamp();
    let store = FakeStore::default();
    let mut catalog = store.open(0);
    let transport = ScriptedTransport::new(vec![
        response(200, INDEX),
        response(200, SPEC),
        response(503, "offline"),
    ]);
    let before = catalog
        .local_plan(&transport, &target, false, true)
        .await
        .unwrap();
    catalog.clock = Some(START + 7 * DAY - 30);
    assert!(
        catalog
            .inspect(&transport, MODEL, Some(URN), true)
            .await
            .unwrap()
            .unwrap()
            .stale
    );
    for seconds in [0, 29, 30, 59] {
        catalog.clock = Some(START + 7 * DAY - 30 + seconds);
        assert_eq!(before.current(&catalog, &target), seconds < 30);
        assert_eq!(
            catalog
                .local_plan(&transport, &target, false, true)
                .await
                .is_some(),
            seconds < 30
        );
    }
    assert_eq!(transport.count(), 3);
    // The same stored bytes cannot authorize a local plan in another process.
    transport.append_failure(TransportError::Connection);
    assert!(store
        .open(7 * DAY - 1)
        .local_plan(&transport, &target, false, true)
        .await
        .is_none());
    catalog.clock = Some(START + 7 * DAY + 30);
    transport.append_response(response(200, INDEX));
    let recovered = catalog
        .local_plan(&transport, &target, false, true)
        .await
        .unwrap();
    assert!(!before.current(&catalog, &target));
    assert!(recovered.current(&catalog, &target));
    assert_eq!(transport.finish().len(), 5);
}

#[tokio::test]
async fn registry_outage_cannot_override_a_spec_failure_or_invalid_registry() {
    let target = local_lamp();
    for failure in ["spec", "invalid", "malformed", "withdrawn"] {
        let catalog = FakeStore::default().open(0);
        let transport = ScriptedTransport::new(vec![response(200, INDEX), response(200, SPEC)]);
        let plan = catalog
            .local_plan(&transport, &target, false, true)
            .await
            .unwrap();
        match failure {
            "spec" => {
                transport.append_response(response(200, INDEX));
                transport.append_response(response(503, "offline"));
            }
            "invalid" => transport.append_response(response(404, "missing")),
            "malformed" => transport.append_response(response(200, "{")),
            _ => transport.append_response(response(200, &INDEX.replace(MODEL, "other.model"))),
        }
        let _ = catalog.inspect(&transport, MODEL, Some(URN), true).await;
        assert!(!plan.current(&catalog, &target));
        transport.append_failure(TransportError::Timeout);
        let _ = catalog.inspect(&transport, "other.peer", None, true).await;
        assert!(!plan.current(&catalog, &target));
        assert!(
            catalog
                .local_plan(&transport, &target, false, true)
                .await
                .is_none(),
            "{failure}"
        );
        transport.finish();
    }
}

#[tokio::test]
async fn registry_outage_does_not_extend_the_local_spec_lifetime() {
    let target = local_lamp();
    let mut catalog = FakeStore::default().open(0);
    let transport = ScriptedTransport::new(vec![
        response(200, INDEX),
        response(200, SPEC),
        response(200, INDEX),
        response(503, "offline"),
    ]);
    catalog
        .local_plan(&transport, &target, false, true)
        .await
        .unwrap();
    catalog.clock = Some(START + 30 * DAY - 1);
    let plan = catalog
        .local_plan(&transport, &target, false, true)
        .await
        .unwrap();
    let _ = catalog.inspect(&transport, "other.peer", None, true).await;
    assert!(plan.current(&catalog, &target));
    catalog.clock = Some(START + 30 * DAY);
    assert!(!plan.current(&catalog, &target));
    assert!(catalog
        .local_plan(&transport, &target, false, true)
        .await
        .is_none());
    transport.finish();
}

#[tokio::test]
async fn cancelled_spec_refresh_retires_the_target_even_with_an_identical_index() {
    let transport = Staggered(ScriptedTransport::new(vec![
        response(200, INDEX),
        response(200, SPEC),
        response(200, INDEX),
        response(200, SPEC),
    ]));
    let catalog = FakeStore::default().open(0);
    let target = local_lamp();
    let plan = catalog
        .local_plan(&transport, &target, false, true)
        .await
        .unwrap();
    assert!(plan.current(&catalog, &target));
    tokio::select! {
        biased;
        _ = catalog.inspect(&transport, MODEL, None, true) => panic!("spec already returned"),
        _ = std::future::ready(()) => assert!(!plan.current(&catalog, &target)),
    }
    assert!(!plan.current(&catalog, &target));
    assert_eq!(transport.0.finish().len(), 4);
}
