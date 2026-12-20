//! Only the catalog assigns slots. Neither paths nor keys contain user input.
use super::{Release, INDEX_LIMIT, SPEC_LIMIT};
use crate::transport::{MaybeSend, MaybeSync};
use sha2::{Digest, Sha256};
use std::future::Future;

#[derive(Clone, Copy)]
pub struct Slot(u8);

const SPECS: u8 = 64;

impl Slot {
    pub(super) const INDEX: Self = Self(0);
    pub(super) const RETIRED: Self = Self(255);

    // Direct mapping bounds persistent storage without a second index or
    // multi-record updates. A collision is a miss, never an identity match.
    pub(super) fn spec(release: &Release) -> Self {
        let digest = Sha256::digest(format!("{}:{}", release.model, release.urn).as_bytes());
        Self(1 + digest[0] % SPECS)
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub(super) fn all() -> impl Iterator<Item = Self> {
        std::iter::once(Self::RETIRED).chain((0..=SPECS).map(Self))
    }

    pub fn number(self) -> u8 {
        self.0
    }

    pub fn limit(self) -> usize {
        if self.0 == 0 {
            INDEX_LIMIT
        } else {
            SPEC_LIMIT
        }
    }
}

/// Best-effort public cache. Bound reads before handing data to Rust and
/// atomically replace only the value seen before a network request.
pub trait Store: MaybeSend + MaybeSync {
    #[cfg(target_arch = "wasm32")]
    fn shard(&self, _number: usize) -> impl Future<Output = Option<Vec<u8>>> + MaybeSend {
        std::future::ready(None)
    }
    fn read(&self, slot: Slot) -> impl Future<Output = Option<String>> + MaybeSend;
    fn replace(
        &self,
        slot: Slot,
        previous: Option<String>,
        value: String,
    ) -> impl Future<Output = ()> + MaybeSend;
    /// Bytes in use, or None if they cannot be measured.
    fn size(&self) -> impl Future<Output = Option<u64>> + MaybeSend;
    /// Whether every record is gone.
    fn clear(&self) -> impl Future<Output = bool> + MaybeSend;
}

impl Store for () {
    async fn read(&self, _: Slot) -> Option<String> {
        None
    }
    async fn replace(&self, _: Slot, _: Option<String>, _: String) {}
    async fn size(&self) -> Option<u64> {
        Some(0)
    }
    async fn clear(&self) -> bool {
        true
    }
}
