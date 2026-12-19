//! Standard device + service + property triples only. Compare the published
//! mappings preserved in these device definitions (including private siblings):
//! https://github.com/merdok/homebridge-miot/blob/db5161206ed2e537369e8a75c68b5b765248ba66/lib/modules/light/devices/yeelink.light.color2.js#L20-L44
//! https://github.com/merdok/homebridge-miot/blob/db5161206ed2e537369e8a75c68b5b765248ba66/lib/modules/fan/devices/zhimi.fan.za5.js#L20-L57
//! https://github.com/merdok/homebridge-miot/blob/db5161206ed2e537369e8a75c68b5b765248ba66/lib/modules/fan/devices/dmaker.fan.p5.js
use crate::miot::{Choice, Property, Service, Specification};
use serde::Serialize;
use serde_json::Value;
use std::collections::HashSet;

#[derive(Serialize)]
#[serde(tag = "kind")]
pub enum Domain {
    Toggle,
    Rgb,
    Range { min: u32, max: u32, step: u32 },
    Choice { options: Vec<Choice> },
}

impl Domain {
    pub fn contains(&self, value: &Value) -> bool {
        match self {
            Self::Toggle => value.is_boolean(),
            Self::Rgb => matches!(value.as_u64(), Some(1..=0xffffff)),
            Self::Range { min, max, step } => value
                .as_u64()
                .and_then(|v| u32::try_from(v).ok())
                .is_some_and(|v| (*min..=*max).contains(&v) && (v - min) % step == 0),
            Self::Choice { options } => options.iter().any(|c| c.value == *value),
        }
    }
}

// The catalog parser has validated syntax, positive versions and unique
// instance IDs. For controls also require the standard namespace, exact
// name/code and, if present, the device's own product suffix.
fn standard<'a>(urn: &'a str, product: &str) -> Option<(&'a str, &'a str)> {
    let mut parts = urn.strip_prefix("urn:miot-spec-v2:")?.split(':');
    parts.next()?;
    let key = (parts.next()?, parts.next()?);
    if let Some(owner) = parts.next() {
        if owner != product || parts.next().is_none() || parts.next().is_some() {
            return None;
        }
    }
    Some(key)
}

// Private codes have their own numbering, but a reused standard name
// (even private), or a reused code in the standard namespace, is ambiguous.
pub(super) fn collides(urn: &str, (name, code): (&str, &str)) -> bool {
    let mut parts = urn.split(':');
    let standard = parts
        .nth(1)
        .is_some_and(|ns| ns.eq_ignore_ascii_case("miot-spec-v2"));
    parts.nth(1).is_some_and(|n| n.eq_ignore_ascii_case(name))
        || (standard && parts.next().is_some_and(|c| c.eq_ignore_ascii_case(code)))
}

pub(super) fn distinct_property(
    service: &Service,
    p: &Property,
    key: (&str, &str),
) -> Option<String> {
    let name = label(&p.label)?;
    (!service.properties.iter().any(|other| {
        other.iid != p.iid
            && (collides(&other.urn, key) || label(&other.label).as_ref() == Some(&name))
    }))
    .then_some(name)
}

pub(super) fn distinct_service(
    spec: &Specification,
    service: &Service,
    key: (&str, &str),
) -> Option<String> {
    let name = label(&service.label)?;
    (!spec.services.iter().any(|s| {
        // Multiple standard instances (e.g. left/right lights) are
        // legitimate. A different namespace or conflicting pair isn't.
        let same = s
            .urn
            .strip_prefix("urn:miot-spec-v2:service:")
            .is_some_and(|rest| {
                let mut parts = rest.split(':');
                (parts.next(), parts.next()) == (Some(key.0), Some(key.1))
            });
        s.iid != service.iid
            && (label(&s.label).as_ref() == Some(&name) || (!same && collides(&s.urn, key)))
    }))
    .then_some(name)
}

// Avoid blank, visually duplicated or invisible labels. Unrecognized
// descriptions are still available in the read-only snapshot.
pub(super) fn label(text: &str) -> Option<String> {
    if text.len() > 80 || !text.bytes().all(|b| b == b' ' || b.is_ascii_graphic()) {
        return None;
    }
    let key = text
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase();
    (!key.is_empty()).then_some(key)
}

pub(super) fn domain(spec: &Specification, siid: u32, piid: u32) -> Option<(&Property, Domain)> {
    readable_domain(spec, siid, piid).filter(|(p, _)| p.access.iter().any(|a| a == "write"))
}

// A read-only switch can establish power, but its display hint alone cannot.
pub(super) fn power_switch(spec: &Specification, siid: u32, piid: u32) -> bool {
    matches!(readable_domain(spec, siid, piid), Some((_, Domain::Toggle)))
}

fn readable_domain(spec: &Specification, siid: u32, piid: u32) -> Option<(&Property, Domain)> {
    let service = spec.services.iter().find(|s| s.iid == siid)?;
    let p = service.properties.iter().find(|p| p.iid == piid)?;
    let mut device = spec
        .urn
        .strip_prefix("urn:miot-spec-v2:device:")?
        .split(':');
    let kind = (device.next()?, device.next()?);
    let product = device.next()?;
    let service_type = standard(&service.urn, product)?;
    let property = standard(&p.urn, product)?;
    distinct_service(spec, service, service_type)?;
    let property_label = distinct_property(service, p, property)?;
    if !p.access.iter().any(|a| a == "read") {
        return None;
    }
    let fan = match (kind, service_type) {
        (("light", "0000A001"), ("light", "00007802")) => false,
        (("fan", "0000A005"), ("fan", "00007808")) => true,
        _ => return None,
    };
    let unit = p.unit.as_deref().unwrap_or("none");
    let control = match (fan, property, p.format.as_str(), unit) {
        (_, ("on", "00000006"), "bool", "none")
            if p.range.is_none()
                && p.values.is_empty()
                && matches!(
                    property_label.as_str(),
                    "on" | "power" | "switch" | "power switch" | "switch status" | "on/off"
                ) =>
        {
            Some(Domain::Toggle)
        }
        (false, ("brightness", "0000000D"), "uint8", "percentage" | "%") => range(p, 0, 100),
        (false, ("color-temperature", "0000000F"), "uint16" | "uint32", "kelvin") => {
            range(p, 1, 25000)
        }
        (true, ("fan-level", "00000016"), "uint8", "none") if p.range.is_some() => range(p, 0, 255),
        (true, ("fan-level", "00000016") | ("mode", "00000008"), "uint8", "none") => {
            if !(2..=64).contains(&p.values.len()) || p.range.is_some() {
                return None;
            }
            let mut labels = HashSet::new();
            let mut values = HashSet::new();
            for choice in &p.values {
                let name = label(&choice.label)?;
                let value = u8::try_from(choice.value.as_u64()?).ok()?;
                // A generic Mode list can also contain unrelated operations.
                // Limit it to familiar airflow settings and numbered levels.
                let known = match property.0 {
                    "mode" => matches!(
                        name.as_str(),
                        "natural wind"
                            | "straight wind"
                            | "natural"
                            | "normal"
                            | "standard"
                            | "direct"
                            | "sleep"
                            | "silent"
                            | "breeze"
                            | "auto"
                    ),
                    _ => {
                        name.parse::<u8>().is_ok_and(|n| n.to_string() == name)
                            || matches!(
                                name.as_str(),
                                "low" | "medium" | "high" | "auto" | "silent" | "turbo"
                            )
                    }
                };
                if !known || !labels.insert(name) || !values.insert(value) {
                    return None;
                }
            }
            Some(Domain::Choice {
                options: p.values.clone(),
            })
        }
        _ => None,
    }?;
    Some((p, control))
}

pub(super) fn range(p: &Property, lower: u32, upper: u32) -> Option<Domain> {
    // Only unsigned integer formats reach here. Reject lossy conversions,
    // fractional steps and endpoints a native range input can't reach.
    let [a, b, c] = p.range.as_ref()?;
    let min = u32::try_from(a.as_u64()?).ok()?;
    let max = u32::try_from(b.as_u64()?).ok()?;
    let step = u32::try_from(c.as_u64()?).ok()?;
    (p.values.is_empty()
        && min >= lower
        && min < max
        && max <= upper
        && step > 0
        && (max - min) % step == 0)
        .then_some(Domain::Range { min, max, step })
}
