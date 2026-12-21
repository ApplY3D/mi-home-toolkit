//! An immutable source for exact inventory pins. Local files can veto a
//! packaged release, but can never supply its identity or definition.
use super::{
    parse_spec, Catalog, Failure, Index, Published, ReadTarget, Release, Slot, SpecEntry,
    Specification, Store, INDEX_LIMIT, SPEC_LIMIT,
};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeSet,
    io::Read,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, OnceLock,
    },
};
use tokio::sync::Mutex;
const ROOT: &str = include_str!("../../../../specs/miot/manifest.sha256");

// Keep these in sync with scripts/miot-specs.mjs. One lookup can
// expand a full shard before the individual document limit applies.
// See [limits](../../../../docs/limits.md#catalog).
const WIDTH: usize = 512;
const SHARD_LIMIT: usize = 10 << 20;
const MANIFEST: &[u8] = include_bytes!("../../../../specs/miot/manifest.json");
const ROUTES: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/lookup"));
const INDEX: &[u8] = include_bytes!("../../../../specs/miot/index.br");

#[derive(Deserialize)]
struct Blob {
    bytes: usize,
    unpacked: usize,
    sha256: String,
}

impl Blob {
    fn matches(&self, bytes: &[u8]) -> bool {
        bytes.len() == self.bytes && format!("{:x}", Sha256::digest(bytes)) == self.sha256
    }

    fn decode(&self, bytes: &[u8], limit: usize) -> Option<Vec<u8>> {
        if self.unpacked > limit || self.bytes > SPEC_LIMIT || !self.matches(bytes) {
            return None;
        }
        let mut out = Vec::with_capacity(self.unpacked + 1);
        brotli_decompressor::Decompressor::new(bytes, 4096)
            .take(self.unpacked as u64 + 1)
            .read_to_end(&mut out)
            .ok()?;
        (out.len() == self.unpacked).then_some(out)
    }
}

#[derive(Deserialize)]
struct Manifest {
    format: u8,
    width: usize,
    rows: usize,
    documents: usize,
    index: Blob,
    lookup: String,
    shards: Vec<Blob>,
}

#[derive(Default)]
pub(super) struct Bundle {
    disabled: AtomicBool,
    overrides: Mutex<BTreeSet<usize>>,
}

impl Bundle {
    pub async fn clear(&self, store: &impl Store) -> bool {
        let mut known = self.overrides.lock().await;
        if !store.clear().await {
            return false;
        }
        known.clear();
        self.disabled.store(false, Ordering::Release);
        true
    }

    pub fn disable(&self) {
        self.disabled.store(true, Ordering::Release);
    }
}

// The JSON migration changed only the representation. Share the old veto
// key for this exact pair of manifests, including when downgrading the app.
fn retirement_key(root: &str) -> &str {
    match root {
        "961e648a0da3ae62adb0ee3dcc7f88b1f9a489f9a8a621e107eebc61e0d262cb" => {
            "5c4aaee05d56c291cac97a58012461a63050e1f6cc3af5237a564f0234b8ba6d"
        }
        _ => root,
    }
}

struct Route {
    release: &'static Release,
    pos: usize,
    blob: &'static Blob,
}

fn route(model: &str, pin: &str) -> Option<Route> {
    static PACKAGE: OnceLock<Option<(Index, Manifest)>> = OnceLock::new();
    let (index, m) = PACKAGE.get_or_init(open).as_ref()?;
    let release = index.resolve(model, Some(pin)).ok()??;
    if index.resolve(model, None).ok()?? != release {
        return None;
    }
    let offset = index.ordinal(release)? * 2;
    let pos = u16::from_be_bytes(ROUTES.get(offset..offset + 2)?.try_into().ok()?) as usize;
    if pos >= m.documents {
        return None;
    }
    Some(Route {
        release,
        pos,
        blob: m.shards.get(pos / WIDTH)?,
    })
}

fn open() -> Option<(Index, Manifest)> {
    if format!("{:x}", Sha256::digest(MANIFEST)) != ROOT.trim() {
        return None;
    }
    let m: Manifest = serde_json::from_slice(MANIFEST).ok()?;
    if m.format != 2
        || m.width != WIDTH
        || m.rows > 50_000
        || m.documents > m.rows
        || m.rows * 2 != ROUTES.len()
        || format!("{:x}", Sha256::digest(ROUTES)) != m.lookup
        || m.shards.len() != m.documents.div_ceil(WIDTH)
    {
        return None;
    }
    let raw = m.index.decode(INDEX, INDEX_LIMIT)?;
    let index = serde_json::from_slice::<Index>(&raw)
        .ok()?
        .validate()
        .ok()?;
    (index.rows() == m.rows).then_some((index, m))
}

fn expand(data: &[u8], row: usize, urn: &str) -> Option<(Specification, usize)> {
    let token = urn.split(':').nth(5)?.as_bytes();
    let body = data
        .split(|b| *b == b'\n')
        .nth(row)?
        .strip_prefix(token)?
        .strip_prefix(&[0])?;
    if token.is_empty() || body.len() > SPEC_LIMIT {
        return None;
    }
    let extra = body
        .iter()
        .filter(|b| **b == 0)
        .count()
        .checked_mul(token.len() - 1)?;
    let len = body.len().checked_add(extra)?;
    if len > SPEC_LIMIT {
        return None;
    }
    let mut raw = Vec::with_capacity(len);
    for (i, part) in body.split(|b| *b == 0).enumerate() {
        if i != 0 {
            raw.extend_from_slice(token);
        }
        raw.extend_from_slice(part);
    }
    Some((parse_spec(&raw, urn).ok()?, len))
}

impl Route {
    async fn load(&self, store: &impl Store) -> Option<Published> {
        let number = self.pos / WIDTH;
        #[cfg(not(target_arch = "wasm32"))]
        let packed = {
            let _ = store;
            const SHARDS: &[&[u8]] = include!(concat!(env!("OUT_DIR"), "/shards.rs"));
            *SHARDS.get(number)?
        };
        #[cfg(target_arch = "wasm32")]
        let packed = store.shard(number).await?;
        let data = self.blob.decode(packed.as_ref(), SHARD_LIMIT)?;
        let (spec, source_bytes) = expand(&data, self.pos % WIDTH, &self.release.urn)?;
        Some(Published {
            spec,
            source_bytes,
            release: self.release.clone(),
        })
    }
}

impl<S: Store> Catalog<S> {
    // A direct-mapped spec slot can be reused by another model. Keep separate
    // negative evidence for changed or invalid same-URN responses across restart.
    async fn blocked(&self, pos: usize, retire: bool) -> bool {
        let mut known = self.bundle.overrides.lock().await;
        if known.contains(&pos) {
            return true;
        }
        let key = retirement_key(ROOT.trim());
        let previous = self.store.read(Slot::RETIRED).await;
        if let Some(text) = &previous {
            if text.len() > Slot::RETIRED.limit() {
                return true;
            }
            let Ok((root, rows)) = serde_json::from_str::<(String, BTreeSet<usize>)>(text) else {
                return true;
            };
            if retirement_key(&root) == key {
                known.extend(rows);
            }
        }
        if retire && known.insert(pos) {
            let text = serde_json::to_string(&(key, &*known)).unwrap();
            self.store.replace(Slot::RETIRED, previous, text).await;
        }
        known.contains(&pos)
    }

    pub(super) async fn observe_spec(
        &self,
        release: &Release,
        entry: &SpecEntry,
        result: &Result<Specification, Failure>,
    ) {
        if matches!(result, Err(Failure::Outage | Failure::Superseded)) {
            return;
        }
        let Some(route) = route(&release.model, &release.urn) else {
            return;
        };
        if route.release != release {
            return;
        }
        // An absent asset is not evidence of a changed definition. Compare
        // even for an unpinned lookup that skipped the packaged fast path.
        if let Ok(spec) = result {
            let loaded;
            let original = match entry.packaged.get() {
                Some(data) => data,
                None => {
                    loaded = route.load(&self.store).await;
                    let Some(data) = loaded.as_ref() else { return };
                    data
                }
            };
            if &original.spec == spec {
                return;
            }
        }
        self.blocked(route.pos, true).await;
    }

    fn package_allowed(&self, entry: &SpecEntry, release: &Release) -> bool {
        !self.bundle.disabled.load(Ordering::Acquire)
            && !entry.retired.load(Ordering::Acquire)
            && !entry.record.initialized()
            && self.index.permits_package(release)
    }

    pub(super) fn package_current(&self, entry: &Arc<SpecEntry>, target: &ReadTarget) -> bool {
        entry.packaged.get().is_some_and(|data| {
            target.model == data.release.model
                && target.spec_type.as_ref() == Some(&data.release.urn)
                && self.specs.contains(entry)
                && self.package_allowed(entry, &data.release)
        })
    }

    pub(super) async fn packaged(&self, model: &str, pin: &str) -> Option<Arc<SpecEntry>> {
        let route = route(model, pin)?;
        let release = route.release;
        if !self.index.permits_package(release) {
            return None;
        }
        let entry = self.specs.package_entry(release, self.now()).ok()?;
        if !self.package_allowed(&entry, release) {
            return None;
        }
        entry
            .packaged
            .get_or_try_init(|| async {
                if self.blocked(route.pos, false).await {
                    return Err(());
                }
                let data = route.load(&self.store).await.ok_or(())?;
                if let Some(text) = self
                    .store
                    .read(Slot::spec(release))
                    .await
                    .filter(|s| !s.is_empty())
                {
                    if text.len() > SPEC_LIMIT {
                        return Err(());
                    }
                    let old: super::Record<Published> =
                        serde_json::from_str(&text).map_err(|_| ())?;
                    if old.data.release.model == model
                        && (old.format != super::FORMAT
                            || old.data.release != *release
                            || old.data.spec != data.spec)
                    {
                        return Err(());
                    }
                }
                Ok(data)
            })
            .await
            .ok()?;
        self.package_allowed(&entry, release).then_some(entry)
    }
}

#[cfg(test)]
mod tests {
    use super::retirement_key;

    #[test]
    fn only_the_format_migration_shares_prior_withdrawals() {
        let binary = "5c4aaee05d56c291cac97a58012461a63050e1f6cc3af5237a564f0234b8ba6d";
        let json = "961e648a0da3ae62adb0ee3dcc7f88b1f9a489f9a8a621e107eebc61e0d262cb";
        assert_eq!(retirement_key(json), binary);
        assert_eq!(retirement_key(binary), binary);
        assert_eq!(retirement_key("other"), "other");
    }
}
