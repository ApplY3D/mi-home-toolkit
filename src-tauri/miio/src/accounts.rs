//! Account picker metadata is separate from protected session material.
//! A store can use local, non-Send futures (for example in a webview).
use crate::SavedSession;
use serde::{Deserialize, Serialize};
use std::{collections::HashSet, future::Future};
use uuid::Uuid;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(from = "StoredAccount")]
pub struct Account {
    pub id: Uuid,
    pub suffix: String,
    pub country: String,
    pub status: Status,
    /// A random preferences namespace that follows one verified identity
    /// across key rotations. It never selects or unlocks a protected record.
    pub profile: Uuid,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct StoredAccount {
    id: Uuid,
    suffix: String,
    country: String,
    status: Status,
    profile: Option<Uuid>,
}

impl From<StoredAccount> for Account {
    fn from(a: StoredAccount) -> Self {
        Self {
            id: a.id,
            suffix: a.suffix,
            country: a.country,
            status: a.status,
            profile: a.profile.unwrap_or(a.id),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Status {
    Ready,
    Expired,
    Removing,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Index {
    pub accounts: Vec<Account>,
    pub selected: Option<Uuid>,
}

impl Index {
    pub fn find(&self, id: Uuid) -> Option<&Account> {
        self.accounts.iter().find(|a| a.id == id)
    }

    pub fn is_valid(&self) -> bool {
        let mut ids = HashSet::new();
        self.selected
            .is_none_or(|id| self.find(id).is_some_and(|a| a.status == Status::Ready))
            && self.accounts.iter().all(|a| {
                a.id.get_version_num() == 4
                    && a.profile.get_version_num() == 4
                    && ids.insert(a.id)
                    && (a.suffix.is_empty()
                        || (a.suffix.len() == 4 && a.suffix.bytes().all(|b| b.is_ascii_digit())))
                    && crate::COUNTRIES
                        .iter()
                        .any(|&(country, _)| country == a.country)
            })
    }
}

/// The implementation must protect each session and bind it to its opaque key.
/// Never substitute plaintext persistence when protected storage is unavailable.
pub trait AccountStore {
    type Error;

    fn read_index(&self) -> impl Future<Output = Result<Index, Self::Error>>;
    fn write_index(&self, index: Index) -> impl Future<Output = Result<(), Self::Error>>;
    fn load(&self, account: Account) -> impl Future<Output = Result<SavedSession, Self::Error>>;
    fn save(
        &self,
        id: Uuid,
        session: SavedSession,
    ) -> impl Future<Output = Result<(), Self::Error>>;
    fn delete(&self, id: Uuid) -> impl Future<Output = Result<(), Self::Error>>;
}
