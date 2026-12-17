//! Public MIoT v2 metadata for inspection. A released spec describes a model,
//! not the current state, permissions or implemented features of a device.
mod cache;
mod spec;

use crate::{HttpRequest, HttpTransport};
use cache::Cache;
use serde::{de::DeserializeOwned, Deserialize};
pub use spec::{Action, Choice, Property, Service, Specification};

const INSTANCES: &str = "https://miot-spec.org/miot-spec-v2/instances";
const INSTANCE: &str = "https://miot-spec.org/miot-spec-v2/instance";
const INDEX_LIMIT: usize = 4 * 1024 * 1024;
const SPEC_LIMIT: usize = 512 * 1024;

#[derive(Debug)]
pub struct Unavailable;

impl std::fmt::Display for Unavailable {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("MIoT specification unavailable")
    }
}

impl std::error::Error for Unavailable {}

#[derive(Default)]
pub struct Catalog {
    index: Cache<Index, 1>,
    specs: Cache<Specification, 32>,
}

impl Catalog {
    /// `None` means no matching release. Errors are retryable. Only the
    /// catalog supplies outbound URNs. A nonempty inventory spec_type pins
    /// an exact release, otherwise select the highest numeric version.
    pub async fn lookup(
        &self,
        transport: &impl HttpTransport,
        model: &str,
        spec_type: Option<&str>,
    ) -> Result<Option<Specification>, Unavailable> {
        if model.is_empty() || model.len() > 128 || !model.split('.').all(identifier) {
            return Ok(None);
        }
        let hint = spec_type.filter(|s| !s.is_empty());
        if hint.is_some_and(|s| s.len() > 256) {
            return Ok(None);
        }
        let index = self
            .index
            .get(INSTANCES, async {
                let request = HttpRequest::get(INSTANCES).query("status", "released");
                let index: Index = fetch(transport, request, INDEX_LIMIT).await?;
                if index.instances.len() > 50_000 || index.releases().next().is_none() {
                    return Err(Unavailable);
                }
                Ok(index)
            })
            .await?;
        let release = index.resolve(model, hint).inspect_err(|_| {
            // A conflicting/malformed release must not break Retry for a day.
            self.index.discard(&index);
        })?;
        let Some(urn) = release else {
            return Ok(None);
        };
        let spec = self
            .specs
            .get(urn, async {
                let request = HttpRequest::get(INSTANCE).query("type", urn);
                let spec: Specification = fetch(transport, request, SPEC_LIMIT).await?;
                spec.validate(urn)
            })
            .await?;
        Ok(Some((*spec).clone()))
    }
}

async fn fetch<T: DeserializeOwned>(
    transport: &impl HttpTransport,
    mut request: HttpRequest,
    limit: usize,
) -> Result<T, Unavailable> {
    request.response_limit = Some(limit);
    let response = transport.execute(request).await.map_err(|_| Unavailable)?;
    if response.status != 200 || response.body.len() > limit {
        return Err(Unavailable);
    }
    serde_json::from_slice(&response.body).map_err(|_| Unavailable)
}

#[derive(Deserialize)]
struct Index {
    instances: Vec<Row>,
}

// Keep a malformed row's model so it cannot silently select an older
// release. An unrelated bad row should not break every model in the index.
#[derive(Deserialize)]
#[serde(untagged)]
enum Row {
    Release(Release),
    Malformed { model: String },
    Unidentified(serde::de::IgnoredAny),
}

#[derive(Deserialize)]
struct Release {
    model: String,
    version: u32,
    #[serde(rename = "type")]
    urn: String,
    // The released-only endpoint omits status. Never select an explicitly
    // different status, even if it has a higher version.
    #[serde(default = "released")]
    status: String,
}

fn released() -> String {
    "released".into()
}

impl Index {
    fn releases(&self) -> impl Iterator<Item = &Release> + Clone {
        self.instances.iter().filter_map(|row| match row {
            Row::Release(item) => Some(item),
            _ => None,
        })
    }

    fn resolve(&self, model: &str, hint: Option<&str>) -> Result<Option<&str>, Unavailable> {
        if self
            .instances
            .iter()
            .any(|row| matches!(row, Row::Malformed { model: name } if name == model))
        {
            return Err(Unavailable);
        }
        let mut matches = self.releases().filter(|item| {
            item.model == model
                && item.status == "released"
                && hint.is_none_or(|urn| urn == item.urn)
        });
        let Some(latest) = matches.clone().max_by_key(|item| item.version) else {
            return Ok(None);
        };
        if matches.any(|item| item.version == latest.version && item.urn != latest.urn)
            || device_urn(&latest.urn)?.1 != latest.version
        {
            return Err(Unavailable);
        }
        Ok(Some(&latest.urn))
    }
}

fn identifier(s: &str) -> bool {
    !s.is_empty()
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

fn code(s: &str) -> bool {
    s.len() == 8 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn parse_version(s: &str) -> Option<u32> {
    s.parse::<u32>()
        .ok()
        .filter(|n| *n > 0 && s == n.to_string())
}

// Only a full, canonical device URN from the released index may go on the wire.
fn device_urn(urn: &str) -> Result<(&str, u32), Unavailable> {
    let mut fields = urn
        .strip_prefix("urn:miot-spec-v2:device:")
        .ok_or(Unavailable)?
        .split(':');
    let name = fields.next().filter(|s| identifier(s)).ok_or(Unavailable)?;
    if urn.len() > 256 || !fields.next().is_some_and(code) || !fields.next().is_some_and(identifier)
    {
        return Err(Unavailable);
    }
    let version = fields.next().and_then(parse_version).ok_or(Unavailable)?;
    if !fields.next().is_none_or(code) || fields.next().is_some() {
        return Err(Unavailable);
    }
    Ok((name, version))
}
