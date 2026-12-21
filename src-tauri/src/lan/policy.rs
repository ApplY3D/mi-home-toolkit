//! What may be contacted and what may be sent. Nothing here does either.
use miio::miot::{Domain, LightField};
use serde_json::{json, Value};

// Classic color3–5 bulbs only. Lamp15 uses a narrower cloud range.
// See [limits](../../../docs/limits.md#property-controls).
pub const WARMTH: (u32, u32) = (1700, 6500);

pub const FIELDS: [LightField; 4] = [
    LightField::Power,
    LightField::Brightness,
    LightField::Temperature,
    LightField::Rgb,
];

pub fn domain(field: LightField) -> Option<Domain> {
    let range = |(min, max)| Domain::Range { min, max, step: 1 };
    Some(match field {
        LightField::Power => Domain::Toggle,
        LightField::Brightness => range((1, 100)),
        LightField::Temperature => range(WARMTH),
        LightField::Rgb => Domain::Rgb { allow_black: false },
        _ => return None,
    })
}

/// One absolute setter for a valid value. Never a toggle, scene or setting.
pub fn command(field: LightField, value: &Value) -> Option<(&'static str, Value)> {
    if !domain(field)?.contains(value) {
        return None;
    }
    let (method, value) = match field {
        LightField::Power => {
            let power = if value.as_bool()? { "on" } else { "off" };
            ("set_power", json!(power))
        }
        LightField::Brightness => ("set_bright", value.clone()),
        LightField::Temperature => ("set_ct_abx", value.clone()),
        LightField::Rgb => ("set_rgb", value.clone()),
        _ => return None,
    };
    // The duration is ignored for a sudden change but has a 30 ms minimum.
    Some((method, json!([value, "sudden", 30])))
}
