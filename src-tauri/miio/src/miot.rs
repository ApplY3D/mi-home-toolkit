//! Public MIoT v2 metadata and private cloud snapshots. A released spec
//! describes a model. Only a signed read supplies current device values.
mod bundle;
mod cache;
#[cfg(not(target_arch = "wasm32"))]
mod files;
mod index;
mod readings;
#[cfg(not(target_arch = "wasm32"))]
pub use readings::local;
pub(crate) use readings::{supports_lan, Inventory};
pub use readings::{
    ActionControl, ActionInput, ActionKind, ActionResult, Argument, Change, Check, Control, Domain,
    Invocation, LanControl, LightChange, LightField, LightReading, ReadTarget, Reading,
    ReadingService, ReadingState, Readings, WriteResult,
};
mod spec;
mod store;

use crate::{HttpRequest, HttpTransport, TransportError};
use cache::{Entry, SpecEntry, Specs};
#[cfg(not(target_arch = "wasm32"))]
pub use files::FileStore;
use index::{Index, Release};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
pub use spec::{Action, Choice, Property, Service, Specification};
use std::sync::{Arc, Mutex};
use std::time::Duration;
pub use store::{Slot, Store};

const INSTANCES: &str = "https://miot-spec.org/miot-spec-v2/instances";
const INSTANCE: &str = "https://miot-spec.org/miot-spec-v2/instance";
const INDEX_LIMIT: usize = 4 * 1024 * 1024;
const SPEC_LIMIT: usize = 512 * 1024;

#[derive(Clone, Copy, Debug)]
pub struct Unavailable;

impl std::fmt::Display for Unavailable {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("MIoT specification unavailable")
    }
}

impl std::error::Error for Unavailable {}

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

fn valid_model(model: &str) -> bool {
    model.len() <= 128 && model.split('.').all(identifier)
}

const HOUR: u64 = 3600;
// Recheck the release list more often than individual versioned bodies.
// A cache hit alone never grants permission to write.
// See [limits](../../../docs/limits.md#catalog).
const INDEX_TTL: u64 = 7 * 24 * HOUR;
const SPEC_TTL: u64 = 30 * 24 * HOUR;
const FORMAT: u8 = 1;

#[derive(Clone, Copy, Debug)]
enum Failure {
    Outage,
    Transient,
    Invalid,
    Superseded,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Record<T> {
    // A mutable record must be checked online in this process to authorize
    // writes. Packaged selections are separate and cannot deserialize here.
    #[serde(skip)]
    verified: bool,
    format: u8,
    fetched_at: u64,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    retry: bool,
    data: T,
}

impl<T> Record<T> {
    fn fresh(&self, now: u64, ttl: u64) -> bool {
        self.fetched_at != 0
            && now
                .checked_sub(self.fetched_at)
                .is_some_and(|age| age < ttl)
    }
}

impl<T: Serialize> Record<T> {
    // A failed manual check may precede expiry. Keep the original age and
    // require a retry on restart, only for the validated record we inspected.
    fn mark_for_retry(&self, previous: &str, slot: Slot) -> Option<String> {
        if self.retry || serde_json::to_string(self).ok()? != previous {
            return None;
        }
        let text = serde_json::to_string(&Record {
            verified: false,
            format: FORMAT,
            fetched_at: self.fetched_at,
            retry: true,
            data: &self.data,
        })
        .ok()?;
        (text.len() <= slot.limit()).then_some(text)
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Published {
    // Only freshly validated public responses can earn retention space.
    #[serde(skip)]
    source_bytes: usize,
    release: Release,
    #[serde(serialize_with = "Specification::serialize_document")]
    spec: Specification,
}

// Control views must verify restored records once per process. Unlike a
// manual refresh this still shares active requests and respects backoff.
#[derive(Clone, Copy, PartialEq)]
enum Lookup {
    Prepare,
    Inspect,
    Controls,
    RetryControls,
    RetryLocal,
    Refresh,
}

enum Selection {
    Packaged(Arc<SpecEntry>),
    Downloaded(Downloaded),
}

impl Selection {
    fn spec(&self) -> &Specification {
        match self {
            Self::Packaged(entry) => &entry.packaged.get().expect("loaded package").spec,
            Self::Downloaded(view) => &view.record.data.spec,
        }
    }
}

struct Downloaded {
    // Rebinding to an identical registry must keep the older deadline,
    // including while waiting for a preflight or acknowledgement.
    index_at: u64,
    index: Arc<Record<Index>>,
    entry: Arc<SpecEntry>,
    record: Arc<Record<Published>>,
    stale: bool,
    // Only a side that actually failed to refresh can explain a fallback.
    registry_stale: bool,
}

pub struct Catalog<S = ()> {
    store: S,
    bundle: bundle::Bundle,
    index: Entry<Record<Index>>,
    // Ordinary slots only. Snapshot retention has a separate byte budget.
    // See [limits](../../../docs/limits.md#catalog).
    specs: Specs<32>,
    last_miss: Mutex<Option<u64>>,
    #[cfg(test)]
    pub(crate) clock: Option<u64>,
}

impl Default for Catalog {
    fn default() -> Self {
        Self::new(())
    }
}

impl<S: Store> Catalog<S> {
    pub fn new(store: S) -> Self {
        Self {
            store,
            bundle: bundle::Bundle::default(),
            index: Entry::default(),
            specs: Specs::default(),
            last_miss: Mutex::default(),
            #[cfg(test)]
            clock: None,
        }
    }

    fn now(&self) -> u64 {
        self.wall_time().unwrap_or_default().as_secs()
    }

    fn wall_time(&self) -> Option<Duration> {
        #[cfg(test)]
        if let Some(now) = self.clock {
            return (now > 0).then_some(Duration::from_secs(now));
        }
        #[cfg(not(target_arch = "wasm32"))]
        let time = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .ok()?;
        #[cfg(target_arch = "wasm32")]
        let time = {
            // web-time 1.1 panics on negative JS timestamps. Reject invalid
            // dates before signing, including non-finite or out-of-range ones.
            let ms = js_sys::Date::now();
            if !(0.0..=8.64e15).contains(&ms) || ms.fract() != 0.0 {
                return None;
            }
            Duration::from_millis(ms as u64)
        };
        (!time.is_zero()).then_some(time)
    }

    /// A single early retry budget for the registry, even if many different
    /// models or pins are missing. Never store the requested models.
    fn check_miss(&self, now: u64) -> bool {
        let mut last = self.last_miss.lock().unwrap();
        if last.is_some_and(|at| now.checked_sub(at).is_some_and(|age| age < HOUR)) {
            return false;
        }
        *last = Some(now);
        true
    }

    async fn read<T: DeserializeOwned>(&self, slot: Slot) -> Option<Record<T>> {
        let text = self.store.read(slot).await?;
        if text.len() > slot.limit() {
            return None;
        }
        self.parse_record(&text)
    }

    fn parse_record<T: DeserializeOwned>(&self, text: &str) -> Option<Record<T>> {
        let record: Record<T> = serde_json::from_str(text).ok()?;
        (record.format == FORMAT && record.fetched_at > 0 && record.fetched_at <= self.now())
            .then_some(record)
    }

    async fn refresh<T: Serialize>(
        &self,
        slot: Slot,
        entry: &Entry<Record<T>>,
        request: impl std::future::Future<Output = Result<T, Failure>>,
    ) -> Result<Record<T>, Failure> {
        let previous = self.store.read(slot).await;
        match request.await {
            Ok(data) => {
                let record = Record {
                    verified: true,
                    format: FORMAT,
                    fetched_at: self.now(),
                    retry: false,
                    data,
                };
                // Normalization can expand a document beyond the storage
                // budget. In that case retire the previous record.
                let text = serde_json::to_string(&record)
                    .ok()
                    .filter(|text| text.len() <= slot.limit())
                    .unwrap_or_default();
                self.store.replace(slot, previous, text).await;
                Ok(record)
            }
            Err(error) => {
                let replacement = match (error, previous.as_deref()) {
                    (Failure::Invalid, _) => Some(String::new()),
                    (Failure::Transient | Failure::Outage, Some(text)) => entry
                        .current()
                        .filter(|_| entry.invalidates(error))
                        .and_then(|record| record.mark_for_retry(text, slot)),
                    _ => None,
                };
                if let Some(text) = replacement {
                    self.store.replace(slot, previous, text).await;
                }
                Err(error)
            }
        }
    }

    async fn initialize_index(&self) {
        self.index
            .initialize(async {
                let text = self.store.read(Slot::INDEX).await?;
                let record = (text.len() <= INDEX_LIMIT)
                    .then(|| self.parse_record::<Index>(&text))
                    .flatten()
                    .and_then(|mut record| {
                        record.data = record.data.validate().ok()?;
                        Some(record)
                    });
                if record.is_none() {
                    self.bundle.disable();
                }
                record
            })
            .await;
    }

    async fn load_index(&self, transport: &impl HttpTransport) -> Result<Record<Index>, Failure> {
        self.refresh(Slot::INDEX, &self.index, async {
            let request = HttpRequest::get(INSTANCES).query("status", "released");
            let body = fetch(transport, request, INDEX_LIMIT).await?;
            let index: Index = serde_json::from_slice(&body).map_err(|_| Failure::Transient)?;
            match index.validate() {
                Ok(index) => {
                    self.specs
                        .retire_conflicts(self.index.current().as_ref().map(|r| &r.data), &index);
                    Ok(index)
                }
                Err(error) => {
                    if matches!(error, Failure::Invalid) {
                        self.bundle.disable();
                    }
                    Err(error)
                }
            }
        })
        .await
    }

    /// Background check. A fresh restored index can postpone this check,
    /// but cannot authorize any downloaded metadata for a write.
    pub async fn prepare(&self, transport: &impl HttpTransport) {
        self.initialize_index().await;
        let now = self.now();
        let _ = self
            .index
            .get(
                Lookup::Prepare,
                || self.now(),
                |record, retry| !retry && !record.retry && record.fresh(now, INDEX_TTL),
                self.load_index(transport),
            )
            .await;
    }

    /// Bytes of downloaded catalog data in storage.
    pub async fn size(&self) -> Option<u64> {
        self.store.size().await
    }

    /// Remove all downloaded catalog data. Controls based on it end here too,
    /// and the next lookup downloads and checks what it needs.
    pub async fn clear(&self) -> bool {
        self.bundle.disable();
        self.index.clear();
        self.specs.clear();
        *self.last_miss.lock().unwrap() = None;
        self.bundle.clear(&self.store).await
    }

    pub async fn lookup(
        &self,
        transport: &impl HttpTransport,
        model: &str,
        spec_type: Option<&str>,
    ) -> Result<Option<Specification>, Unavailable> {
        self.inspect(transport, model, spec_type, false).await
    }

    /// Only the registry supplies outbound URNs. A nonempty inventory
    /// spec_type pins an exact release, otherwise select the highest numeric
    /// version. Manual refresh bypasses both TTLs, never release checks.
    pub async fn inspect(
        &self,
        transport: &impl HttpTransport,
        model: &str,
        spec_type: Option<&str>,
        refresh: bool,
    ) -> Result<Option<Specification>, Unavailable> {
        let mode = if refresh {
            Lookup::Refresh
        } else {
            Lookup::Inspect
        };
        let Some(selection) = self.select(transport, model, spec_type, mode).await? else {
            return Ok(None);
        };
        let mut spec = selection.spec().clone();
        if matches!(selection, Selection::Downloaded(view) if view.stale) {
            spec.mark_stale();
        }
        Ok(Some(spec))
    }

    async fn select(
        &self,
        transport: &impl HttpTransport,
        model: &str,
        spec_type: Option<&str>,
        mode: Lookup,
    ) -> Result<Option<Selection>, Unavailable> {
        let verify = matches!(mode, Lookup::Controls | Lookup::RetryLocal);
        let hint = spec_type.filter(|s| !s.is_empty());
        if !valid_model(model) || hint.is_some_and(|s| device_urn(s).is_err()) {
            return Ok(None);
        }
        let registry = &self.index;
        self.initialize_index().await;
        if matches!(
            mode,
            Lookup::Controls | Lookup::Inspect | Lookup::RetryLocal
        ) {
            if let Some(pin) = hint {
                if let Some(entry) = self.packaged(model, pin).await {
                    return Ok(Some(Selection::Packaged(entry)));
                }
            }
        } else {
            // An explicit check must retire the old view even if cancelled.
            self.specs.retire_package(model, hint);
        }
        let now = self.now();
        let (index, registry_stale) = registry
            .get_with(
                mode,
                || self.now(),
                |record, retry| {
                    // A failed manual refresh needs recovery even for an
                    // unresolved model. Entry::get still enforces outage backoff.
                    if retry
                        || record.retry
                        || !record.fresh(now, INDEX_TTL)
                        || (verify && !record.verified)
                    {
                        return false;
                    }
                    matches!(record.data.resolve(model, hint), Ok(Some(_)))
                        || (mode != Lookup::RetryLocal
                            && (record.fresh(now, HOUR) || !self.check_miss(now)))
                },
                self.load_index(transport),
                |old, new| {
                    if old.verified
                        && !old.retry
                        && old.fresh(self.now(), INDEX_TTL)
                        && new.verified
                    {
                        new.data.inherit(&old.data);
                    }
                },
            )
            .await?;
        let Some(release) = index.data.resolve(model, hint)? else {
            return if registry_stale || index.retry {
                Err(Unavailable)
            } else {
                Ok(None)
            };
        };

        let slot = Slot::spec(release);
        let shared = self.specs.entry(release, self.now())?;
        let _pin = hint.map(|_| shared.pins.clone());
        let entry = &shared.record;
        let matches = |pin: Option<&str>| {
            registry.current().is_some_and(|current| {
                current.data.resolve(model, pin).ok().flatten() == Some(release)
            })
        };
        // The shared GET belongs to the exact release. Recheck each caller's
        // own selection separately before delivering its result.
        let eligible = || {
            let pinned = Arc::strong_count(&shared.pins) > 1;
            matches(pinned.then_some(release.urn.as_str()))
        };
        entry
            .initialize(async {
                let mut record = self.read::<Published>(slot).await?;
                if record.data.release != *release {
                    return None;
                }
                record.data.spec = record.data.spec.validate(&release.urn).ok()?;
                Some(record)
            })
            .await;

        // Never initiate a request based on stale release membership.
        let (record, stale) = if registry_stale {
            (entry.current().ok_or(Unavailable)?, true)
        } else {
            if matches!(mode, Lookup::Refresh | Lookup::RetryControls) {
                entry.require_check();
            }
            let load = self.refresh(slot, entry, async {
                if !eligible() {
                    return Err(Failure::Superseded);
                }
                let request = HttpRequest::get(INSTANCE).query("type", &release.urn);
                let response = fetch(transport, request, SPEC_LIMIT).await;
                // The registry can change while the request is in flight.
                // Discard superseded replies before touching either cache.
                if !eligible() {
                    return Err(Failure::Superseded);
                }
                let parsed = response
                    .as_ref()
                    .map_err(|e| *e)
                    .and_then(|body| parse_spec(body, &release.urn));
                self.observe_spec(release, &shared, &parsed).await;
                if !eligible() {
                    return Err(Failure::Superseded);
                }
                let spec = parsed?;
                let body = response?;
                Ok(Published {
                    source_bytes: body.len(),
                    release: release.clone(),
                    spec,
                })
            });
            entry
                .get(
                    mode,
                    || self.now(),
                    |cached, retry| {
                        !cached.retry
                            && !retry
                            && cached.fresh(self.now(), SPEC_TTL)
                            && (!verify || cached.verified)
                    },
                    load,
                )
                .await?
        };
        if record.data.release != *release || !matches(hint) || !entry.is_current(&record) {
            return Err(Unavailable);
        }
        Ok(Some(Selection::Downloaded(Downloaded {
            index_at: index.fetched_at,
            index,
            entry: shared,
            record,
            stale,
            registry_stale,
        })))
    }
}

fn parse_spec(body: &[u8], expected: &str) -> Result<Specification, Failure> {
    // A response can explicitly name another device type even when its
    // service list is missing or malformed. Never fall back in that case.
    #[derive(Deserialize)]
    struct Identity {
        #[serde(rename = "type")]
        urn: String,
    }
    let identity: Identity = serde_json::from_slice(body).map_err(|_| Failure::Transient)?;
    if identity.urn != expected {
        return Err(Failure::Invalid);
    }
    let spec: Specification = serde_json::from_slice(body).map_err(|_| Failure::Transient)?;
    spec.validate(expected).map_err(|_| Failure::Transient)
}

async fn fetch(
    transport: &impl HttpTransport,
    request: HttpRequest,
    limit: usize,
) -> Result<Vec<u8>, Failure> {
    // The registry is about 2 MB of repetitive JSON. A browser negotiates
    // compression itself. The limit applies to the decoded body.
    #[cfg(not(target_arch = "wasm32"))]
    let request = request.header("Accept-Encoding", "gzip");
    let request = HttpRequest {
        response_limit: Some(limit),
        ..request
    };
    // HTTP errors, interrupted/oversized reads and unexpected response
    // formats do not establish anything about the published identity.
    let response = transport
        .execute(request)
        .await
        .map_err(|error| match error {
            TransportError::Timeout | TransportError::Connection => Failure::Outage,
            TransportError::Request | TransportError::Response => Failure::Transient,
        })?;
    if (500..600).contains(&response.status) {
        return Err(Failure::Outage);
    }
    if response.status != 200 || response.body.len() > limit {
        return Err(Failure::Transient);
    }
    Ok(response.body)
}
