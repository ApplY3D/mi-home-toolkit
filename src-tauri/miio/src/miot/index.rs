use super::{device_urn, valid_model, Failure, Unavailable};
use serde::{Deserialize, Serialize};

#[derive(Deserialize, Serialize)]
pub(super) struct Index {
    // Only published control snapshots share this identity. Pending reads
    // and unmapped devices stay bound to the exact registry response.
    #[serde(skip)]
    pub(super) generation: std::sync::Arc<()>,
    instances: Vec<Row>,
}

// Keep a malformed row's model so it cannot silently select an older
// release. An unrelated bad row should not break every model in the index.
#[derive(Deserialize, Serialize, PartialEq)]
#[serde(untagged)]
enum Row {
    Release(Release),
    Malformed {
        model: String,
    },
    #[serde(skip_serializing)]
    Unidentified(serde::de::IgnoredAny),
}

#[derive(Clone, Deserialize, Serialize, PartialEq)]
pub(super) struct Release {
    pub model: String,
    version: u32,
    #[serde(rename = "type")]
    pub urn: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    ts: Option<u64>,
    // The released-only endpoint omits status.
    #[serde(default = "released", skip_serializing)]
    status: String,
}

fn released() -> String {
    "released".into()
}

impl Index {
    pub(super) fn rows(&self) -> usize {
        self.instances.len()
    }

    pub(super) fn ordinal(&self, release: &Release) -> Option<usize> {
        self.instances
            .iter()
            .position(|row| matches!(row, Row::Release(r) if std::ptr::eq(r, release)))
    }

    pub(super) fn inherit(&mut self, old: &Self) {
        // Changed mappings retire their own records before publication.
        // The shared generation tracks continuity of healthy checks only.
        self.generation = old.generation.clone();
    }

    pub fn validate(mut self) -> Result<Self, Failure> {
        if self.instances.len() > 50_000
            || self
                .instances
                .iter()
                .all(|row| matches!(row, Row::Unidentified(_)))
        {
            return Err(Failure::Transient);
        }
        // A malformed document cannot establish that releases disappeared.
        // An explicit withdrawal, unlike an unparseable row, is authoritative.
        let mut withdrawn = false;
        self.instances.retain_mut(|row| match row {
            Row::Unidentified(_) => false,
            Row::Malformed { model } => valid_model(model),
            Row::Release(item) => {
                if !valid_model(&item.model) {
                    return false;
                }
                if !device_urn(&item.urn).is_ok_and(|(_, version)| version == item.version) {
                    *row = Row::Malformed {
                        model: std::mem::take(&mut item.model),
                    };
                } else if item.status != "released" {
                    withdrawn = true;
                    return false;
                }
                true
            }
        });
        if !self
            .instances
            .iter()
            .any(|row| matches!(row, Row::Release(_)))
        {
            return Err(if withdrawn {
                Failure::Invalid
            } else {
                Failure::Transient
            });
        }
        Ok(self)
    }

    pub fn resolve(
        &self,
        model: &str,
        hint: Option<&str>,
    ) -> Result<Option<&Release>, Unavailable> {
        let mut latest: Option<&Release> = None;
        let mut conflict = false;
        for row in &self.instances {
            match row {
                Row::Malformed { model: name } if name == model => return Err(Unavailable),
                Row::Release(item)
                    if item.model == model && hint.is_none_or(|urn| urn == item.urn) =>
                {
                    match latest {
                        Some(best) if item.version < best.version => {}
                        Some(best) if item.version == best.version => conflict |= item != best,
                        _ => {
                            conflict = false;
                            latest = Some(item);
                        }
                    }
                }
                _ => {}
            }
        }
        if conflict {
            return Err(Unavailable);
        }
        Ok(latest)
    }
}
