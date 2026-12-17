//! Standard device + service + property triples only. Compare the published
//! mappings preserved in these device definitions (including private siblings):
//! https://github.com/merdok/homebridge-miot/blob/db5161206ed2e537369e8a75c68b5b765248ba66/lib/modules/light/devices/yeelink.light.color2.js#L20-L44
//! https://github.com/merdok/homebridge-miot/blob/db5161206ed2e537369e8a75c68b5b765248ba66/lib/modules/fan/devices/zhimi.fan.za5.js#L20-L57
//! https://github.com/merdok/homebridge-miot/blob/db5161206ed2e537369e8a75c68b5b765248ba66/lib/modules/fan/devices/dmaker.fan.p5.js
use crate::miot::{Choice, Property, Specification};
use serde::Serialize;
use serde_json::Value;
use std::collections::HashSet;

#[derive(Serialize)]
#[serde(tag = "kind")]
pub enum Domain {
    Toggle,
    Range { min: u32, max: u32, step: u32 },
    Choice { options: Vec<Choice> },
}

impl Domain {
    pub(super) fn contains(&self, value: &Value) -> bool {
        match self {
            Self::Toggle => value.is_boolean(),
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

// Even a sibling rejected by standard() for its product or extended
// suffix can make the same standard property ambiguous.
fn same_property(urn: &str, (name, code): (&str, &str)) -> bool {
    let Some(rest) = urn.strip_prefix("urn:miot-spec-v2:property:") else {
        return false;
    };
    let mut parts = rest.split(':');
    parts.next() == Some(name) && parts.next().is_some_and(|s| s.eq_ignore_ascii_case(code))
}

// Avoid blank, visually duplicated or invisible labels. Unrecognized
// descriptions are still available in the read-only snapshot.
fn label(text: &str) -> Option<String> {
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
    let service_label = label(&service.label)?;
    let property_label = label(&p.label)?;
    if !p.access.iter().any(|a| a == "read")
        || !p.access.iter().any(|a| a == "write")
        || spec
            .services
            .iter()
            .any(|s| s.iid != siid && label(&s.label).as_ref() == Some(&service_label))
        || service.properties.iter().any(|other| {
            other.iid != piid
                && (same_property(&other.urn, property)
                    || label(&other.label).as_ref() == Some(&property_label))
        })
    {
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

fn range(p: &Property, lower: u32, upper: u32) -> Option<Domain> {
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
