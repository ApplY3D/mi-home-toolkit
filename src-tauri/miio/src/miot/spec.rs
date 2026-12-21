use super::{code, identifier, parse_version, Unavailable};
use serde::{Deserialize, Serialize, Serializer};
use serde_json::{Number, Value};
use std::collections::HashSet;

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Specification {
    /// Last-known-good metadata for read-only inspection after a failed refresh.
    #[serde(skip_deserializing)]
    pub stale: bool,
    #[serde(rename(deserialize = "type"))]
    pub urn: String,
    #[serde(default, rename(deserialize = "description"))]
    pub label: String,
    pub services: Vec<Service>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Service {
    // Require named fields for control metadata. Serde otherwise accepts
    // positional arrays, including arrays in place of action definitions.
    #[serde(flatten, skip_serializing)]
    _extra: serde::de::IgnoredAny,
    pub iid: u32,
    #[serde(rename(deserialize = "type"))]
    pub urn: String,
    #[serde(default, rename(deserialize = "description"))]
    pub label: String,
    #[serde(default)]
    pub properties: Vec<Property>,
    #[serde(default)]
    pub actions: Vec<Action>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Property {
    #[serde(flatten, skip_serializing)]
    _extra: serde::de::IgnoredAny,
    pub iid: u32,
    #[serde(rename(deserialize = "type"))]
    pub urn: String,
    #[serde(default, rename(deserialize = "description"))]
    pub label: String,
    #[serde(default)]
    pub format: String,
    /// Recognized declarations only. Suppress write on ambiguous metadata.
    /// This field alone cannot authorize a command.
    #[serde(default)]
    pub access: Vec<String>,
    pub unit: Option<String>,
    #[serde(
        rename(deserialize = "value-range"),
        serialize_with = "serialize_range"
    )]
    pub range: Option<[Number; 3]>,
    #[serde(default, rename(deserialize = "value-list"))]
    pub values: Vec<Choice>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Choice {
    #[serde(serialize_with = "serialize_choice")]
    pub value: Value,
    #[serde(default, rename(deserialize = "description"))]
    pub label: String,
}

// Both IPC paths pass through JavaScript JSON.parse. Keep integers exact
// in Rust and use decimal text only where JS numbers would lose precision.
pub(super) const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

fn ipc_number(n: &Number) -> Value {
    if !n.is_f64()
        && n.as_i64()
            .is_none_or(|v| v.unsigned_abs() > MAX_SAFE_INTEGER)
    {
        Value::String(n.to_string())
    } else {
        Value::Number(n.clone())
    }
}

fn serialize_range<S: Serializer>(
    range: &Option<[Number; 3]>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    range
        .as_ref()
        .map(|r| r.each_ref().map(ipc_number))
        .serialize(serializer)
}

pub(super) fn serialize_choice<S: Serializer>(
    value: &Value,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    match value {
        Value::Number(n) => ipc_number(n).serialize(serializer),
        _ => value.serialize(serializer),
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Action {
    #[serde(flatten, skip_serializing)]
    _extra: serde::de::IgnoredAny,
    pub iid: u32,
    #[serde(rename(deserialize = "type"))]
    pub urn: String,
    #[serde(default, rename(deserialize = "description"))]
    pub label: String,
    // References are PIIDs in this service. Absent is distinct from an
    // explicit empty parameter list. Neither implies an executable action.
    #[serde(rename(deserialize = "in"))]
    pub inputs: Option<Vec<u32>>,
    #[serde(rename(deserialize = "out"))]
    pub outputs: Option<Vec<u32>>,
}

impl Specification {
    pub(super) fn validate(mut self, expected: &str) -> Result<Self, Unavailable> {
        // Bound the work of walking a public document. Editors have tighter limits.
        // See [limits](../../../../docs/limits.md#property-controls).
        if self.urn != expected || self.services.len() > 256 {
            return Err(Unavailable);
        }
        if self.label.trim().is_empty() {
            self.label = super::device_urn(expected)?.0.replace('-', " ");
        }
        unique(self.services.iter().map(|s| s.iid))?;
        let mut count = 0;
        for service in &mut self.services {
            label(&service.urn, "service", &mut service.label)?;
            unique(service.properties.iter().map(|p| p.iid))?;
            unique(service.actions.iter().map(|a| a.iid))?;
            count += service.properties.len() + service.actions.len();
            for property in &mut service.properties {
                label(&property.urn, "property", &mut property.label)?;
                property.validate()?;
            }
            for action in &mut service.actions {
                label(&action.urn, "action", &mut action.label)?;
                for refs in [&action.inputs, &action.outputs].into_iter().flatten() {
                    if refs.contains(&0) || refs.len() > 256 {
                        return Err(Unavailable);
                    }
                }
            }
        }
        if !(1..=2048).contains(&count) {
            return Err(Unavailable);
        }
        Ok(self)
    }
}

fn unique(ids: impl Iterator<Item = u32>) -> Result<(), Unavailable> {
    let mut seen = HashSet::new();
    for id in ids {
        if id == 0 || !seen.insert(id) {
            return Err(Unavailable);
        }
    }
    Ok(())
}

// Public specs include dotted names (pm2.5), bare type codes and vendor suffixes such as ":1:1".
fn label(urn: &str, kind: &str, label: &mut String) -> Result<(), Unavailable> {
    if urn.len() > 256 {
        return Err(Unavailable);
    }
    let mut fields = urn.split(':');
    if fields.next() != Some("urn")
        || !fields.next().is_some_and(identifier)
        || fields.next() != Some(kind)
    {
        return Err(Unavailable);
    }
    let name = fields.next().ok_or(Unavailable)?;
    if !name.split('.').all(identifier) || !fields.next().is_some_and(code) {
        return Err(Unavailable);
    }
    if let Some(product) = fields.next() {
        if !identifier(product)
            || fields.next().and_then(parse_version).is_none()
            || fields
                .next()
                .is_some_and(|s| s.len() > 64 || !identifier(s))
            || fields.next().is_some()
        {
            return Err(Unavailable);
        }
    }
    // Xiaomi Home also uses the component name when a description is empty.
    // https://github.com/XiaoMi/ha_xiaomi_home/blob/75b3acb6325a3a8d295688b13904737d6738a6a5/custom_components/xiaomi_home/miot/miot_spec.py#L1441-L1513
    if label.trim().is_empty() {
        *label = name.replace('-', " ");
    }
    Ok(())
}

impl Property {
    fn numeric(&self) -> bool {
        matches!(
            self.format.as_str(),
            "uint8" | "uint16" | "uint32" | "int8" | "int16" | "int32" | "int64" | "float"
        )
    }

    pub(super) fn supported(&self) -> bool {
        self.numeric() || matches!(self.format.as_str(), "bool" | "string")
    }

    fn validate(&mut self) -> Result<(), Unavailable> {
        let format = self.format.as_str();
        let mut flags = HashSet::new();
        if !self
            .access
            .iter()
            .all(|s| matches!(s.as_str(), "read" | "write" | "notify") && flags.insert(s))
        {
            self.access
                .retain(|s| matches!(s.as_str(), "read" | "notify"));
            self.access.sort();
            self.access.dedup();
        }
        if !self.supported() {
            self.access.retain(|s| s != "write");
        }
        if let Some([min, max, step]) = &self.range {
            let reversed = match (min.as_i64(), max.as_i64()) {
                (Some(a), Some(b)) => a > b,
                _ => min.as_f64() > max.as_f64(),
            };
            if reversed || !step.as_f64().is_some_and(|v| v > 0.) || !self.values.is_empty() {
                return Err(Unavailable);
            }
            if !self.numeric() || ![min, max, step].into_iter().all(|v| number_fits(format, v)) {
                self.access.retain(|s| s != "write");
            }
        }
        if self.values.len() > 512 {
            return Err(Unavailable);
        }
        let mut seen = HashSet::new();
        for choice in &self.values {
            let valid = match &choice.value {
                Value::Number(n) => number_fits(format, n),
                Value::String(_) => format == "string",
                Value::Bool(_) => format == "bool",
                _ => return Err(Unavailable),
            };
            if !valid || !seen.insert(choice_key(&choice.value)) {
                self.access.retain(|s| s != "write");
            }
        }
        Ok(())
    }
}

// Treat 1 and 1.0 as the same choice on both IPC targets.
pub(super) fn choice_key(value: &Value) -> Value {
    match value.as_f64() {
        Some(n) if n.abs() <= MAX_SAFE_INTEGER as f64 => Value::from(n + 0.0),
        _ => value.clone(),
    }
}

pub(super) fn number_fits(format: &str, number: &Number) -> bool {
    if format == "int64" {
        return number.is_i64();
    }
    let Some(n) = number.as_f64() else {
        return false;
    };
    let (min, max) = match format {
        "float" => return n.is_finite(),
        "uint8" => (0., u8::MAX as f64),
        "uint16" => (0., u16::MAX as f64),
        "uint32" => (0., u32::MAX as f64),
        "int8" => (i8::MIN as f64, i8::MAX as f64),
        "int16" => (i16::MIN as f64, i16::MAX as f64),
        "int32" => (i32::MIN as f64, i32::MAX as f64),
        _ => return false,
    };
    n.fract() == 0. && (min..=max).contains(&n)
}

impl Specification {
    pub(super) fn mark_stale(&mut self) {
        self.stale = true;
        // Never expose even a tentative write flag on a fallback copy.
        for service in &mut self.services {
            for property in &mut service.properties {
                property.access.retain(|flag| flag != "write");
            }
        }
    }

    // Store only validated, recognized fields. Reuse the public parser on
    // read, preserving i64 numbers before the lossy JS boundary.
    pub(crate) fn serialize_document<S: Serializer>(
        &self,
        serializer: S,
    ) -> Result<S::Ok, S::Error> {
        use serde_json::json;
        let services: Vec<_> = self
            .services
            .iter()
            .map(|s| {
                let properties: Vec<_> = s
                    .properties
                    .iter()
                    .map(|p| {
                        let choices: Vec<_> = p
                            .values
                            .iter()
                            .map(|c| {
                                json!({
                                    "value": c.value, "description": c.label
                                })
                            })
                            .collect();
                        json!({
                            "iid": p.iid, "type": p.urn, "description": p.label,
                            "format": p.format, "access": p.access, "unit": p.unit,
                            "value-range": p.range, "value-list": choices
                        })
                    })
                    .collect();
                let actions: Vec<_> = s
                    .actions
                    .iter()
                    .map(|a| {
                        json!({
                            "iid": a.iid, "type": a.urn, "description": a.label,
                            "in": a.inputs, "out": a.outputs
                        })
                    })
                    .collect();
                json!({
                    "iid": s.iid, "type": s.urn, "description": s.label,
                    "properties": properties, "actions": actions
                })
            })
            .collect();
        json!({"type": self.urn, "description": self.label, "services": services})
            .serialize(serializer)
    }
}
