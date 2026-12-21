//! Signed /home/rpc only. See tests/e2e_yeelight.rs for the model evidence.
//! Property names, value types and methods never come from the frontend.
use super::{
    cloud_result,
    controls::{Accepted, Grant},
    policy, valid_did, Check, Control, Domain, Operation, ReadTarget, ReadingState, Snapshot,
    WriteResult,
};
use crate::miot::{identifier, Catalog, Specification, Store};
use crate::{HttpTransport, MiCloudProtocol, SessionExpired};
#[cfg(target_arch = "wasm32")]
use gloo_timers::future::sleep;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::Duration;
#[cfg(not(target_arch = "wasm32"))]
use tokio::time::sleep;

const LAMP: &str = "yeelink.light.lamp15";
const LIMIT: usize = 8192;

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq, Hash)]
pub enum LightField {
    Lan,
    Power,
    Brightness,
    Temperature,
    Rgb,
    BackgroundPower,
    BackgroundBrightness,
    BackgroundTemperature,
    BackgroundRgb,
}
use LightField::*;

#[derive(Serialize)]
pub struct LightReading {
    pub field: LightField,
    pub state: ReadingState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub control: Option<Control>,
    /// A remembered value the light does not currently show.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub inactive: bool,
}

#[derive(Serialize)]
#[serde(tag = "kind")]
pub enum LanControl {
    Busy,
    Stale,
    Unavailable,
    Renewed,
    Available { enabled: bool, ticket: String },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LightChange {
    pub target: ReadTarget,
    pub field: LightField,
    pub ticket: String,
    pub value: Value,
}

// Require one unescaped path segment even for a DID from signed inventory.
fn rpc_did(did: &str) -> bool {
    valid_did(did) && identifier(did)
}

// Exact Wi-Fi models eligible for a user-requested read. Firmware may
// omit lan_ctrl (known for ceiling22). Only a valid reply grants a change.
pub(crate) fn supports_lan(model: &str, did: &str) -> bool {
    rpc_did(did)
        && matches!(
            model,
            "yeelink.light.bslamp1"
                | "yeelink.light.bslamp2"
                | "yeelink.light.bslamp3"
                | "yeelink.light.ceil26"
                | "yeelink.light.ceila"
                | "yeelink.light.ceiling1"
                | "yeelink.light.ceiling2"
                | "yeelink.light.ceiling3"
                | "yeelink.light.ceiling4"
                | "yeelink.light.ceiling5"
                | "yeelink.light.ceiling6"
                | "yeelink.light.ceiling7"
                | "yeelink.light.ceiling8"
                | "yeelink.light.ceiling9"
                | "yeelink.light.ceiling10"
                | "yeelink.light.ceiling11"
                | "yeelink.light.ceiling12"
                | "yeelink.light.ceiling13"
                | "yeelink.light.ceiling14"
                | "yeelink.light.ceiling15"
                | "yeelink.light.ceiling16"
                | "yeelink.light.ceiling17"
                | "yeelink.light.ceiling18"
                | "yeelink.light.ceiling19"
                | "yeelink.light.ceiling20"
                | "yeelink.light.ceiling24"
                | "yeelink.light.color1"
                | "yeelink.light.color2"
                | "yeelink.light.color3"
                | "yeelink.light.color4"
                | "yeelink.light.color5"
                | "yeelink.light.color7"
                | "yeelink.light.colora"
                | "yeelink.light.colorb"
                | "yeelink.light.colorc"
                | "yeelink.light.ct2"
                | "yeelink.light.lamp1"
                | "yeelink.light.lamp2"
                | "yeelink.light.lamp4"
                | LAMP
                | "yeelink.light.lamp22"
                | "yeelink.light.mono1"
                | "yeelink.light.mono4"
                | "yeelink.light.mono5"
                | "yeelink.light.mono6"
                | "yeelink.light.monob"
                | "yeelink.light.strip1"
                | "yeelink.light.strip2"
                | "yeelink.light.strip4"
                | "yeelink.light.strip6"
        )
}

pub(super) fn color_bulb(model: &str) -> bool {
    matches!(
        model,
        "yeelink.light.color3" | "yeelink.light.color4" | "yeelink.light.color5"
    )
}

pub(super) fn lights(target: &ReadTarget, spec: Option<&Specification>) -> Vec<LightField> {
    if !rpc_did(&target.did) {
        return vec![];
    }
    let mut fields = match target.model.as_str() {
        model if color_bulb(model) => {
            vec![Power, Brightness, Temperature, Rgb]
        }
        "yeelink.light.strip2" => vec![Power, Brightness, Rgb],
        LAMP => vec![
            Power,
            Brightness,
            Temperature,
            BackgroundPower,
            BackgroundBrightness,
            BackgroundTemperature,
            BackgroundRgb,
        ],
        _ => return vec![],
    };
    // Reserve only controls accepted by MIoT policy, even when a row is
    // missing. Lamp15 v3's suffixed service and vendor bg-on are read-only
    // here. Its service 2 switch need not report the main channel alone.
    if let Some(spec) = spec {
        for service in &spec.services {
            for p in &service.properties {
                let (main, background) = match p.urn.split(':').nth(3) {
                    Some("on") => (Power, BackgroundPower),
                    Some("brightness") => (Brightness, BackgroundBrightness),
                    Some("color-temperature") => (Temperature, BackgroundTemperature),
                    _ => continue,
                };
                if policy::domain(spec, target, service.iid, p.iid)
                    .is_some_and(|c| c.role == policy::Role::Light)
                {
                    fields.retain(|f| *f != main && (service.iid == 2 || *f != background));
                }
            }
        }
    }
    fields
}

impl LightField {
    fn property(self, model: &str) -> &'static str {
        match self {
            Lan => "lan_ctrl",
            // Lamp15's aggregate power can be on with the front light off.
            Power if model == LAMP => "main_power",
            Power => "power",
            Brightness => "bright",
            Temperature => "ct",
            Rgb => "rgb",
            BackgroundPower => "bg_power",
            BackgroundBrightness => "bg_bright",
            BackgroundTemperature => "bg_ct",
            BackgroundRgb => "bg_rgb",
        }
    }

    fn domain(self, model: &str) -> Domain {
        match self {
            Lan | Power | BackgroundPower => Domain::Toggle,
            Brightness | BackgroundBrightness => Domain::Range {
                min: 1,
                max: 100,
                step: 1,
            },
            Temperature | BackgroundTemperature => Domain::Range {
                min: if model == LAMP { 2700 } else { 1700 },
                max: 6500,
                step: 1,
            },
            Rgb | BackgroundRgb => Domain::Rgb { allow_black: false },
        }
    }

    fn parse(self, model: &str, raw: &Value) -> Option<Value> {
        let text = raw.as_str()?;
        let value = match (self, text) {
            (Lan, "1") | (Power | BackgroundPower, "on") => true.into(),
            (Lan, "0") | (Power | BackgroundPower, "off") => false.into(),
            (_, digits) => {
                let n = digits.parse::<u32>().ok()?;
                if n.to_string() != digits {
                    return None;
                }
                n.into()
            }
        };
        self.domain(model).contains(&value).then_some(value)
    }

    fn command(self, model: &str, value: &Value) -> Option<(&'static str, Value)> {
        if !self.domain(model).contains(value) {
            return None;
        }
        let method = match self {
            Lan => {
                let flag = if value.as_bool()? { "1" } else { "0" };
                return Some(("set_ps", json!(["cfg_lan_ctrl", flag])));
            }
            Power => "set_power",
            Brightness => "set_bright",
            Temperature => "set_ct_abx",
            Rgb => "set_rgb",
            BackgroundPower => "bg_set_power",
            BackgroundBrightness => "bg_set_bright",
            BackgroundTemperature => "bg_set_ct_abx",
            BackgroundRgb => "bg_set_rgb",
        };
        let arg = match value {
            Value::Bool(true) => json!("on"),
            Value::Bool(false) => json!("off"),
            _ => value.clone(),
        };
        let transition = if model == LAMP { 300 } else { 500 };
        Some((method, json!([arg, "smooth", transition])))
    }
}

impl<T: HttpTransport> MiCloudProtocol<T> {
    async fn light_rpc(
        &self,
        country: &str,
        target: &ReadTarget,
        method: &str,
        params: Value,
    ) -> anyhow::Result<Vec<Value>> {
        let mut req = self.signed_post(
            &format!("/home/rpc/{}", target.did),
            json!({"method":method,"params":params}),
            Some(country),
        )?;
        req.response_limit = Some(LIMIT);
        let reply = self.send(req, "Light command").await?;
        anyhow::ensure!(reply.body.len() <= LIMIT, "Light reply unavailable");
        cloud_result(reply)
    }

    async fn read_field(
        &self,
        country: &str,
        target: &ReadTarget,
        field: LightField,
    ) -> anyhow::Result<Option<Value>> {
        let data = self
            .light_rpc(
                country,
                target,
                "get_prop",
                json!([field.property(&target.model)]),
            )
            .await?;
        Ok(match data.as_slice() {
            [value] => field.parse(&target.model, value),
            _ => None,
        })
    }

    pub async fn read_lan_control(
        &self,
        catalog: &Catalog<impl Store>,
        country: &str,
        target: &ReadTarget,
        current: impl Fn() -> bool,
    ) -> anyhow::Result<LanControl> {
        self.read_lan_control_with_timeout(
            catalog,
            country,
            target,
            Duration::from_secs(2),
            current,
        )
        .await
    }

    pub async fn read_lan_control_with_timeout(
        &self,
        catalog: &Catalog<impl Store>,
        country: &str,
        target: &ReadTarget,
        timeout: Duration,
        current: impl Fn() -> bool,
    ) -> anyhow::Result<LanControl> {
        use LanControl::*;
        let Some((order, true)) = self.inventory.member(country, target) else {
            return Ok(Stale);
        };
        if !current() {
            return Ok(Stale);
        }
        if !supports_lan(&target.model, &target.did) {
            return Ok(Unavailable);
        }
        let Ok(_permit) = self.inventory.permits.try_acquire() else {
            return Ok(Busy);
        };
        let Some(_op) = Operation::begin(&self.inventory, &target.did) else {
            return Ok(Busy);
        };
        if self
            .inventory
            .update(target, order, |m| m.lan = None)
            .is_none()
        {
            return Ok(Stale);
        }
        let Some(now) = catalog.wall_time() else {
            return Ok(Stale);
        };
        let mut snapshot = Snapshot::lan(now);
        // The optional cloud setting shares the card queue with local
        // gestures. Bound only this read, never a mutation or its check.
        let read = self.read_field(country, target, Lan);
        #[cfg(not(target_arch = "wasm32"))]
        let Ok(reply) = tokio::time::timeout(timeout, read).await
        else {
            return Ok(Unavailable);
        };
        #[cfg(target_arch = "wasm32")]
        let reply = {
            let _ = timeout;
            read.await
        };
        if !current() || self.inventory.member(country, target) != Some((order, true)) {
            return Ok(Stale);
        }
        let enabled = match reply {
            Err(e) if e.is::<SessionExpired>() => return Err(e),
            Ok(Some(Value::Bool(enabled))) => enabled,
            _ => return Ok(Unavailable),
        };
        let (grant, control) = Grant::issue(&enabled.into(), Domain::Toggle);
        snapshot.lights.insert(Lan, grant);
        if self
            .inventory
            .update(target, order, |m| m.lan = Some(Box::new(snapshot)))
            .is_none()
        {
            return Ok(Stale);
        }
        Ok(Available {
            enabled,
            ticket: control.ticket,
        })
    }

    pub(super) async fn read_lights(
        &self,
        country: &str,
        target: &ReadTarget,
        fields: &[LightField],
        snapshot: &mut Snapshot,
        services: &mut [super::ReadingService],
    ) -> anyhow::Result<Vec<LightReading>> {
        // A setting can only be changed on a known-on channel. Read its
        // power even when the switch belongs to MIoT.
        let mut plan = fields.to_vec();
        if !plan.contains(&Power) {
            plan.push(Power);
        }
        if target.model == LAMP && !plan.contains(&BackgroundPower) {
            plan.push(BackgroundPower);
        }
        let names: Vec<_> = plan.iter().map(|p| p.property(&target.model)).collect();
        let raw = self
            .light_rpc(country, target, "get_prop", json!(names))
            .await?;
        let read = |field: LightField| {
            if raw.len() != plan.len() {
                return None;
            }
            let index = plan.iter().position(|p| *p == field)?;
            field.parse(&target.model, raw.get(index)?)
        };
        // These single-channel bulbs can report MIoT power and named power
        // in separate replies. A later off vetoes adjustments on both paths.
        if color_bulb(&target.model) && read(Power) == Some(Value::Bool(false)) {
            for service in services {
                for row in &mut service.properties {
                    if matches!(row.hint, Some("Brightness" | "Temperature" | "Rgb")) {
                        snapshot.grants.remove(&(service.siid, row.piid));
                        row.control = None;
                    }
                }
            }
        }
        Ok(fields
            .iter()
            .map(|&field| {
                let mut row = LightReading {
                    field,
                    state: ReadingState::Unavailable,
                    control: None,
                    inactive: false,
                };
                if let Some(value) = read(field) {
                    let editable = match field {
                        BackgroundBrightness | BackgroundTemperature | BackgroundRgb => {
                            read(BackgroundPower) == Some(Value::Bool(true))
                        }
                        Brightness | Temperature | Rgb => read(Power) == Some(Value::Bool(true)),
                        _ => true,
                    };
                    if editable {
                        let (grant, control) = Grant::issue(&value, field.domain(&target.model));
                        snapshot.lights.insert(field, grant);
                        row.control = Some(control);
                    }
                    row.state = ReadingState::Value {
                        value,
                        choice: None,
                    };
                }
                row
            })
            .collect())
    }

    pub async fn set_light(
        &self,
        catalog: &Catalog<impl Store>,
        country: &str,
        change: &LightChange,
        current: impl Fn() -> bool,
    ) -> anyhow::Result<WriteResult> {
        use WriteResult::*;
        let LightChange {
            target,
            field,
            value,
            ticket,
        } = change;
        let Some((order, true)) = self.inventory.member(country, target) else {
            return Ok(Stale);
        };
        let Some(_op) = Operation::begin(&self.inventory, &target.did) else {
            return Ok(Busy);
        };
        // Consume the whole view before any await, including on cancellation.
        // A delayed duplicate must leave a newer view intact.
        let claimed = self.inventory.update(target, order, |m| {
            let slot = if *field == Lan {
                &mut m.lan
            } else {
                &mut m.controls
            };
            slot.take_if(|s| s.lights.get(field).is_some_and(|g| &g.ticket == ticket))
        });
        let Some(Some(mut snapshot)) = claimed else {
            return Ok(Stale);
        };
        let valid = || {
            current()
                && self.inventory.member(country, target) == Some((order, true))
                && snapshot.eligible(catalog, target)
        };
        if !valid() || !snapshot.fresh(catalog) {
            return Ok(Stale);
        }
        if snapshot.lights[field].reported == *value {
            return Ok(Invalid);
        }
        let Some((method, params)) = field.command(&target.model, value) else {
            return Ok(Invalid);
        };
        let reply = self.light_rpc(country, target, method, params).await;
        if !valid() {
            return Ok(Unknown);
        }
        match reply {
            Err(e) if e.is::<SessionExpired>() => return Err(e),
            Ok(result) if result == [json!("ok")] => (),
            Ok(result) if result == [json!("error")] => return Ok(Rejected),
            _ => return Ok(Unknown),
        }
        // Allow the transition to settle. Never poll or resend, even on renewal.
        let delay = if matches!(field, Power | BackgroundPower) {
            1000
        } else {
            500
        };
        sleep(Duration::from_millis(delay)).await;
        if !valid() {
            return Ok(Unknown);
        }
        if catalog.wall_time().is_none() {
            return Ok(Acknowledged {
                pending: false,
                check: Check::Unavailable,
            });
        }
        let response = self.read_field(country, target, *field).await;
        if !valid() {
            return Ok(Unknown);
        }
        let check = match response {
            Err(e) if e.is::<SessionExpired>() => return Err(e.context(Accepted(false))),
            Ok(Some(actual)) => {
                let matched = actual == *value;
                let state = ReadingState::Value {
                    value: actual,
                    choice: None,
                };
                if matched {
                    // Changing light power or mode can invalidate sibling values.
                    // Only LAN has a fully refreshed view after this single check.
                    let ticket = if *field == Lan && snapshot.fresh(catalog) {
                        let (grant, control) = Grant::issue(value, Domain::Toggle);
                        snapshot.lights.insert(Lan, grant);
                        self.inventory.update(target, order, |m| {
                            m.lan = Some(snapshot);
                            control.ticket
                        })
                    } else {
                        None
                    };
                    Check::Matched { state, ticket }
                } else {
                    Check::Different { state }
                }
            }
            _ => Check::Unavailable,
        };
        Ok(Acknowledged {
            pending: false,
            check,
        })
    }
}
