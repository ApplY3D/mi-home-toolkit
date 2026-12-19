//! Synthetic cloud exchanges only. Compare the xiaomiio form and signing in
//! https://github.com/ha0y/xiaomi_miot_raw/blob/c1b1d1256946497e1ed1b70a24b31d7cc7ad5593/custom_components/xiaomi_miot_raw/deps/xiaomi_cloud_new.py#L189-L219
//! https://github.com/ha0y/xiaomi_miot_raw/blob/c1b1d1256946497e1ed1b70a24b31d7cc7ad5593/custom_components/xiaomi_miot_raw/deps/xiaomi_cloud_new.py#L296-L316
//! and the payload, success shape, error codes and conservative batching in
//! https://github.com/ha0y/xiaomi_miot_raw/blob/c1b1d1256946497e1ed1b70a24b31d7cc7ad5593/custom_components/xiaomi_miot_raw/basic_dev_class.py#L160-L166
//! https://github.com/MiEcosystem/NewXmPluginSDK/blob/6aef0dab5600c485a5c1043cd605f33204a739b6/card_config/README.md#L183
//! https://github.com/al-one/hass-xiaomi-miot/blob/131d63da98435f9af95c117d61165db2a7c3097a/custom_components/xiaomi_miot/core/miot_spec.py#L38-L75
//! https://github.com/merdok/homebridge-miot/blob/db5161206ed2e537369e8a75c68b5b765248ba66/lib/protocol/MiotDevice.js#L1200-L1215
use super::*;
use crate::{
    miot::{ReadTarget, Readings},
    tests::{devices::assert_request, fixtures::Client},
    SessionExpired,
};

fn target() -> ReadTarget {
    ReadTarget {
        did: "d1".into(),
        model: MODEL.into(),
        spec_type: None,
    }
}

async fn lamp(spec: &str) -> (Client, Catalog) {
    let mi = authenticated(vec![
        inventory(vec![device("d1", "Lamp", MODEL, true)]),
        response(200, INDEX),
        response(200, spec),
    ]);
    mi.get_devices(None, Some("ru")).await.unwrap();
    (mi, Catalog::default())
}

async fn read(mi: &Client, catalog: &Catalog) -> anyhow::Result<Value> {
    let result = mi
        .read_properties(catalog, "ru", &target(), false, || true)
        .await?;
    Ok(serde_json::to_value(result)?)
}

// After the signed inventory and the two public GETs in e2e_miot.rs:
// POST /app/miotspec/prop/get HTTP/1.1
// Host: ru.api.io.mi.com
// Cookie: userId=42; serviceToken=test-token; yetAnotherServiceToken=test-token
// Content-Type: application/x-www-form-urlencoded
//
// _nonce=<nonce>&data=<URL-encoded JSON below>&signature=<HMAC-SHA256>
// {"datasource":1,"params":[{"did":"d1","piid":1,"siid":2},{"did":"d1","piid":3,"siid":2},
//                           {"did":"d1","piid":4,"siid":2},{"did":"d1","piid":1,"siid":5}]}
//
// HTTP/1.1 200 OK
// Content-Type: application/json
//
const RESULT: &str = r#"{"code":0,"message":"","result":[
    {"did":"d1","siid":5,"piid":1,"code":0,"value":true},
    {"did":"d1","siid":2,"piid":4,"code":0,"value":0},
    {"did":"d1","siid":2,"piid":3,"code":0,"value":75},
    {"did":"d1","siid":2,"piid":1,"code":0,"value":false}
]}"#;

#[tokio::test]
async fn signed_batch_keeps_service_local_keys_false_zero_choices_and_units() {
    let (mi, catalog) = lamp(SPEC).await;
    mi.transport.append_response(response(200, RESULT));
    let output = read(&mi, &catalog).await.unwrap();
    assert_eq!(output["kind"], "Available");
    let groups = &output["services"];
    let left = &groups[0]["properties"];
    assert_eq!(groups[0]["label"], "Left");
    assert_eq!(left[0]["hint"], "Power");
    assert_eq!(left[1]["hint"], "Brightness");
    assert_eq!(left[0]["state"]["value"], false);
    assert_eq!(left[1]["state"]["value"], 75);
    assert_eq!(left[1]["unit"], "percentage");
    assert_eq!(
        left[2]["state"],
        json!({"kind":"Value","value":0,"choice":"Day"})
    );
    assert_eq!(groups[1]["properties"][0]["state"]["value"], true);
    let requests = mi.transport.finish();
    assert_eq!(requests.len(), 4);
    assert!(requests[1..3]
        .iter()
        .all(|r| r.headers == [("Accept-Encoding".into(), "gzip".into())]));
    assert_request(
        &mi,
        &requests[3],
        "/miotspec/prop/get",
        json!({"datasource":1, "params":[
            {"did":"d1","siid":2,"piid":1},{"did":"d1","siid":2,"piid":3},
            {"did":"d1","siid":2,"piid":4},{"did":"d1","siid":5,"piid":1}
        ]}),
    );
    assert_eq!(requests[3].response_limit, Some(256 * 1024));
}

#[tokio::test]
async fn switch_gangs_report_independent_power_without_grants() {
    // Synthetic channels using the switch/on pair and product suffix from
    // https://app.unpkg.com/homebridge-miot@1.7.3/files/lib/modules/switch/devices/babai.switch.bb101s.js
    let model = "dummy.switch.wall";
    let urn = "urn:miot-spec-v2:device:switch:0000A003:dummy-wall:1:0000C808";
    let index = json!({"instances":[{"model":model,"type":urn,"version":1}]});
    let channel = |iid, label| {
        json!({
            "iid":iid,"description":label,"type":"urn:miot-spec-v2:service:switch:0000780C:dummy-wall:1:0000C808",
            "properties":[{"iid":1,"type":"urn:miot-spec-v2:property:on:00000006:dummy-wall:1:0000C808",
                "description":"Switch Status","format":"bool","unit":"none","access":["read","write","notify"]}]
        })
    };
    let mut indicator = channel(4, "Indicator");
    indicator["type"] = json!("urn:miot-spec-v2:service:indicator-light:00007803:dummy-wall:1");
    let mut private = channel(6, "Private");
    private["properties"][0]["type"] = json!("urn:dummy-spec:property:on:00000006");
    let mut ambiguous = channel(7, "Ambiguous");
    ambiguous["properties"].as_array_mut().unwrap().push(json!({
        "iid":2,"type":"urn:miot-spec-v2:property:on:00000006","format":"bool","access":["notify"]
    }));
    let spec = json!({"type":urn,"services":[
        channel(2, "Left"),channel(5, "Right"),indicator,private,ambiguous
    ]});
    let rows = [7, 6, 5, 4, 2].map(|siid| {
        json!({
            "did":"d1","siid":siid,"piid":1,"code":0,"value":siid != 2
        })
    });
    let mi = authenticated(vec![
        inventory(vec![device("d1", "Wall switch", model, true)]),
        response(200, &index.to_string()),
        response(200, &spec.to_string()),
        response(200, &json!({"code":0,"result":rows}).to_string()),
    ]);
    mi.get_devices(None, Some("ru")).await.unwrap();
    let target = ReadTarget {
        model: model.into(),
        ..target()
    };
    let view = mi
        .read_properties(&Catalog::default(), "ru", &target, false, || true)
        .await
        .unwrap();
    let view = serde_json::to_value(view).unwrap();
    let services = view["services"].as_array().unwrap();
    assert_eq!(services.len(), 5);
    for (s, (id, label, value)) in services
        .iter()
        .zip([(2, "Left", false), (5, "Right", true)])
    {
        assert_eq!(s["siid"], id);
        assert_eq!(s["label"], label);
        assert_eq!(s["properties"][0]["hint"], "Relay");
        assert_eq!(s["properties"][0]["state"]["value"], value);
    }
    for s in &services[2..] {
        assert!(s["properties"][0].get("hint").is_none());
    }
    for s in services {
        assert!(s["properties"][0].get("control").is_none());
        assert!(s.get("actions").is_none());
    }
    assert_eq!(mi.transport.finish().len(), 4);
}

#[tokio::test]
async fn vendor_names_and_nonstandard_brightness_do_not_become_quick_controls() {
    let spec = SPEC
        .replace("miot-spec-v2:property:on", "vendor-spec:property:on")
        .replace("uint8", "uint16")
        .replace("[1,100,1]", "[1,65535,1]");
    let (mi, catalog) = lamp(&spec).await;
    mi.transport.append_response(response(200, RESULT));
    let output = read(&mi, &catalog).await.unwrap();
    let rows = &output["services"][0]["properties"];
    assert_eq!(rows[0]["label"], "Power");
    assert_eq!(rows[1]["state"]["value"], 75);
    for row in [&rows[0], &rows[1]] {
        assert!(row.get("hint").is_none());
        assert!(row.get("control").is_none());
    }
}

#[tokio::test]
async fn only_one_exact_successful_typed_row_can_supply_a_value() {
    let (mi, catalog) = lamp(SPEC).await;
    let good = json!({"did":"d1","siid":2,"piid":1,"code":0,"value":true});
    for (rows, expected) in [
        (json!([]), "Unavailable"),
        (json!([good, good, good]), "Unavailable"),
        (json!([good, {"did":"d1","siid":2,"piid":1}]), "Unavailable"),
        (
            json!([{"did":"d2","siid":2,"piid":1,"code":0,"value":false},
                {"did":"d1","siid":"2","piid":1,"code":0,"value":true}]),
            "Unavailable",
        ),
        (
            json!([{"did":"d1","siid":2,"piid":1,"value":false}]),
            "Unavailable",
        ),
        (
            json!([{"did":"d1","siid":2,"piid":1,"code":0,"value":"false"}]),
            "Unavailable",
        ),
        (
            json!([{"did":"d1","siid":2,"piid":1,"code":0,"value":0}]),
            "Unavailable",
        ),
        (
            json!([{"did":"d1","siid":2,"piid":1,"code":1,"value":false}]),
            "Unavailable",
        ),
        (
            json!([{"did":"d1","siid":2,"piid":1,"code":-4003,"value":true}]),
            "Unsupported",
        ),
        (
            json!([{"did":"d1","siid":2,"piid":1,"code":-704030013}]),
            "Unsupported",
        ),
        (
            json!([{"did":"d1","siid":2,"piid":1,"code":-704042011}]),
            "Offline",
        ),
    ] {
        let mut rows = rows.as_array().unwrap().clone();
        rows.extend([
            json!(null),
            json!(false),
            json!({"message":"private"}),
            json!({"did":"d1","siid":2,"piid":3,"code":0,"value":256}),
            json!({"did":"d1","siid":2,"piid":4,"code":0,"value":2}),
        ]);
        mi.transport
            .append_response(response(200, &json!({"code":0,"result":rows}).to_string()));
        let output = read(&mi, &catalog).await.unwrap();
        let left = &output["services"][0]["properties"];
        assert_eq!(left[0]["state"], json!({"kind":expected}));
        assert_eq!(left[1]["state"]["kind"], "Unavailable");
        assert_eq!(left[2]["state"]["choice"], "Night");
        assert!(!output.to_string().contains("private"));
    }
}

#[tokio::test]
async fn stale_unreadable_or_untrusted_inputs_cannot_dispatch() {
    let (mi, catalog) = lamp(SPEC).await;
    for (country, supplied) in [
        ("de", target()),
        (
            "ru",
            ReadTarget {
                did: "d2".into(),
                ..target()
            },
        ),
        (
            "ru",
            ReadTarget {
                model: "other".into(),
                ..target()
            },
        ),
        (
            "ru",
            ReadTarget {
                spec_type: Some(URN.into()),
                ..target()
            },
        ),
    ] {
        assert!(mi
            .read_properties(&catalog, country, &supplied, false, || true)
            .await
            .is_err());
    }
    assert_eq!(mi.transport.count(), 1);
    catalog.lookup(&mi.transport, MODEL, None).await.unwrap();
    mi.transport.append_failure(TransportError::Timeout);
    for manual in [true, false] {
        mi.transport.append_response(response(200, RESULT));
        let result = mi
            .read_properties(&catalog, "ru", &target(), manual, || true)
            .await
            .unwrap();
        let view = serde_json::to_value(result).unwrap();
        assert_eq!(view["verifySpec"], true);
        assert_eq!(view["services"][0]["properties"][1]["state"]["value"], 75);
        assert!(!view.to_string().contains("ticket"));
    }
    // An inconclusive non-outage failure still prevents all property requests.
    mi.transport.append_response(response(404, "missing"));
    mi.transport.append_response(response(503, "offline"));
    for manual in [true, true, false] {
        let result = mi
            .read_properties(&catalog, "ru", &target(), manual, || true)
            .await
            .unwrap();
        assert!(matches!(result, Readings::Stale));
    }
    let d = device("d1", "Lost", MODEL, false);
    for list in [vec![d.clone()], vec![d.clone(), d], vec![]] {
        let len = list.len();
        mi.transport.append_response(inventory(list));
        mi.get_device("d1", Some("ru")).await.unwrap();
        if len == 1 {
            assert_eq!(read(&mi, &catalog).await.unwrap()["kind"], "Offline");
        } else {
            assert!(read(&mi, &catalog).await.is_err());
        }
    }
    assert_eq!(mi.transport.finish().len(), 11);

    let spec = SPEC
        .replace("\"read\",\"write\"", "\"write\"")
        .replace("\"uint8\"", "\"blob\"")
        .replace("[\"read\"]", "[\"notify\"]");
    let (mi, catalog) = lamp(&spec).await;
    assert_eq!(read(&mi, &catalog).await.unwrap()["kind"], "Unsupported");
    assert_eq!(mi.transport.finish().len(), 3);
}

fn switches(count: u32) -> String {
    let mut spec: Value = serde_json::from_str(SPEC).unwrap();
    spec["services"].as_array_mut().unwrap().truncate(1);
    let props = &mut spec["services"][0]["properties"];
    let mut template = props[0].clone();
    *props = Value::Array(
        (1..=count)
            .map(|iid| {
                template["iid"] = json!(iid);
                template.clone()
            })
            .collect(),
    );
    spec.to_string()
}

#[tokio::test]
async fn bounded_sequential_batches_ignore_values_from_other_batches() {
    let (mi, catalog) = lamp(&switches(200)).await;
    for first in [1, 15, 29, 43, 57] {
        let rows = json!([
            {"did":"d1","siid":2,"piid":first,"code":0,"value":false},
            {"did":"d1","siid":2,"piid":first+15,"code":0,"value":true}
        ]);
        mi.transport
            .append_response(response(200, &json!({"code":0,"result":rows}).to_string()));
    }
    let output = read(&mi, &catalog).await.unwrap();
    assert_eq!(output["truncated"], true);
    assert_eq!(output["omitted"], 130);
    let properties = output["services"][0]["properties"].as_array().unwrap();
    assert_eq!(properties.len(), 70);
    let requests = mi.transport.finish();
    assert_eq!(requests.len(), 8);
    for (chunk, req) in properties.chunks(14).zip(&requests[3..]) {
        assert_eq!(chunk[0]["state"]["value"], false);
        assert_eq!(chunk[1]["state"]["kind"], "Unavailable");
        let params: Vec<_> = chunk
            .iter()
            .map(|p| json!({"did":"d1","siid":2,"piid":p["piid"]}))
            .collect();
        assert_request(
            &mi,
            req,
            "/miotspec/prop/get",
            json!({"datasource":1,"params":params}),
        );
    }
}

#[tokio::test]
async fn property_failures_are_redacted_and_expiry_is_typed() {
    let (mi, catalog) = lamp(SPEC).await;
    for body in [
        r#"{"code":-1,"message":"private","result":[]}"#,
        r#"{"result":[]}"#,
        r#"{"code":"0","result":[]}"#,
        r#"{"code":0,"result":{"secret":"private"}}"#,
        "private",
        &"x".repeat(256 * 1024 + 1),
    ] {
        mi.transport.append_response(response(200, body));
        let err = read(&mi, &catalog).await.unwrap_err();
        assert_eq!(err.to_string(), "Property read unavailable");
        assert!(!err.is::<SessionExpired>());
    }
    mi.transport.append_response(response(
        426,
        r#"{"code":0,"message":"SERVICETOKEN_EXPIRED"}"#,
    ));
    assert!(read(&mi, &catalog)
        .await
        .unwrap_err()
        .is::<SessionExpired>());
    assert_eq!(mi.transport.finish().len(), 10);
}

#[tokio::test]
async fn exact_pin_selects_the_older_release_and_preserves_strings_floats_and_int64() {
    let mut pinned = device("d1", "Meter", MODEL, true);
    pinned["spec_type"] = json!(OLD);
    let mut spec: Value = serde_json::from_str(&SPEC.replace(URN, OLD)).unwrap();
    let props = &mut spec["services"][0]["properties"];
    for (i, format) in ["string", "float", "int64"].into_iter().enumerate() {
        props[i]["format"] = json!(format);
    }
    props[1].as_object_mut().unwrap().remove("value-range");
    props[2]["value-list"] = json!([
        {"value":i64::MIN, "description":"Minimum"},
        {"value":i64::MIN+1, "description":"Next"},
    ]);
    let mi = authenticated(vec![
        inventory(vec![pinned]),
        response(200, INDEX),
        response(200, &spec.to_string()),
        response(
            200,
            r#"{"code":0,"result":[
          {"did":"d1","siid":2,"piid":1,"code":0,"value":"<test>"},
          {"did":"d1","siid":2,"piid":3,"code":0,"value":-1.75},
          {"did":"d1","siid":2,"piid":4,"code":0,"value":-9223372036854775808}
        ]}"#,
        ),
    ]);
    mi.get_devices(None, Some("ru")).await.unwrap();
    let catalog = Catalog::default();
    assert!(read(&mi, &catalog).await.is_err());
    let target = ReadTarget {
        spec_type: Some(OLD.into()),
        ..target()
    };
    let output = mi
        .read_properties(&catalog, "ru", &target, false, || true)
        .await
        .unwrap();
    let props = &serde_json::to_value(output).unwrap()["services"][0]["properties"];
    assert_eq!(props[0]["state"]["value"], "<test>");
    assert_eq!(props[1]["state"]["value"], -1.75);
    assert_eq!(props[2]["state"]["choice"], "Minimum");
    assert_eq!(props[2]["state"]["value"], i64::MIN.to_string());
    assert_eq!(
        mi.transport.finish()[2].query,
        [("type".into(), OLD.into())]
    );
}

// Pause the first signed inventory after dispatch so a second lookup can
// report an absence before the older response reaches the client.
struct SlowFirst(ScriptedTransport);

impl crate::HttpTransport for SlowFirst {
    type Jar = reqwest::cookie::Jar;

    async fn execute(
        &self,
        req: crate::HttpRequest,
    ) -> Result<crate::HttpResponse, TransportError> {
        let response = self.0.execute(req).await;
        if self.0.count() == 1 {
            tokio::task::yield_now().await;
        }
        response
    }
}

fn overlapping() -> crate::MiCloudProtocol<SlowFirst> {
    let transport = ScriptedTransport::new(vec![
        inventory(vec![
            device("d1", "Lamp", MODEL, true),
            device("d2", "Other", MODEL, false),
        ]),
        inventory(vec![]),
    ]);
    let mut mi = crate::MiCloudProtocol::new(SlowFirst(transport));
    mi.session = authenticated(vec![]).session;
    mi
}

#[tokio::test]
async fn absence_before_first_list_wins_only_for_the_requested_device() {
    for ids in [None, Some(["d1", "d2"].as_slice())] {
        let mi = overlapping();
        let (early, late) = tokio::join!(
            biased;
            mi.get_devices(ids, Some("ru")),
            mi.get_device("d1", Some("ru"))
        );
        assert_eq!(early.unwrap().len(), 2);
        assert!(late.unwrap().is_empty());
        let catalog = Catalog::default();
        let other = ReadTarget {
            did: "d2".into(),
            ..target()
        };
        assert!(matches!(
            mi.read_properties(&catalog, "ru", &other, false, || true)
                .await,
            Ok(Readings::Offline)
        ));
        let removed = mi
            .read_properties(&catalog, "ru", &target(), false, || true)
            .await;
        assert_eq!(mi.transport.0.finish().len(), 2);
        assert!(removed.is_err());
    }
}

#[tokio::test]
async fn empty_targeted_lookup_still_supersedes_an_older_country() {
    let mi = overlapping();
    let (early, late) = tokio::join!(
        biased;
        mi.get_devices(None, Some("us")),
        mi.get_device("d1", Some("ru"))
    );
    assert_eq!(early.unwrap().len(), 2);
    assert!(late.unwrap().is_empty());
    let other = ReadTarget {
        did: "d2".into(),
        ..target()
    };
    assert!(mi
        .read_properties(&Catalog::default(), "us", &other, false, || true)
        .await
        .is_err());
    assert_eq!(mi.transport.0.finish().len(), 2);
}

#[tokio::test]
async fn cancelling_an_inventory_allows_later_rediscovery() {
    let mi = overlapping();
    tokio::select! {
        biased;
        _ = mi.get_devices(None, Some("ru")) => panic!("first response arrived too early"),
        result = mi.get_device("d1", Some("ru")) => assert!(result.unwrap().is_empty())
    }
    mi.transport.0.append_failure(TransportError::Timeout);
    assert!(mi.get_device("d1", Some("ru")).await.is_err());
    mi.transport
        .0
        .append_response(inventory(vec![device("d1", "Lamp", MODEL, false)]));
    mi.get_devices(None, Some("ru")).await.unwrap();
    assert!(matches!(
        mi.read_properties(&Catalog::default(), "ru", &target(), false, || true)
            .await,
        Ok(Readings::Offline)
    ));
    assert_eq!(mi.transport.0.finish().len(), 4);
}

#[tokio::test]
async fn batch_timeout_keeps_the_first_batch_and_stops_before_the_third() {
    let (mi, catalog) = lamp(&switches(42)).await;
    mi.transport.append_response(response(200, RESULT));
    mi.transport.append_failure(TransportError::Timeout);
    let output = read(&mi, &catalog).await.unwrap();
    assert_eq!(
        mi.transport.finish().len(),
        5,
        "inventory, two public GETs, two signed batches"
    );
    let props = output["services"][0]["properties"].as_array().unwrap();
    assert_eq!(output["batchFailed"], true);
    assert!(props.iter().all(|p| p.get("control").is_none()));
    assert_eq!(props.len(), 42);
    assert_eq!(props[0]["state"]["value"], false);
    assert!(props[14..]
        .iter()
        .all(|p| p["state"] == json!({"kind":"Unavailable"})));
}

#[tokio::test]
async fn later_expiry_discards_partial_readings_and_stops() {
    let (mi, catalog) = lamp(&switches(42)).await;
    mi.transport.append_response(response(200, RESULT));
    mi.transport.append_response(response(
        426,
        r#"{"code":0,"message":"SERVICETOKEN_EXPIRED"}"#,
    ));
    assert!(read(&mi, &catalog)
        .await
        .unwrap_err()
        .is::<SessionExpired>());
    assert_eq!(mi.transport.finish().len(), 5);
}

mod actions;
mod appliances;
mod controls;
