//! Only the catalog assigns slots. Neither paths nor keys contain user input.
use super::{Release, INDEX_LIMIT, SPEC_LIMIT};
use crate::transport::{MaybeSend, MaybeSync};
use sha2::{Digest, Sha256};
use std::future::Future;

#[derive(Clone, Copy)]
pub struct Slot(u8);

impl Slot {
    pub(super) const INDEX: Self = Self(0);

    // Direct mapping bounds persistent storage without a second index or
    // multi-record updates. A collision is a miss, never an identity match.
    pub(super) fn spec(release: &Release) -> Self {
        let digest = Sha256::digest(format!("{}:{}", release.model, release.urn).as_bytes());
        Self(1 + digest[0] % 64)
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
    fn read(&self, slot: Slot) -> impl Future<Output = Option<String>> + MaybeSend;
    fn replace(
        &self,
        slot: Slot,
        previous: Option<String>,
        value: String,
    ) -> impl Future<Output = ()> + MaybeSend;
}

impl Store for () {
    async fn read(&self, _: Slot) -> Option<String> {
        None
    }
    async fn replace(&self, _: Slot, _: Option<String>, _: String) {}
}
