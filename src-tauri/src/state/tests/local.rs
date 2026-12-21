//! One scripted bulb, home network and cloud. Nothing leaves the process.
use super::*;
use crate::lan::fake::{Behavior, Home};
use miio::miot::{LightChange, LightField};
use miio::transport::HttpBody;
use std::path::PathBuf;

mod properties;

const DID: &str = "100000001";
const BULB: &str = "yeelink.light.color5";
const USER: u64 = 123456;

#[derive(Default)]
struct Cloud {
    /// power, bright, ct, rgb, as the cloud last heard them.
    props: Value,
    // Extended signed property fixtures, ordered by request.
    extra_fields: u32,
    spec: Option<Value>,
    batches: std::collections::VecDeque<Value>,
    inventory: Vec<Value>,
    down: bool,
    catalog_down: bool,
    catalog_calls: usize,
    stall_setting: bool,
    hold_reply: bool,
    lan: String,
    reads: usize,
    changes: Vec<String>,
    /// Every request about one device, which LAN only never makes.
    calls: usize,
    /// Runs once, after the cloud received a request and before it answers.
    meanwhile: Option<Box<dyn FnOnce() + Send>>,
}

fn device(did: &str, model: &str) -> Value {
    json!({
        "did":did,"name":"Lamp","model":model,"isOnline":true,"adminFlag":1,"bssid":"",
        "desc":"","extra":{},"family_id":0,"latitude":"","longitude":"",
        "localip":"192.168.1.20","mac":"04:CF:8C:01:02:03","p2p_id":"","parent_id":"",
        "parent_model":"","pd_id":0,"permitLevel":16,"pid":"0","reset_flag":0,"rssi":0,
        "shareFlag":0,"show_mode":0,"ssid":"SENTINEL","token":"11111111111111111111111111111111","uid":USER
    })
}

fn decode(text: &str) -> String {
    let mut bytes = text.bytes();
    let mut out = Vec::new();
    while let Some(b) = bytes.next() {
        out.push(match b {
            b'%' => {
                let hex = [bytes.next().unwrap(), bytes.next().unwrap()];
                u8::from_str_radix(std::str::from_utf8(&hex).unwrap(), 16).unwrap()
            }
            b => b,
        });
    }
    String::from_utf8(out).unwrap()
}

impl Cloud {
    fn answer(&mut self, request: &HttpRequest) -> Option<HttpResponse> {
        if self.down {
            return None;
        }
        if request.url.contains("miot-spec.org") {
            self.catalog_calls += 1;
            if self.catalog_down {
                return None;
            }
            if let Some(spec) = &self.spec {
                let doc = if request.url.ends_with("/instances") {
                    let version: u32 = spec["type"]
                        .as_str()
                        .unwrap()
                        .split(':')
                        .nth(6)
                        .unwrap()
                        .parse()
                        .unwrap();
                    json!({"instances":[{"model":self.inventory[0]["model"],"type":spec["type"],"version":version}]})
                } else {
                    assert!(request.url.ends_with("/instance"));
                    spec.clone()
                };
                return Some(response(&doc.to_string()));
            }
            if self
                .inventory
                .first()
                .is_some_and(|d| d["model"] == properties::MODEL)
            {
                return Some(response(
                    &properties::catalog(request, self.extra_fields).to_string(),
                ));
            }
            return Some(response(
                r#"{"instances":[{"model":"a.b.c","version":1,"type":"urn:miot-spec-v2:device:light:0000A001:a-b:1"}]}"#,
            ));
        }
        let HttpBody::Raw { data, .. } = &request.body else {
            panic!("unsigned request")
        };
        let data = data.split('&').find_map(|p| p.strip_prefix("data="));
        let data: Value = serde_json::from_str(&decode(data.unwrap())).unwrap();
        let result = if request.url.ends_with("/home/device_list") {
            json!({"list":self.inventory})
        } else if request.url.ends_with("/miotspec/prop/get") {
            self.calls += 1;
            self.batches
                .pop_front()
                .unwrap_or_else(|| properties::rows(1))
        } else {
            assert!(request.url.ends_with(&format!("/home/rpc/{DID}")));
            self.calls += 1;
            if let Some(meanwhile) = self.meanwhile.take() {
                meanwhile();
            }
            let names = ["power", "bright", "ct", "rgb"];
            let params = data["params"].as_array().unwrap();
            match data["method"].as_str().unwrap() {
                "get_prop" if params[0] == "lan_ctrl" => json!([self.lan]),
                "set_ps" => {
                    self.lan = params[1].as_str().unwrap().into();
                    json!(["ok"])
                }
                "get_prop" => {
                    self.reads += 1;
                    let read = |name: &Value| {
                        let slot = names.iter().position(|n| name == n).unwrap();
                        self.props[slot].clone()
                    };
                    params.iter().map(read).collect()
                }
                method => {
                    self.changes.push(format!("{method} {}", params[0]));
                    let slot = match method {
                        "set_power" => 0,
                        "set_bright" => 1,
                        "set_ct_abx" => 2,
                        _ => 3,
                    };
                    self.props[slot] = match &params[0] {
                        Value::String(s) => json!(s),
                        n => json!(n.to_string()),
                    };
                    json!(["ok"])
                }
            }
        };
        Some(response(&json!({"code":0,"result":result}).to_string()))
    }
}

struct Rig {
    state: Arc<AppState<Mock>>,
    home: Arc<Home>,
    cloud: Arc<Mutex<Cloud>>,
    dir: PathBuf,
    info: SessionInfo,
}

impl Drop for Rig {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn target() -> ReadTarget {
    ReadTarget {
        did: DID.into(),
        model: BULB.into(),
        spec_type: None,
    }
}

impl Rig {
    async fn new(remember: bool) -> Self {
        let dir = std::env::temp_dir().join(format!("mi-home-toolkit-test-{}", Uuid::new_v4()));
        Self::start(remember, Home::new(), Arc::default(), dir, USER).await
    }

    async fn start(
        remember: bool,
        home: Arc<Home>,
        store: Arc<FakeStore>,
        dir: PathBuf,
        user: u64,
    ) -> Self {
        let (mut app, _) = TestApp::start_on(store.clone(), home.clone(), Some(dir.clone())).await;
        // The credential queue runs on real threads, so a paused clock could
        // jump past the sign-in deadline while they work.
        tokio::time::resume();
        let task = app.sign_in(attempt(1), "de", remember);
        app.respond_login(user, "SENTINEL").await;
        let info = bounded(task).await.unwrap().unwrap();
        tokio::time::pause();
        let cloud = Arc::new(Mutex::new(Cloud {
            props: json!(["on", "10", "3000", "255"]),
            inventory: vec![device(DID, BULB)],
            lan: "0".into(),
            ..Cloud::default()
        }));
        let TestApp {
            state,
            mut requests,
            ..
        } = app;
        let answers = cloud.clone();
        tokio::spawn(async move {
            while let Some((request, reply)) = requests.recv().await {
                if answers.lock().unwrap().stall_setting
                    && request.url.ends_with(&format!("/home/rpc/{DID}"))
                {
                    tokio::time::sleep(Duration::from_secs(20)).await;
                }
                let mut cloud = answers.lock().unwrap();
                if let Some(answer) = cloud.answer(&request) {
                    if std::mem::take(&mut cloud.hold_reply) {
                        tokio::spawn(async move {
                            tokio::time::sleep(Duration::from_secs(20)).await;
                            assert!(reply.send(answer).is_err());
                        });
                    } else {
                        let _ = reply.send(answer);
                    }
                }
            }
        });
        let rig = Self {
            state,
            home,
            cloud,
            dir,
            info,
        };
        rig.list().await;
        rig
    }

    async fn list(&self) {
        self.state.get_devices(self.info.id).await.unwrap();
    }

    async fn read(&self) -> Value {
        let report = self.state.report(self.info.id, &target(), false).await;
        serde_json::to_value(report.unwrap()).unwrap()
    }

    async fn local(&self) -> Value {
        let view = self.read().await;
        assert_eq!(view["local"], "Active");
        view
    }

    async fn write(&self, view: &Value, field: LightField, value: Value) -> Value {
        let row = row(view, field);
        let change = LightChange {
            target: target(),
            field,
            ticket: row["control"]["ticket"].as_str().unwrap().into(),
            value,
        };
        let written = self.state.change_light(self.info.id, &change).await;
        serde_json::to_value(written.unwrap()).unwrap()
    }

    fn sent(&self) -> Vec<String> {
        self.home.bulb.lock().unwrap().changes.clone()
    }

    fn cloud_sent(&self) -> Vec<String> {
        self.cloud.lock().unwrap().changes.clone()
    }

    fn behave(&self, behavior: Behavior) {
        self.home.bulb.lock().unwrap().behavior = behavior;
    }
}

fn row(view: &Value, field: LightField) -> &Value {
    let name = serde_json::to_value(field).unwrap();
    let rows = view["lights"].as_array().unwrap();
    rows.iter().find(|row| row["field"] == name).unwrap()
}

use LightField::{Brightness, Power, Rgb, Temperature};

#[tokio::test(start_paused = true)]
async fn an_owned_bulb_answers_and_changes_without_the_cloud() {
    let rig = Rig::new(false).await;
    let reads = rig.cloud.lock().unwrap().reads;
    let view = rig.local().await;
    assert_eq!(row(&view, Brightness)["state"]["value"], 64);
    assert_eq!(row(&view, Temperature)["state"]["value"], 4000);
    assert_eq!(row(&view, Rgb)["inactive"], true);
    assert!(row(&view, Temperature).get("inactive").is_none());

    let changed = rig.write(&view, Brightness, json!(50)).await;
    assert_eq!(changed["kind"], "Acknowledged");
    assert_eq!(changed["check"]["kind"], "Matched");
    // The reply carries the whole next view. Every control works at once.
    let view = &changed["view"];
    assert_eq!(view["local"], "Active");
    let changed = rig.write(view, Temperature, json!(6500)).await;
    let changed = rig.write(&changed["view"], Rgb, json!(255)).await;
    assert_eq!(row(&changed["view"], Temperature)["inactive"], true);
    let changed = rig.write(&changed["view"], Power, json!(false)).await;
    for field in [Brightness, Temperature, Rgb] {
        let off = row(&changed["view"], field);
        assert!(off.get("control").is_none());
        assert_eq!(off["state"]["kind"], "Value");
    }
    assert_eq!(
        rig.sent(),
        [
            "set_bright 50",
            "set_ct_abx 6500",
            "set_rgb 255",
            "set_power off"
        ]
    );
    assert_eq!(rig.home.connects(), 5);
    assert_eq!(rig.cloud.lock().unwrap().reads, reads);
    assert!(rig.cloud_sent().is_empty());
}

#[tokio::test(start_paused = true)]
async fn rapid_changes_do_not_block_the_next_write_or_status_read() {
    let rig = Rig::new(false).await;
    assert!(rig.state.set_lan_only(true));
    let reads = rig.cloud.lock().unwrap().reads;
    let mut view = rig.local().await;
    for level in 20..50 {
        let changed = rig.write(&view, Brightness, json!(level)).await;
        assert_eq!(changed["kind"], "Acknowledged", "brightness {level}");
        view = changed["view"].clone();
        assert_eq!(row(&view, Brightness)["state"]["value"], level);
    }
    let latest = rig.local().await;
    assert_eq!(row(&latest, Brightness)["state"]["value"], 49);
    assert_eq!(rig.sent().len(), 30);
    assert_eq!(rig.cloud.lock().unwrap().reads, reads);
    assert!(rig.cloud_sent().is_empty());
}

#[tokio::test(start_paused = true)]
async fn the_same_stored_color_is_a_change_while_the_light_is_white() {
    let rig = Rig::new(false).await;
    let view = rig.local().await;
    let color = row(&view, Rgb)["state"]["value"].clone();
    let changed = rig.write(&view, Rgb, color.clone()).await;
    assert_eq!(changed["check"]["kind"], "Matched");
    let again = rig.write(&changed["view"], Rgb, color).await;
    assert_eq!(again["kind"], "Invalid");
    assert_eq!(rig.sent(), ["set_rgb 65280"]);
}

#[tokio::test(start_paused = true)]
async fn recall_requires_the_same_opposite_mode_at_preflight() {
    for (field, mode, stored) in [(Rgb, "2", 65280), (Temperature, "1", 4000)] {
        for (before, after, accept) in [
            (mode, "3", false),
            (mode, "", false),
            ("3", "3", false),
            (mode, mode, true),
        ] {
            let rig = Rig::new(false).await;
            rig.home.bulb.lock().unwrap().props[4] = before.into();
            let view = rig.local().await;
            rig.home.bulb.lock().unwrap().props[4] = after.into();
            let result = rig.write(&view, field, json!(stored)).await;
            assert_eq!(
                result["kind"],
                if accept { "Acknowledged" } else { "Stale" }
            );
            assert_eq!(rig.sent().len(), usize::from(accept));
        }
        // Picking a different value is an explicit adjustment, even in mode 3.
        let rig = Rig::new(false).await;
        rig.home.bulb.lock().unwrap().props[4] = "3".into();
        let view = rig.local().await;
        let result = rig.write(&view, field, json!(stored + 1)).await;
        assert_eq!(result["check"]["kind"], "Matched");
        assert_eq!(rig.sent().len(), 1);
    }
}

async fn retry_once(rig: &Rig, first: Value, field: LightField, value: Value) -> Value {
    assert_eq!(first["kind"], "Unsent");
    let view = rig.read().await;
    assert_eq!(view["local"], "Cooldown");
    rig.write(&view, field, value).await
}

#[tokio::test(start_paused = true)]
async fn an_unavailable_bulb_takes_exactly_one_cloud_change() {
    let rig = Rig::new(false).await;
    let view = rig.local().await;
    *rig.home.reachable.lock().unwrap() = false;
    let first = rig.write(&view, Brightness, json!(50)).await;
    let second = retry_once(&rig, first, Brightness, json!(50)).await;
    assert_eq!(second["check"]["kind"], "Matched");
    assert!(rig.sent().is_empty());
    assert_eq!(rig.cloud_sent(), ["set_bright 50"]);
    // Later reads go straight to the cloud instead of waiting again.
    let connects = rig.home.connects();
    let started = tokio::time::Instant::now();
    assert_eq!(rig.read().await["local"], "Cooldown");
    assert!(started.elapsed() < Duration::from_millis(50));
    assert_eq!(rig.home.connects(), connects);
}

#[tokio::test(start_paused = true)]
async fn a_lost_or_silent_acknowledgement_is_never_repeated() {
    for behavior in [Behavior::LoseReply, Behavior::Silent] {
        let rig = Rig::new(false).await;
        let view = rig.local().await;
        rig.behave(behavior);
        let result = rig.write(&view, Brightness, json!(50)).await;
        assert_eq!(result["kind"], "Unknown");
        // The spent ticket cannot send again on either route.
        let again = rig.write(&view, Brightness, json!(50)).await;
        assert_eq!(again["kind"], "Stale");
        // A read reconciles what the bulb now shows.
        let view = rig.local().await;
        assert_eq!(row(&view, Brightness)["state"]["value"], 50);
        assert_eq!(rig.sent(), ["set_bright 50"]);
        assert!(rig.cloud_sent().is_empty());
    }
}

#[tokio::test(start_paused = true)]
async fn rejection_and_a_lost_check_keep_their_own_meaning() {
    let rig = Rig::new(false).await;
    let view = rig.local().await;
    rig.behave(Behavior::Reject);
    let result = rig.write(&view, Brightness, json!(50)).await;
    assert_eq!(result, json!({"kind":"Rejected"}));
    let view = rig.local().await;
    rig.behave(Behavior::LoseCheck);
    let result = rig.write(&view, Brightness, json!(50)).await;
    assert_eq!(
        result,
        json!({"kind":"Acknowledged","pending":false,"check":{"kind":"Unavailable"}})
    );
    assert_eq!(rig.sent().len(), 2);
    assert!(rig.cloud_sent().is_empty());
}

#[tokio::test(start_paused = true)]
async fn identity_and_route_failures_never_send_a_setter() {
    for behavior in [
        Behavior::OtherDevice,
        Behavior::WrongToken,
        Behavior::RouteChanged,
        Behavior::MoveAfterRead,
    ] {
        let rig = Rig::new(false).await;
        rig.state.set_lan_only(true);
        let view = rig.local().await;
        rig.behave(behavior);
        assert_eq!(
            rig.write(&view, Brightness, json!(51)).await["kind"],
            "Unsent"
        );
        assert_eq!(rig.read().await["kind"], "LanOnly");
        assert_eq!(rig.calls(), 0);
        assert!(rig.sent().is_empty());
        rig.behave(Behavior::Normal);
        tokio::time::advance(Duration::from_secs(11)).await;
        rig.local().await;
    }
}

#[tokio::test(start_paused = true)]
async fn a_new_inventory_or_changed_power_invalidates_old_choices() {
    let rig = Rig::new(false).await;
    let view = rig.local().await;
    rig.cloud.lock().unwrap().inventory[0]["localip"] = json!("192.168.1.21");
    rig.list().await;
    assert_eq!(
        rig.write(&view, Brightness, json!(51)).await["kind"],
        "Stale"
    );
    let view = rig.local().await;
    rig.home.bulb.lock().unwrap().props[0] = "off".into();
    assert_eq!(
        rig.write(&view, Brightness, json!(51)).await["kind"],
        "Stale"
    );
    assert!(rig.sent().is_empty());
}

#[tokio::test(start_paused = true)]
async fn session_changes_end_local_authority_at_once() {
    for change in ["country", "reload", "logout", "account"] {
        let rig = Rig::new(true).await;
        let view = rig.local().await;
        let mut id = rig.info.id;
        match change {
            "country" => {
                let info = rig.state.set_country(id, "us".into()).await.unwrap();
                id = info.id;
            }
            "reload" => {
                id = rig
                    .state
                    .frontend_ready()
                    .await
                    .unwrap()
                    .session
                    .unwrap()
                    .id
            }
            "logout" => rig.state.logout(attempt(2)).await.unwrap(),
            _ => {
                let account = rig.info.account.unwrap();
                rig.state.forget(attempt(2), account).await.unwrap();
            }
        }
        let row = row(&view, Brightness);
        let change_light = |id| {
            let change = LightChange {
                target: target(),
                field: Brightness,
                ticket: row["control"]["ticket"].as_str().unwrap().into(),
                value: json!(50),
            };
            let state = rig.state.clone();
            async move { state.change_light(id, &change).await }
        };
        let result = change_light(id).await;
        match change {
            "logout" => assert!(matches!(result, Err(StaleSession))),
            _ => assert!(matches!(
                result.unwrap().result,
                miio::miot::WriteResult::Stale
            )),
        }
        assert!(rig.sent().is_empty(), "{change}");
        assert!(rig.cloud_sent().is_empty(), "{change}");
    }
}

#[tokio::test(start_paused = true)]
async fn a_change_in_flight_is_not_published_to_the_next_session() {
    let rig = Rig::new(false).await;
    let view = rig.local().await;
    rig.behave(Behavior::Silent);
    let write = rig.write(&view, Brightness, json!(50));
    let interrupt = async {
        tokio::time::sleep(Duration::from_millis(100)).await;
        rig.state.frontend_ready().await.unwrap()
    };
    let change = LightChange {
        target: target(),
        field: Brightness,
        ticket: row(&view, Brightness)["control"]["ticket"]
            .as_str()
            .unwrap()
            .into(),
        value: json!(50),
    };
    drop(write);
    let (result, _) = tokio::join!(rig.state.change_light(rig.info.id, &change), interrupt);
    assert!(matches!(result, Err(StaleSession)));
    assert_eq!(rig.sent(), ["set_bright 50"]);
    assert!(rig.cloud_sent().is_empty());
}

#[tokio::test(start_paused = true)]
async fn only_the_owners_own_wifi_bulb_is_ever_local() {
    let rig = Rig::new(false).await;
    rig.state.set_lan_only(true);
    for (field, value) in [
        ("shareFlag", json!(1)),
        ("uid", json!(7)),
        ("pid", json!("3")),
        ("pid", json!("17")),
        ("parent_id", json!("1")),
        ("localip", json!("8.8.8.8")),
        ("localip", json!("")),
        ("token", json!("")),
        ("token", json!("invalid")),
        ("token", json!("0".repeat(32))),
        ("token", json!("f".repeat(32))),
        ("token", json!("z".repeat(32))),
        ("did", json!("0100000001")),
        ("did", json!("4294967295")),
        ("did", json!("0")),
        ("model", json!("yeelink.light.color7")),
    ] {
        let mut changed = device(DID, BULB);
        changed[field] = value;
        rig.cloud.lock().unwrap().inventory = vec![changed];
        let rows = rig.state.get_devices(rig.info.id).await.unwrap();
        assert!(
            serde_json::to_value(rows).unwrap()[0]
                .get("localControl")
                .is_none(),
            "{field}"
        );
        assert!(rig.read().await.get("local").is_none(), "{field}");
    }
    rig.cloud.lock().unwrap().inventory = vec![device(DID, BULB), device(DID, BULB)];
    let rows = rig.state.get_devices(rig.info.id).await.unwrap();
    for row in rows {
        assert!(serde_json::to_value(row)
            .unwrap()
            .get("localControl")
            .is_none());
    }
    assert!(rig.read().await.get("local").is_none());
    assert_eq!(rig.home.connects(), 0);
}

#[tokio::test(start_paused = true)]
async fn offline_apartments_sharing_an_address_require_a_fresh_local_reply() {
    for only in [false, true] {
        let rig = Rig::new(false).await;
        rig.state.set_lan_only(only);
        let mut old = device(DID, BULB);
        old["isOnline"] = json!(false);
        let mut other = device("100000002", BULB);
        other["token"] = json!("22".repeat(16));
        rig.cloud.lock().unwrap().inventory = vec![old, other];
        rig.list().await;
        let expected = if only { "LanOnly" } else { "Offline" };
        *rig.home.reachable.lock().unwrap() = false;
        assert_eq!(rig.read().await["kind"], expected);
        *rig.home.reachable.lock().unwrap() = true;
        assert_eq!(rig.read().await["local"], "Cooldown");
        assert_eq!(rig.home.connects(), 1);

        // Manual retry bypasses the pause, never the identity check.
        for behavior in [Behavior::OtherDevice, Behavior::WrongToken] {
            rig.behave(behavior);
            let report = rig
                .state
                .report(rig.info.id, &target(), true)
                .await
                .unwrap();
            let report = serde_json::to_value(report).unwrap();
            assert_eq!(report["kind"], expected);
            assert_eq!(report["local"], "Standby");
            assert!(report.get("lights").is_none());
        }
        rig.behave(Behavior::Normal);
        let report = rig
            .state
            .report(rig.info.id, &target(), true)
            .await
            .unwrap();
        let view = serde_json::to_value(report).unwrap();
        assert_eq!(view["local"], "Active");
        assert_eq!(rig.home.connects(), 4);
        rig.behave(Behavior::OtherDevice);
        assert_eq!(
            rig.write(&view, Brightness, json!(51)).await["kind"],
            "Unsent"
        );
        assert!(rig.sent().is_empty());
        assert_eq!(rig.calls(), 0);
    }
}

#[tokio::test(start_paused = true)]
async fn reused_lease_requires_the_selected_device_to_authenticate() {
    for online in [false, true] {
        let rig = Rig::new(false).await;
        rig.state.set_lan_only(true);
        let mut sibling = device("100000002", BULB);
        sibling["isOnline"] = json!(online);
        sibling["token"] = json!("22".repeat(16));
        rig.cloud.lock().unwrap().inventory.push(sibling);
        let rows = rig.state.get_devices(rig.info.id).await.unwrap();
        assert_eq!(rows.len(), 2);
        for row in rows {
            let row = serde_json::to_value(row).unwrap();
            assert_eq!(row["localControl"], true);
            assert_eq!(row["token"], "");
        }

        let other = ReadTarget {
            did: "100000002".into(),
            ..target()
        };
        let report = rig.state.report(rig.info.id, &other, false).await.unwrap();
        assert_eq!(serde_json::to_value(report).unwrap()["kind"], "LanOnly");
        for behavior in [Behavior::OtherDevice, Behavior::WrongToken] {
            let view = rig.local().await;
            rig.behave(behavior);
            assert_eq!(
                rig.write(&view, Brightness, json!(51)).await["kind"],
                "Unsent"
            );
            assert!(rig.sent().is_empty());
            rig.behave(Behavior::Normal);
            tokio::time::advance(Duration::from_secs(11)).await;
        }
        let view = rig.local().await;
        assert_eq!(
            rig.write(&view, Brightness, json!(51)).await["kind"],
            "Acknowledged"
        );
        assert_eq!(rig.sent(), ["set_bright 51"]);
        assert_eq!(rig.calls(), 0);
    }
}

#[tokio::test(start_paused = true)]
async fn device_list_never_exposes_the_token() {
    let rig = Rig::new(false).await;
    let list = rig.state.get_devices(rig.info.id).await.unwrap();
    let card = &serde_json::to_value(list).unwrap()[0];
    assert_eq!(card["token"], "");
    assert_eq!(card["localControl"], true);
    rig.local().await;
}

#[tokio::test(start_paused = true)]
async fn reveal_is_bound_to_the_current_individual_row_even_without_local_control() {
    let rig = Rig::new(false).await;
    let id = rig.info.id;
    let mut item = device(DID, "demo.sensor");
    item["token"] = json!("synthetic-token");
    rig.cloud.lock().unwrap().inventory = vec![item];
    let mut sensor = ReadTarget {
        model: "demo.sensor".into(),
        ..target()
    };
    let reference = |devices: Vec<Device>| {
        let list = serde_json::to_value(devices).unwrap();
        assert_eq!(list[0]["token"], "");
        assert!(!list.to_string().contains("synthetic-token"));
        assert!(list[0].get("localControl").is_none());
        serde_json::from_value::<Uuid>(list[0]["tokenRef"].clone()).unwrap()
    };
    let first = reference(rig.state.get_devices(id).await.unwrap());
    let reveal = |target: &ReadTarget, key| rig.state.reveal_token(id, target, key).unwrap();
    assert!(reveal(&sensor, first).as_deref() == Some("synthetic-token"));
    let next = reference(rig.state.get_device(id, DID).await.unwrap());
    assert!(reveal(&sensor, first).is_none());
    sensor.spec_type = Some("other".into());
    assert!(reveal(&sensor, next).is_none());
    sensor.spec_type = None;
    assert!(reveal(&target(), next).is_none());
    assert!(matches!(
        rig.state.reveal_token(id + 1, &sensor, next),
        Err(StaleSession)
    ));
    rig.state.set_lan_only(true);
    rig.cloud.lock().unwrap().down = true;
    assert!(reveal(&sensor, next).as_deref() == Some("synthetic-token"));
    assert_eq!(rig.home.connects(), 0);
}

#[tokio::test(start_paused = true)]
async fn no_reveal_for_duplicate_group_missing_or_empty_rows() {
    let rig = Rig::new(false).await;
    let id = rig.info.id;
    let list = serde_json::to_value(rig.state.get_devices(id).await.unwrap()).unwrap();
    let key: Uuid = serde_json::from_value(list[0]["tokenRef"].clone()).unwrap();
    let mut group = device(DID, BULB);
    group["pid"] = json!("17");
    let mut empty = device(DID, BULB);
    empty["token"] = json!("");
    for rows in [
        vec![device(DID, BULB), device(DID, BULB)],
        vec![group],
        vec![empty],
        vec![],
    ] {
        rig.cloud.lock().unwrap().inventory = rows;
        let list = serde_json::to_value(rig.state.get_devices(id).await.unwrap()).unwrap();
        for row in list.as_array().unwrap() {
            assert_eq!(row["token"], "");
            assert!(row.get("tokenRef").is_none());
        }
        assert!(rig
            .state
            .reveal_token(id, &target(), key)
            .unwrap()
            .is_none());
    }
}

#[tokio::test(start_paused = true)]
async fn the_bulb_keeps_working_through_a_cloud_outage() {
    let rig = Rig::new(false).await;
    rig.cloud.lock().unwrap().down = true;
    let view = rig.local().await;
    let changed = rig.write(&view, Power, json!(false)).await;
    assert_eq!(changed["check"]["kind"], "Matched");
    // With neither route there is no view, and nothing is sent.
    *rig.home.reachable.lock().unwrap() = false;
    let first = rig.write(&changed["view"], Power, json!(true)).await;
    assert_eq!(first["kind"], "Unsent");
    assert_ne!(rig.read().await["kind"], "Available");
    assert_eq!(rig.sent(), ["set_power off"]);
}

#[tokio::test(start_paused = true)]
async fn one_change_at_a_time_across_both_routes() {
    let rig = Rig::new(false).await;
    let view = rig.local().await;
    let (first, second) = tokio::join!(
        rig.write(&view, Brightness, json!(50)),
        rig.write(&view, Temperature, json!(5000)),
    );
    assert_eq!(first["kind"], "Acknowledged");
    assert_eq!(second["kind"], "Busy");
    let raw = rig.state.current_raw(rig.info.id).await;
    let (command, third) = tokio::join!(
        rig.state
            .run_command(rig.info.id, &raw, "set_bright", Some("[5]")),
        rig.write(&first["view"], Brightness, json!(20)),
    );
    command.unwrap();
    assert_eq!(third["kind"], "Busy");
    assert_eq!(rig.sent(), ["set_bright 50"]);
    assert_eq!(rig.cloud_sent(), ["set_bright 5"]);
}

impl Rig {
    fn calls(&self) -> usize {
        self.cloud.lock().unwrap().calls
    }

    // The choice changes while the cloud still works on its next request.
    fn switch_during_the_next_call(&self, only: bool) {
        let state = self.state.clone();
        let switch = move || {
            state.set_lan_only(only);
        };
        self.cloud.lock().unwrap().meanwhile = Some(Box::new(switch));
    }
}

#[tokio::test(start_paused = true)]
async fn lan_only_controls_the_bulb_and_never_asks_the_cloud_about_a_device() {
    let rig = Rig::new(false).await;
    assert!(rig.state.set_lan_only(true));
    let id = rig.info.id;
    let view = rig.local().await;
    let changed = rig.write(&view, Brightness, json!(50)).await;
    assert_eq!(changed["check"]["kind"], "Matched");
    assert_eq!(rig.sent(), ["set_bright 50"]);

    // Out of reach, nothing takes over.
    *rig.home.reachable.lock().unwrap() = false;
    let lost = rig.write(&changed["view"], Brightness, json!(60)).await;
    assert_eq!(lost["kind"], "Unsent");
    let away = rig.read().await;
    assert_eq!(away, json!({"kind":"LanOnly","local":"Cooldown"}));
    let setting = rig
        .state
        .read_lan_control(id, &target(), false)
        .await
        .unwrap();
    assert!(matches!(setting, miio::miot::LanControl::Unavailable));
    let raw = rig.state.current_raw(id).await;
    let command = rig.state.run_command(id, &raw, "set_bright", Some("[5]"));
    assert_eq!(command.await, Err(LanOnly));
    assert!(matches!(rig.state.get_device(id, DID).await, Err(LanOnly)));
    assert_eq!(rig.calls(), 0);
    // The device list is not a device's status. It also follows a new address.
    rig.list().await;

    // An explicit retry does not wait for the pause after a failure.
    *rig.home.reachable.lock().unwrap() = true;
    assert_eq!(rig.read().await["kind"], "LanOnly");
    let report = rig.state.report(id, &target(), true).await.unwrap();
    assert!(matches!(report.readings, Readings::Available { .. }));
    assert_eq!(rig.calls(), 0);
}

#[tokio::test(start_paused = true)]
async fn lan_only_shows_every_other_device_as_unavailable() {
    let rig = Rig::new(false).await;
    rig.state.set_lan_only(true);
    let mut shared = device(DID, BULB);
    shared["shareFlag"] = json!(1);
    for other in [device(DID, "yeelink.light.color7"), shared] {
        let target = ReadTarget {
            did: DID.into(),
            model: other["model"].as_str().unwrap().into(),
            spec_type: None,
        };
        rig.cloud.lock().unwrap().inventory = vec![other];
        rig.list().await;
        let report = rig.state.report(rig.info.id, &target, true).await.unwrap();
        assert!(matches!(report.readings, Readings::LanOnly));
        assert!(report.local.is_none());
    }
    assert_eq!((rig.calls(), rig.home.connects()), (0, 0));
}

#[tokio::test(start_paused = true)]
async fn changing_the_choice_ends_both_kinds_of_tickets() {
    let rig = Rig::new(false).await;
    *rig.home.reachable.lock().unwrap() = false;
    let cloud = rig.read().await;
    rig.state.set_lan_only(true);
    for only in [true, false] {
        rig.state.set_lan_only(only);
        let late = rig.write(&cloud, Brightness, json!(50)).await;
        assert_eq!(late["kind"], "Stale");
    }
    *rig.home.reachable.lock().unwrap() = true;
    for only in [true, false] {
        let local = rig.local().await;
        rig.state.set_lan_only(only);
        let late = rig.write(&local, Brightness, json!(50)).await;
        assert_eq!(late["kind"], "Stale");
    }
    // The same choice again is no change.
    let local = rig.local().await;
    rig.state.set_lan_only(false);
    let changed = rig.write(&local, Brightness, json!(50)).await;
    assert_eq!(changed["kind"], "Acknowledged");
    assert!(rig.cloud_sent().is_empty());
}

#[tokio::test(start_paused = true)]
async fn retrying_an_auto_save_preserves_cloud_tickets() {
    let rig = Rig::new(false).await;
    assert!(rig.state.set_lan_only(true));
    // A directory at the marker path prevents the switch to Auto from being saved.
    let marker = rig.dir.join("lan-only-v1");
    std::fs::remove_file(&marker).unwrap();
    std::fs::create_dir(&marker).unwrap();
    assert!(!rig.state.set_lan_only(false));
    *rig.home.reachable.lock().unwrap() = false;
    let view = rig.read().await;
    assert_eq!(view["local"], "Standby");

    std::fs::remove_dir(marker).unwrap();
    assert!(rig.state.set_lan_only(false));
    let changed = rig.write(&view, Brightness, json!(50)).await;
    assert_eq!(changed["kind"], "Acknowledged");
    assert_eq!(rig.cloud_sent(), ["set_bright 50"]);
}

#[tokio::test(start_paused = true)]
async fn lan_only_stops_cloud_work_that_already_began() {
    // A read is discarded with its tickets, whatever the choice is later.
    let rig = Rig::new(false).await;
    *rig.home.reachable.lock().unwrap() = false;
    rig.switch_during_the_next_call(true);
    assert_eq!(rig.read().await["kind"], "Stale");
    assert_eq!(rig.calls(), 1);
    rig.state.set_lan_only(false);
    let state = rig.state.clone();
    rig.cloud.lock().unwrap().meanwhile = Some(Box::new(move || {
        state.set_lan_only(true);
        state.set_lan_only(false);
    }));
    assert_eq!(rig.read().await["kind"], "Stale");

    // A change the cloud already has is not checked, repeated or rerouted.
    let view = rig.read().await;
    let calls = rig.calls();
    rig.switch_during_the_next_call(true);
    let sent = rig.write(&view, Brightness, json!(50)).await;
    assert_eq!(sent["kind"], "Unknown");
    assert_eq!(rig.calls(), calls + 1);
    assert_eq!(rig.cloud_sent(), ["set_bright 50"]);
    assert!(rig.sent().is_empty());
}

#[tokio::test(start_paused = true)]
async fn a_local_change_under_way_never_moves_to_the_cloud() {
    let rig = Rig::new(false).await;
    rig.state.set_lan_only(true);
    let view = rig.local().await;
    rig.behave(Behavior::Silent);
    let write = rig.write(&view, Brightness, json!(50));
    let (written, _) = tokio::join!(write, async {
        tokio::time::sleep(Duration::from_millis(100)).await;
        rig.state.set_lan_only(false);
    });
    // The bulb already had this one. Its late answer reaches no new view.
    assert_eq!(written["kind"], "Unknown");
    assert!(written.get("view").is_none());
    assert_eq!(rig.sent(), ["set_bright 50"]);
    assert!(rig.cloud_sent().is_empty());
}

#[tokio::test(start_paused = true)]
async fn lan_only_outlives_restart_accounts_and_the_cache() {
    let first = Rig::new(true).await;
    assert!(!first.state.frontend_ready().await.unwrap().lan_only);
    assert!(first.state.set_lan_only(true));
    first.state.clear_cache().await.unwrap();
    let account = first.info.account.unwrap();
    let restart = async || {
        let (store, home) = (Arc::default(), first.home.clone());
        TestApp::start_on(store, home, Some(first.dir.clone())).await
    };
    // The window learns it before any sign-in or device request.
    assert!(restart().await.1.lan_only);
    let frontend = first.state.frontend_ready().await.unwrap();
    assert!(frontend.lan_only);
    let next = AttemptId {
        frontend: frontend.frontend,
        sequence: 1,
    };
    first.state.forget(next, account).await.unwrap();
    assert!(restart().await.1.lan_only);
    assert!(first.state.set_lan_only(false));
    assert!(!restart().await.1.lan_only);
}

#[tokio::test(start_paused = true)]
async fn unresolved_data_directory_starts_with_cloud_control_disabled() {
    let (app, startup) = TestApp::start_on(Arc::default(), Home::new(), None).await;
    assert!(startup.lan_only);
    assert!(app.state.lan.cloud_route().is_none());
    // The user can still choose Auto for this run.
    assert!(!app.state.set_lan_only(false));
    assert!(app.state.lan.cloud_route().is_some());
}

#[tokio::test(start_paused = true)]
async fn an_uncertain_saved_choice_stays_away_from_the_cloud() {
    let rig = Rig::new(false).await;
    // Anything at that name counts, also what this app cannot read or remove.
    std::fs::create_dir_all(rig.dir.join("lan-only-v1/full")).unwrap();
    let (app, startup) =
        TestApp::start_on(Arc::default(), rig.home.clone(), Some(rig.dir.clone())).await;
    assert!(startup.lan_only);
    // Auto still applies now, and the caller learns that it was not saved.
    assert!(!app.state.set_lan_only(false));
    assert!(!app.state.frontend_ready().await.unwrap().lan_only);
    std::fs::remove_dir_all(&rig.dir).unwrap();
    std::fs::write(&rig.dir, "").unwrap();
    assert!(!rig.state.set_lan_only(true));
    *rig.home.reachable.lock().unwrap() = false;
    assert_eq!(rig.read().await["kind"], "LanOnly");
    std::fs::remove_file(&rig.dir).unwrap();
}

#[tokio::test(start_paused = true)]
async fn return_to_local_retires_cloud_tickets_and_preserves_the_lan_setting() {
    let rig = Rig::new(false).await;
    *rig.home.reachable.lock().unwrap() = false;
    let cloud = rig.read().await;
    assert_eq!(cloud["local"], "Standby");
    *rig.home.reachable.lock().unwrap() = true;
    tokio::time::advance(Duration::from_secs(11)).await;
    rig.local().await;
    assert_eq!(
        rig.write(&cloud, Brightness, json!(20)).await["kind"],
        "Stale"
    );
    assert_eq!(rig.cloud.lock().unwrap().lan, "0");
    assert!(rig.sent().is_empty());
    assert!(rig.cloud_sent().is_empty());
}

#[tokio::test(start_paused = true)]
async fn a_small_brightness_change_and_restore_each_need_a_fresh_grant() {
    let rig = Rig::new(false).await;
    let first = rig.local().await;
    let change = rig.write(&first, Brightness, json!(66)).await;
    assert_eq!(change["check"]["kind"], "Matched");
    let next = rig.local().await;
    assert_eq!(row(&next, Brightness)["state"]["value"], 66);
    assert_eq!(
        rig.write(&first, Brightness, json!(64)).await["kind"],
        "Stale"
    );
    let restored = rig.write(&next, Brightness, json!(64)).await;
    assert_eq!(restored["check"]["kind"], "Matched");
    assert_eq!(row(&rig.local().await, Brightness)["state"]["value"], 64);
    assert_eq!(rig.sent(), ["set_bright 66", "set_bright 64"]);
    assert_eq!(rig.calls(), 0);
}

#[tokio::test(start_paused = true)]
async fn a_stalled_optional_setting_releases_the_device_before_a_gesture_expires() {
    let rig = Rig::new(false).await;
    let view = rig.local().await;
    rig.cloud.lock().unwrap().stall_setting = true;
    let start = tokio::time::Instant::now();
    let setting = rig
        .state
        .read_lan_control(rig.info.id, &target(), false)
        .await
        .unwrap();
    assert!(matches!(setting, miio::miot::LanControl::Unavailable));
    assert!(start.elapsed() <= Duration::from_secs(3));
    assert_eq!(
        rig.write(&view, Brightness, json!(22)).await["check"]["kind"],
        "Matched"
    );
    assert_eq!(rig.sent(), ["set_bright 22"]);
}

#[tokio::test(start_paused = true)]
async fn raw_prefers_the_verified_bulb_even_during_an_ordinary_refresh() {
    for only in [true, false] {
        let rig = Rig::new(false).await;
        rig.state.set_lan_only(only);
        let id = rig.info.id;
        let raw = rig.state.current_raw(id).await;
        let route = if only {
            RawRoute::LanOnly
        } else {
            RawRoute::AutoLan
        };
        let send = || {
            rig.state.raw_command(
                id,
                &raw,
                route,
                "sample",
                "get_prop",
                Some(r#"["lan_ctrl"]"#),
            )
        };
        assert_eq!(send().await, Err(RawUnsent));
        let view = rig.local().await;
        tokio::time::advance(Duration::from_secs(240)).await;
        let target = target();
        let (read, result) = tokio::join!(biased; rig.state.report(id, &target, false), send());
        assert!(matches!(read.unwrap().readings, Readings::Busy));
        assert_eq!(result, Ok(json!(["1"])));
        assert_eq!(
            rig.write(&view, Brightness, json!(20)).await["kind"],
            "Stale"
        );
        tokio::time::advance(Duration::from_secs(120)).await;
        let params = r#"{"nested":[1,null,true]}"#;
        assert_eq!(
            rig.state
                .raw_command(id, &raw, route, "second", "custom", Some(params))
                .await,
            Ok(json!({"nested":[1,null,true]}))
        );
        assert_eq!(rig.home.bulb.lock().unwrap().calls.len(), 2);
        assert_eq!(rig.calls(), 0);
        rig.state.set_lan_only(!only);
        assert_eq!(send().await, Err(RawUnsent));
        assert_eq!(rig.calls(), 0);
    }
}

#[tokio::test(start_paused = true)]
async fn raw_never_forwards_failed_or_uncertain_local_commands() {
    for (behavior, error, sent) in [
        (Behavior::WrongToken, RawUnsent, false),
        (Behavior::OtherDevice, RawUnsent, false),
        (Behavior::MoveAfterRead, RawUnsent, false),
        (Behavior::Reject, RawRejected, true),
        (Behavior::LoseReply, RequestFailed, true),
    ] {
        let rig = Rig::new(false).await;
        rig.local().await;
        let id = rig.info.id;
        let raw = rig.state.current_raw(id).await;
        rig.home.bulb.lock().unwrap().behavior = behavior;
        let result = rig
            .state
            .raw_command(
                id,
                &raw,
                RawRoute::AutoLan,
                "one",
                "set_bright",
                Some("[12]"),
            )
            .await;
        assert_eq!(result, Err(error));
        assert_eq!(rig.sent().len(), usize::from(sent));
        assert_eq!(rig.calls(), 0);
    }
}

#[tokio::test(start_paused = true)]
async fn raw_requires_the_same_row_session_and_fresh_proof() {
    let rig = Rig::new(false).await;
    rig.local().await;
    let id = rig.info.id;
    let mut raw = rig.state.current_raw(id).await;
    raw.revision += 1;
    let route = RawRoute::AutoLan;
    assert_eq!(
        rig.state
            .raw_command(id, &raw, route, "one", "custom", None)
            .await,
        Err(RawUnsent)
    );
    raw.revision -= 1;
    assert_eq!(
        rig.state
            .raw_command(id + 1, &raw, route, "two", "custom", None)
            .await,
        Err(StaleSession)
    );
    assert_eq!(
        rig.state
            .raw_command(id, &raw, route, "three", "custom", Some("{"))
            .await,
        Err(InvalidParams)
    );
    assert_eq!(
        rig.state
            .raw_command(id, &raw, route, "four", &"a".repeat(2049), None)
            .await,
        Err(RawTooLarge)
    );
    tokio::time::advance(Duration::from_secs(301)).await;
    assert_eq!(
        rig.state
            .raw_command(id, &raw, route, "five", "custom", None)
            .await,
        Err(RawUnsent)
    );
    rig.list().await;
    rig.local().await;
    assert_eq!(
        rig.state
            .raw_command(id, &raw, route, "six", "custom", None)
            .await,
        Err(RawUnsent)
    );
    assert!(rig.home.bulb.lock().unwrap().calls.is_empty());
    assert_eq!(rig.calls(), 0);
}

#[tokio::test(start_paused = true)]
async fn stop_waiting_releases_the_socket_before_an_explicit_second_command() {
    let rig = Rig::new(false).await;
    rig.local().await;
    let id = rig.info.id;
    let raw = rig.state.current_raw(id).await;
    rig.home.bulb.lock().unwrap().behavior = Behavior::Silent;
    let route = RawRoute::AutoLan;
    let start = tokio::time::Instant::now();
    let (first, second) = tokio::join!(
        rig.state
            .raw_command(id, &raw, route, "first", "set_bright", Some("[12]")),
        async {
            while rig.sent().is_empty() {
                tokio::task::yield_now().await;
            }
            rig.state.stop_command(id, "wrong").await;
            let send = || {
                rig.state.raw_command(
                    id,
                    &raw,
                    route,
                    "second",
                    "get_prop",
                    Some(r#"["lan_ctrl"]"#),
                )
            };
            assert_eq!(send().await, Err(RawBusy));
            rig.state.stop_command(id, "first").await;
            send().await
        }
    );
    assert_eq!(first, Err(Cancelled));
    assert_eq!(second, Ok(json!(["1"])));
    assert!(start.elapsed() < Duration::from_secs(1));
    assert_eq!(rig.sent(), ["set_bright 12"]);
    assert_eq!(rig.calls(), 0);
}

#[tokio::test(start_paused = true)]
async fn stop_waiting_drops_the_cloud_wait_without_replaying_a_lost_reply() {
    let rig = Rig::new(false).await;
    let id = rig.info.id;
    let raw = rig.state.current_raw(id).await;
    let start = tokio::time::Instant::now();
    rig.cloud.lock().unwrap().hold_reply = true;
    let (first, next) = tokio::join!(
        rig.state.raw_command(
            id,
            &raw,
            RawRoute::Cloud,
            "first",
            "set_bright",
            Some("[22]")
        ),
        async {
            while rig.calls() == 0 {
                tokio::task::yield_now().await;
            }
            rig.state.stop_command(id, "first").await;
            rig.state
                .raw_command(
                    id,
                    &raw,
                    RawRoute::Cloud,
                    "next",
                    "get_prop",
                    Some(r#"["bright"]"#),
                )
                .await
        }
    );
    assert_eq!(first, Err(Cancelled));
    assert_eq!(next, Ok(json!(["22"])));
    assert!(start.elapsed() < Duration::from_secs(1));
    tokio::time::advance(Duration::from_secs(21)).await;
    tokio::task::yield_now().await;
    assert_eq!(rig.calls(), 2);
    assert_eq!(rig.cloud_sent(), ["set_bright 22"]);
    assert!(rig.sent().is_empty());
}

#[tokio::test(start_paused = true)]
async fn changing_mode_during_raw_authentication_prevents_dispatch() {
    let rig = Rig::new(false).await;
    rig.local().await;
    let id = rig.info.id;
    let raw = rig.state.current_raw(id).await;
    let (result, _) = tokio::join!(biased;
        rig.state.raw_command(id,&raw,RawRoute::AutoLan,"one","set_bright",Some("[13]")),
        async {rig.state.set_lan_only(true);}
    );
    assert_eq!(result, Err(RawUnsent));
    assert_eq!(
        rig.state
            .raw_command(
                id,
                &raw,
                RawRoute::Cloud,
                "next",
                "set_bright",
                Some("[14]")
            )
            .await,
        Err(LanOnly)
    );
    assert!(rig.sent().is_empty());
    assert_eq!(rig.calls(), 0);
}

#[tokio::test(start_paused = true)]
async fn raw_does_not_probe_an_offline_or_reassigned_device() {
    let rig = Rig::new(false).await;
    rig.local().await;
    let id = rig.info.id;
    let opened = rig.home.connects();
    for (field, value) in [
        ("isOnline", json!(false)),
        ("uid", json!(USER + 1)),
        ("shareFlag", json!(1)),
    ] {
        let mut row = device(DID, BULB);
        row[field] = value;
        rig.cloud.lock().unwrap().inventory = vec![row];
        rig.list().await;
        let raw = rig.state.current_raw(id).await;
        let result = rig
            .state
            .raw_command(id, &raw, RawRoute::AutoLan, "one", "custom", None)
            .await;
        assert_eq!(result, Err(RawUnsent));
        assert_eq!(rig.home.connects(), opened);
        assert_eq!(rig.calls(), 0);
    }
}
