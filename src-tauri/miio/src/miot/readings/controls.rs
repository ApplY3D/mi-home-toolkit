//! Ephemeral authority lives with the signed inventory, never in the catalog.
//! Each ticket is bound to one displayed property or action and consumed before sending.
pub use super::policy::Domain;
use super::{
    decode, policy::domain, property_rows, success_message, Inventory, Item, ReadTarget,
    ReadingService, ReadingState, Row, RESPONSE_LIMIT,
};
use crate::miot::{Catalog, Index, Published, Record, Selection, SpecEntry, Store};
use crate::{HttpTransport, MiCloudProtocol, SessionExpired};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{Arc, Weak},
    time::Duration,
};
use uuid::Uuid;
use web_time::Instant;

// Local interaction window. A matching check rotates only that property's
// ticket and never extends the lifetime of the rest of the snapshot.
const CONTROL_TTL: Duration = Duration::from_secs(5 * 60);

#[derive(Serialize)]
pub struct Control {
    pub ticket: String,
    pub domain: Domain,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Change {
    pub target: ReadTarget,
    pub siid: u32,
    pub piid: u32,
    pub ticket: String,
    pub value: Value,
}

#[derive(Serialize)]
#[serde(tag = "kind")]
pub enum WriteResult {
    Busy,
    Stale,
    Invalid,
    Rejected,
    Unknown,
    Renewed,
    Acknowledged { pending: bool, check: Check },
}

#[derive(Serialize)]
#[serde(tag = "kind")]
pub enum Check {
    Matched {
        state: ReadingState,
        #[serde(skip_serializing_if = "Option::is_none")]
        ticket: Option<String>,
    },
    Different {
        state: ReadingState,
    },
    Unavailable,
    Renewed,
}

// Retain the acknowledgement through the existing typed expiry path.
#[derive(Debug)]
struct Accepted(bool);

impl std::fmt::Display for Accepted {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Session expired during property verification")
    }
}

impl WriteResult {
    pub fn renewed(error: &anyhow::Error) -> Self {
        match error.downcast_ref::<Accepted>() {
            Some(Accepted(pending)) => Self::Acknowledged {
                pending: *pending,
                check: Check::Renewed,
            },
            None => Self::Renewed,
        }
    }
}

pub(super) struct Operation<'a> {
    inventory: &'a Inventory,
    did: &'a str,
}

impl<'a> Operation<'a> {
    pub(super) fn begin(inventory: &'a Inventory, did: &'a str) -> Option<Self> {
        inventory
            .active
            .lock()
            .unwrap()
            .insert(did.to_owned())
            .then(|| Self { inventory, did })
    }

    pub(super) fn claim(
        &self,
        target: &ReadTarget,
        order: u64,
        catalog: &Catalog<impl Store>,
        matches: impl FnOnce(&Snapshot) -> bool,
    ) -> Option<(Snapshot, Selection)> {
        let snapshot = self.inventory.take_controls(target, order)?;
        if !snapshot.fresh(catalog) {
            return None;
        }
        // A delayed duplicate must not consume a newer view's tickets.
        if !matches(&snapshot) {
            self.inventory.publish(target, order, snapshot);
            return None;
        }
        let selection = snapshot.selection()?;
        Some((snapshot, selection))
    }
}

impl Drop for Operation<'_> {
    fn drop(&mut self) {
        self.inventory.active.lock().unwrap().remove(self.did);
    }
}

struct Grant {
    ticket: String,
    reported: Value,
}

pub(super) struct Snapshot {
    // Pointer identity binds *all* displayed metadata, even if a release
    // keeps its URN and timestamp. Don't pin entries against eviction.
    index: Weak<Record<Index>>,
    entry: Weak<SpecEntry>,
    record: Weak<Record<Published>>,
    created: Instant,
    wall: Duration,
    pub(super) actions: HashMap<(u32, u32), String>,
    grants: HashMap<(u32, u32), Grant>,
}

impl Snapshot {
    pub(super) fn issue(
        selection: &Selection,
        services: &mut Vec<ReadingService>,
        wall: Duration,
    ) -> Self {
        let created = Instant::now();
        let mut grants = HashMap::new();
        for service in services.iter_mut() {
            for row in &mut service.properties {
                let ReadingState::Value { value, .. } = &row.state else {
                    continue;
                };
                let Some((_, domain)) = domain(&selection.record.data.spec, service.siid, row.piid)
                    .filter(|(_, d)| d.contains(value))
                else {
                    continue;
                };
                let ticket = Uuid::new_v4().to_string();
                grants.insert(
                    (service.siid, row.piid),
                    Grant {
                        ticket: ticket.clone(),
                        reported: value.clone(),
                    },
                );
                row.control = Some(Control { ticket, domain });
            }
        }
        Self {
            index: Arc::downgrade(&selection.index),
            entry: Arc::downgrade(&selection.entry),
            record: Arc::downgrade(&selection.record),
            created,
            wall,
            actions: super::actions::issue(&selection.record.data.spec, services),
            grants,
        }
    }

    // Monotonic time can pause during sleep. Either clock going backwards
    // or reaching the original deadline invalidates the entire snapshot.
    pub(super) fn fresh(&self, catalog: &Catalog<impl Store>) -> bool {
        catalog
            .wall_time()
            .and_then(|now| now.checked_sub(self.wall))
            .is_some_and(|age| age < CONTROL_TTL)
            && Instant::now()
                .checked_duration_since(self.created)
                .is_some_and(|age| age < CONTROL_TTL)
    }

    fn selection(&self) -> Option<Selection> {
        Some(Selection {
            index: self.index.upgrade()?,
            entry: self.entry.upgrade()?,
            record: self.record.upgrade()?,
            stale: false,
        })
    }
}

impl Inventory {
    pub(super) fn take_controls(&self, target: &ReadTarget, order: u64) -> Option<Snapshot> {
        let mut list = self.list.lock().unwrap();
        let (_, member) = list
            .members
            .get_mut(&target.did)
            .filter(|(n, _)| *n == order)?;
        member.controls.take()
    }

    pub(super) fn publish(&self, target: &ReadTarget, order: u64, snapshot: Snapshot) {
        let mut list = self.list.lock().unwrap();
        if let Some((_, member)) = list
            .members
            .get_mut(&target.did)
            .filter(|(n, _)| *n == order)
        {
            member.controls = Some(snapshot);
        }
    }
}

impl<T: HttpTransport> MiCloudProtocol<T> {
    pub async fn set_property(
        &self,
        catalog: &Catalog<impl Store>,
        country: &str,
        change: &Change,
        current: impl Fn() -> bool,
    ) -> anyhow::Result<WriteResult> {
        use WriteResult::*;
        let Change {
            target,
            siid,
            piid,
            ticket,
            value,
        } = change;
        let Some((order, true)) = self.inventory.member(country, target) else {
            return Ok(Stale);
        };
        let Some(operation) = Operation::begin(&self.inventory, &target.did) else {
            return Ok(Busy);
        };
        let key = (*siid, *piid);
        let Some((mut snapshot, selection)) = operation.claim(target, order, catalog, |snapshot| {
            snapshot
                .grants
                .get(&key)
                .is_some_and(|g| &g.ticket == ticket)
        }) else {
            return Ok(Stale);
        };
        let valid = || {
            current()
                && self.inventory.member(country, target) == Some((order, true))
                && selection.eligible(catalog, target)
        };
        let spec = &selection.record.data.spec;
        let Some((property, domain)) = domain(spec, *siid, *piid) else {
            return Ok(Stale);
        };
        if !domain.contains(value) || *value == snapshot.grants[&key].reported {
            return Ok(Invalid);
        }
        let item = json!({"did":target.did, "siid":siid, "piid":piid,"value":value});
        let mut request = self.signed_post(
            "/miotspec/prop/set",
            json!({"params":[item]}),
            Some(country),
        )?;
        request.response_limit = Some(RESPONSE_LIMIT);
        if !valid() || !snapshot.fresh(catalog) {
            return Ok(Stale);
        }
        let reply = self.send(request, "Property write").await;
        if !valid() {
            return Ok(Unknown);
        }
        let row = match reply.and_then(property_rows) {
            Err(e) if e.is::<SessionExpired>() => return Err(e),
            Ok(rows) => change.exact(rows),
            Err(_) => None,
        };
        let Some(row) = row else { return Ok(Unknown) };
        let pending = match row.code.as_i64() {
            Some(code @ (0 | 1)) if success_message(&row.message) => code == 1,
            Some(-4002 | -4003 | -4005 | -4007) => return Ok(Rejected),
            Some(code @ -709_999_999..=-700_000_000)
                if matches!(-code % 1000, 1 | 2 | 3 | 8 | 11 | 23 | 43 | 100 | 905) =>
            {
                return Ok(Rejected);
            }
            _ => return Ok(Unknown),
        };
        // One cloud check, never a poll or a second write. Even a matching
        // value can be cached and says nothing about physical actuation.
        let item = json!({"did":target.did,"siid":siid,"piid":piid});
        if !valid() {
            return Ok(Unknown);
        }
        let rows = self.read_batch(country, vec![item]).await;
        if !valid() {
            return Ok(Unknown);
        }
        let check = match rows {
            Err(e) if e.is::<SessionExpired>() => return Err(e.context(Accepted(pending))),
            Ok(rows) => {
                let state = change
                    .exact(rows)
                    .map_or(ReadingState::Unavailable, |row| decode(property, row));
                match &state {
                    ReadingState::Value { value: actual, .. } if actual == value => {
                        let ticket = (!pending && snapshot.fresh(catalog)).then(|| {
                            let ticket = Uuid::new_v4().to_string();
                            snapshot.grants.insert(
                                (*siid, *piid),
                                Grant {
                                    ticket: ticket.clone(),
                                    reported: actual.clone(),
                                },
                            );
                            self.inventory.publish(target, order, snapshot);
                            ticket
                        });
                        Check::Matched { state, ticket }
                    }
                    ReadingState::Value { .. } => Check::Different { state },
                    _ => Check::Unavailable,
                }
            }
            _ => Check::Unavailable,
        };
        Ok(Acknowledged { pending, check })
    }
}

impl Change {
    fn exact(&self, mut rows: Vec<Item>) -> Option<Row> {
        if rows.len() != 1 {
            return None;
        }
        let Item::Property(row) = rows.pop()? else {
            return None;
        };
        (row.did == self.target.did
            && row.siid == self.siid
            && row.piid == self.piid
            && row.error.is_null())
        .then_some(row)
    }
}
