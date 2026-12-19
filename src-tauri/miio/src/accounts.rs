//! Account picker metadata is separate from protected session material.
//! A store can use local, non-Send futures (for example in a webview).
use crate::{session::HIDDEN, SavedSession};
use serde::{Deserialize, Serialize};
use std::{collections::HashSet, future::Future};
use uuid::Uuid;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(from = "StoredAccount")]
pub struct Account {
    pub id: Uuid,
    /// The first and last two digits of the Xiaomi ID, for display only.
    pub mask: String,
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
    mask: Option<String>,
    // Older versions kept the last four digits, or none for a short ID.
    suffix: Option<String>,
    country: String,
    status: Status,
    profile: Option<Uuid>,
}

fn digits(text: &str, count: usize) -> bool {
    text.len() == count && text.bytes().all(|b| b.is_ascii_digit())
}

fn valid_mask(mask: &str) -> bool {
    mask.split_once(HIDDEN).is_some_and(|(first, last)| {
        (first.is_empty() && last.is_empty())
            || (digits(last, 2) && (first.is_empty() || digits(first, 2)))
    })
}

impl From<StoredAccount> for Account {
    fn from(a: StoredAccount) -> Self {
        let mask = match (a.mask, a.suffix) {
            (Some(mask), None) => mask,
            (None, Some(suffix)) if suffix.is_empty() => HIDDEN.into(),
            (None, Some(suffix)) if digits(&suffix, 4) => format!("{HIDDEN}{}", &suffix[2..]),
            // Anything else fails validation below.
            _ => String::new(),
        };
        Self {
            id: a.id,
            mask,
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
                    && valid_mask(&a.mask)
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
