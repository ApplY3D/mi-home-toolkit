//! Standard signatures only. See the released examples and protocol sources
//! in tests/e2e_miot/readings/actions.rs. Never infer a command from its label.
use super::{
    cloud_result, policy, success_message, Domain, Operation, ReadTarget, ReadingService,
    RESPONSE_LIMIT,
};
use crate::miot::{Action, Catalog, Service, Specification, Store};
use crate::{HttpTransport, MiCloudProtocol, SessionExpired};
use serde::{de::IgnoredAny, Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use uuid::Uuid;

#[derive(Serialize)]
pub enum ActionKind {
    Identify,
    Playback,
    Adjust,
    Transition,
    Generic,
}

#[derive(Serialize)]
pub struct ActionControl {
    pub kind: ActionKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub playback: Option<String>,
    pub aiid: u32,
    pub label: String,
    pub inputs: Vec<ActionInput>,
    pub ticket: String,
}

#[derive(Serialize)]
pub struct ActionInput {
    pub piid: u32,
    pub label: String,
    pub unit: String,
    pub domain: Domain,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Invocation {
    pub target: ReadTarget,
    pub siid: u32,
    pub aiid: u32,
    pub ticket: String,
    pub inputs: Vec<Argument>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Argument {
    pub piid: u32,
    pub value: Value,
}

#[derive(Serialize)]
#[serde(tag = "kind")]
pub enum ActionResult {
    Busy,
    Stale,
    Invalid,
    Rejected,
    Unknown,
    Renewed,
    Pending,
    Acknowledged,
}

type Key<'a> = (&'a str, &'a str);

// The light service and its target properties carry the device's 0000C802
// suffix. Delta, duration and action URNs do not. No arbitrary extensions.
fn component<'a>(urn: &'a str, owner: &str, pinned: bool) -> Option<Key<'a>> {
    let mut parts = urn.strip_prefix("urn:miot-spec-v2:")?.split(':');
    parts.next()?;
    let key = (parts.next()?, parts.next()?);
    (parts.next()? == owner
        && parts.next().is_some_and(|v| pinned || v == "1")
        && parts.next().is_none())
    .then_some(key)
}

fn signature(
    spec: &Specification,
    s: &Service,
    a: &Action,
    pinned: bool,
) -> Option<(ActionKind, Vec<ActionInput>)> {
    use ActionKind::*;
    let mut device = spec.urn.split(':').skip(3);
    let kind = (device.next()?, device.next()?);
    let owner = device.next()?;
    device.next()?;
    let extension = device.next();
    // A packaged or downloaded exact pin can identify an ordinary service on
    // an unfamiliar appliance. Any explicit service suffix must match it.
    let (service_urn, suffix) = match s.urn.split(':').nth(7) {
        Some(code) if Some(code) == extension => s.urn.split_at(s.urn.len() - code.len() - 1),
        None => (s.urn.as_str(), ""),
        _ => return None,
    };
    let service = component(service_urn, owner, pinned)?;
    let action = component(&a.urn, owner, pinned)?;
    let ids = a.inputs.as_deref()?;
    if !a.outputs.as_deref()?.is_empty() {
        return None;
    }

    let input = |id, name| {
        let p = s.properties.iter().find(|p| p.iid == id)?;
        let (code, format, unit, min, max, extension) = match name {
            "gradual-duration" => ("0000010A", "uint8", "minutes", 1, 30, ""),
            "brightness-delta" => ("00000416", "uint8", "percentage", 1, 20, ""),
            "color-temperature-delta" => ("00000415", "uint16", "kelvin", 100, 500, ""),
            "brightness" => ("0000000D", "uint8", "percentage", 1, 100, suffix),
            "color-temperature" => ("0000000F", "uint16", "kelvin", 2700, 5700, suffix),
            _ => return None,
        };
        let key = component(p.urn.strip_suffix(extension)?, owner, pinned)?;
        if key != (name, code)
            || p.format != format
            || p.unit.as_deref()? != unit
            || policy::distinct_property(s, p, key)? != name.replace('-', " ")
        {
            return None;
        }
        let domain = policy::range(p, min, max)?;
        // Published temperature increments are whole hundreds of kelvin.
        if name == "color-temperature-delta"
            && !matches!(domain, Domain::Range {min, step, ..} if min % 100 == 0 && step % 100 == 0)
        {
            return None;
        }
        Some(ActionInput {
            piid: id,
            label: p.label.clone(),
            unit: unit.into(),
            domain,
        })
    };
    // Each service/action pair defines a known effect. Neither an empty
    // argument list nor an editable property makes an unknown action safe.
    // Preserve direct gestures only for the original device signatures.
    let (role, inputs) = match (service, action, ids) {
        (("identify", "0000782C"), ("identify", "00002801"), []) => {
            let direct = kind == ("vacuum", "0000A006") && extension.is_none();
            (if direct { Identify } else { Generic }, vec![])
        }
        (
            ("play-control", "0000781D"),
            ("play", "0000280B")
            | ("pause", "0000280C")
            | ("next", "0000280F")
            | ("previous", "0000280E")
            | ("stop", "0000280D"),
            [],
        ) => {
            let direct = extension.is_none()
                && action.0 != "stop"
                && (kind == ("speaker", "0000A015")
                    || (kind == ("television", "0000A010")
                        && matches!(action.0, "play" | "pause")));
            (if direct { Playback } else { Generic }, vec![])
        }
        (("play-control", "0000781D"), ("seek", "0000280A"), &[id]) => {
            // xgimi2.g0095 publishes a signed seek offset in seconds.
            let p = s.properties.iter().find(|p| p.iid == id)?;
            let key = component(&p.urn, owner, pinned)?;
            let unit = p.unit.as_deref()?;
            if key != ("seek-time", "00000042")
                || policy::distinct_property(s, p, key)? != "seek time"
                || !matches!(
                    (p.format.as_str(), unit),
                    ("int16", "seconds") | ("int32", "ms")
                )
            {
                return None;
            }
            (
                Generic,
                vec![ActionInput {
                    piid: id,
                    label: p.label.clone(),
                    unit: unit.into(),
                    domain: policy::decimal_range(p)?,
                }],
            )
        }
        (("light", "00007802"), action, ids) => {
            // An extension on the device alone cannot select a light channel.
            if !matches!(extension, None | Some("0000C802"))
                || extension.is_some() && suffix.is_empty()
            {
                return None;
            }
            let (role, inputs) = match (action, ids) {
                (
                    ("brightness-up", "00002828")
                    | ("brightness-down", "00002829")
                    | ("color-temperature-up", "000028F1")
                    | ("color-temperature-down", "000028F2"),
                    [],
                ) => (Generic, vec![]),
                (("brightness-up", "00002828") | ("brightness-down", "00002829"), &[id]) => {
                    (Adjust, vec![input(id, "brightness-delta")?])
                }
                (
                    ("color-temperature-up", "000028F1") | ("color-temperature-down", "000028F2"),
                    &[id],
                ) => (Adjust, vec![input(id, "color-temperature-delta")?]),
                (("set-brightness", "000028F4"), &[level, time]) => (
                    Transition,
                    vec![
                        input(level, "brightness")?,
                        input(time, "gradual-duration")?,
                    ],
                ),
                (("set-color-temperature", "000028F3"), &[level, time]) => (
                    Transition,
                    vec![
                        input(level, "color-temperature")?,
                        input(time, "gradual-duration")?,
                    ],
                ),
                _ => return None,
            };
            (
                if kind == ("light", "0000A001") {
                    role
                } else {
                    Generic
                },
                inputs,
            )
        }
        _ => return None,
    };
    if matches!(role, Generic) && !pinned {
        return None;
    }
    let label = policy::label(&a.label)?;
    let name = policy::distinct_service(spec, s, service)?;
    if (name != service.0.replace('-', " ")
        && !(pinned && service.0 == "light" && name.starts_with("light ")))
        || label != action.0.replace('-', " ")
        || s.actions.iter().any(|other| {
            other.iid != a.iid
                && (policy::collides(&other.urn, action)
                    || policy::label(&other.label).as_ref() == Some(&label))
        })
    {
        return None;
    }

    Some((role, inputs))
}

// Only the original specialized actions affect Auto routing. Additional
// actions are available when a cloud view is already being requested.
#[cfg(not(target_arch = "wasm32"))]
pub(super) fn supported(spec: &Specification) -> bool {
    available(spec, false)
}

pub(super) fn available(spec: &Specification, pinned: bool) -> bool {
    spec.services.iter().any(|s| {
        s.actions
            .iter()
            .any(|a| signature(spec, s, a, pinned).is_some())
    })
}

pub(super) fn issue(
    spec: &Specification,
    pinned: bool,
    services: &mut Vec<ReadingService>,
) -> HashMap<(u32, u32), String> {
    let mut tickets = HashMap::new();
    for s in &spec.services {
        for a in &s.actions {
            let Some((kind, inputs)) = signature(spec, s, a, pinned) else {
                continue;
            };
            // Identify and playback often live in services with no readable rows.
            let index = services
                .iter()
                .position(|row| row.siid == s.iid)
                .unwrap_or_else(|| {
                    services.push(ReadingService {
                        siid: s.iid,
                        label: s.label.clone(),
                        properties: vec![],
                        actions: vec![],
                    });
                    services.len() - 1
                });
            let ticket = Uuid::new_v4().to_string();
            tickets.insert((s.iid, a.iid), ticket.clone());
            // Only expose a transport icon for an already verified playback
            // signature. The UI never has to interpret translated labels.
            let playback = match kind {
                ActionKind::Playback => a.urn.split(':').nth(3).map(str::to_owned),
                _ => None,
            };
            services[index].actions.push(ActionControl {
                kind,
                playback,
                aiid: a.iid,
                label: a.label.clone(),
                inputs,
                ticket,
            });
        }
    }
    tickets
}

impl<T: HttpTransport> MiCloudProtocol<T> {
    pub async fn invoke_action(
        &self,
        catalog: &Catalog<impl Store>,
        country: &str,
        invocation: &Invocation,
        current: impl Fn() -> bool,
    ) -> anyhow::Result<ActionResult> {
        use ActionResult::*;
        let Invocation {
            target,
            siid,
            aiid,
            ticket,
            inputs,
        } = invocation;
        let Some((order, true)) = self.inventory.member(country, target) else {
            return Ok(Stale);
        };
        let Some(operation) = Operation::begin(&self.inventory, &target.did) else {
            return Ok(Busy);
        };
        // Retire the entire view before any await. Even a lost reply can mean
        // the action ran, so never reissue sibling or property tickets here.
        let Some((snapshot, selection)) = operation.claim(target, order, catalog, |snapshot| {
            snapshot.actions.get(&(*siid, *aiid)) == Some(ticket)
        }) else {
            return Ok(Stale);
        };
        let valid = || {
            current()
                && self.inventory.member(country, target) == Some((order, true))
                && selection.eligible(catalog, target)
        };
        let spec = selection.spec();
        let Some((_, expected)) = spec.services.iter().find(|s| s.iid == *siid).and_then(|s| {
            let a = s.actions.iter().find(|a| a.iid == *aiid)?;
            signature(spec, s, a, target.spec_type.as_ref() == Some(&spec.urn))
        }) else {
            return Ok(Stale);
        };
        if inputs.len() != expected.len()
            || !inputs
                .iter()
                .zip(expected)
                .all(|(arg, p)| arg.piid == p.piid && p.domain.contains(&arg.value))
        {
            return Ok(Invalid);
        }
        let values: Vec<_> = inputs.iter().map(|arg| &arg.value).collect();
        let mut request = self.signed_post(
            "/miotspec/action",
            json!({
                "params":{"did":target.did,"siid":siid,"aiid":aiid,"in":values}
            }),
            Some(country),
        )?;
        request.response_limit = Some(RESPONSE_LIMIT);
        if !valid() || !snapshot.fresh(catalog) {
            return Ok(Stale);
        }
        let reply = self.send(request, "MIoT action").await;
        if !valid() {
            return Ok(Unknown);
        }
        match reply.and_then(cloud_result::<Reply>) {
            Err(e) if e.is::<SessionExpired>() => Err(e),
            Ok(row)
                if row.did == target.did
                    && row.miid == 0
                    && row.siid == *siid
                    && row.aiid == *aiid
                    && row.error.is_null()
                    && row.extra.is_empty()
                    && row.out.is_empty() =>
            {
                Ok(match row.code {
                    0 if success_message(&row.message) => Acknowledged,
                    1 if success_message(&row.message) => Pending,
                    -4003 | -4006 | -4007 => Rejected,
                    code @ -709_999_999..=-700_000_000
                        if matches!(
                            -code % 1000,
                            1 | 2 | 5 | 8 | 11 | 25 | 35 | 100 | 101 | 905
                        ) =>
                    {
                        Rejected
                    }
                    _ => Unknown,
                })
            }
            _ => Ok(Unknown),
        }
    }
}

#[derive(Deserialize)]
struct Reply {
    // As for property rows, require an object. Keep unknown fields (e.g.
    // a property result's piid/value) distinct from cloud diagnostics.
    #[serde(flatten)]
    extra: HashMap<String, IgnoredAny>,
    did: String,
    #[serde(default)]
    miid: u32,
    siid: u32,
    aiid: u32,
    code: i64,
    #[serde(default)]
    error: Value,
    #[serde(default)]
    message: Value,
    // These actions declare no outputs. Accept absent or empty, never
    // expose an unexpected value or treat it as a completion signal.
    #[serde(default)]
    out: Vec<IgnoredAny>,
    // Named fields preserve duplicate-key rejection. Never surface upstream
    // descriptions or use timings to infer success.
    #[serde(default, rename = "description")]
    _description: IgnoredAny,
    #[serde(default, rename = "exe_time")]
    _exe_time: IgnoredAny,
    #[serde(default, rename = "net_cost")]
    _net_cost: IgnoredAny,
    #[serde(default, rename = "ot_cost")]
    _ot_cost: IgnoredAny,
    #[serde(default, rename = "otlocalts")]
    _otlocalts: IgnoredAny,
    #[serde(default)]
    _oa_rpc_cost: IgnoredAny,
    #[serde(default, rename = "withLatency")]
    _with_latency: IgnoredAny,
}
