//! Ephemeral authority lives with the signed inventory, never in the catalog.
//! Each ticket is bound to one displayed property or action and consumed before sending.
pub use super::policy::Domain;
use super::{
    decode, policy::domain, property_rows, success_message, Inventory, Item, LightField,
    ReadTarget, ReadingService, ReadingState, Row, RESPONSE_LIMIT,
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
    /// Only a local connection can prove that nothing was sent.
    Unsent,
    Acknowledged {
        pending: bool,
        check: Check,
    },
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
pub(super) struct Accepted(pub(super) bool);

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

pub(crate) struct Operation<'a> {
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
        // A delayed duplicate must not consume a newer view's tickets.
        let snapshot = self
            .inventory
            .update(target, order, |m| m.controls.take_if(|s| matches(s)))??;
        if !snapshot.fresh(catalog) {
            return None;
        }
        let selection = snapshot.selection()?;
        Some((*snapshot, selection))
    }
}

impl Drop for Operation<'_> {
    fn drop(&mut self) {
        self.inventory.active.lock().unwrap().remove(self.did);
    }
}

pub(super) struct Grant {
    pub(super) ticket: String,
    pub(super) reported: Value,
}

impl Grant {
    pub(super) fn issue(value: &Value, domain: Domain) -> (Self, Control) {
        Self::named(value, domain, "")
    }

    fn named(value: &Value, domain: Domain, prefix: &str) -> (Self, Control) {
        let ticket = format!("{prefix}{}", Uuid::new_v4());
        (
            Self {
                ticket: ticket.clone(),
                reported: value.clone(),
            },
            Control { ticket, domain },
        )
    }
}

enum Binding {
    Lan,
    Unmapped(Weak<Record<Index>>),
    // Pointer identity binds *all* displayed metadata, even if a release
    // keeps its URN and timestamp. Don't pin entries against eviction.
    Published {
        index: Weak<Record<Index>>,
        entry: Weak<SpecEntry>,
        record: Weak<Record<Published>>,
    },
}

pub(super) struct Snapshot {
    binding: Binding,
    pub(super) lights: HashMap<LightField, Grant>,
    created: Instant,
    wall: Duration,
    pub(super) actions: HashMap<(u32, u32), String>,
    pub(super) grants: HashMap<(u32, u32), Grant>,
}

impl Snapshot {
    fn new(wall: Duration, binding: Binding) -> Self {
        Self {
            created: Instant::now(),
            wall,
            binding,
            lights: HashMap::new(),
            actions: HashMap::new(),
            grants: HashMap::new(),
        }
    }

    pub(super) fn lan(wall: Duration) -> Self {
        Self::new(wall, Binding::Lan)
    }

    pub(super) fn unmapped(catalog: &Catalog<impl Store>, wall: Duration) -> Option<Self> {
        let index = catalog.index.ready()?;
        Some(Self::new(wall, Binding::Unmapped(Arc::downgrade(&index))))
    }

    pub(super) fn issue(
        selection: &Selection,
        services: &mut Vec<ReadingService>,
        wall: Duration,
    ) -> Self {
        let mut view = Self::properties(selection, services, wall, false);
        view.actions = super::actions::issue(&selection.record.data.spec, services);
        view
    }

    pub(super) fn properties(
        selection: &Selection,
        services: &mut [ReadingService],
        wall: Duration,
        local: bool,
    ) -> Self {
        let mut view = Self::new(
            wall,
            Binding::Published {
                index: Arc::downgrade(&selection.index),
                entry: Arc::downgrade(&selection.entry),
                record: Arc::downgrade(&selection.record),
            },
        );
        for service in services.iter_mut() {
            // A local adjustment must not turn on a stopped fan or light.
            let allow_adjustments = !local
                || service.properties.iter().any(|row| {
                    row.hint == Some("Power")
                        && super::policy::power_switch(
                            &selection.record.data.spec,
                            service.siid,
                            row.piid,
                        )
                        && matches!(
                            &row.state,
                            ReadingState::Value {
                                value: Value::Bool(true),
                                ..
                            }
                        )
                });
            for row in &mut service.properties {
                if !allow_adjustments && row.hint != Some("Power") {
                    continue;
                }
                let ReadingState::Value { value, .. } = &row.state else {
                    continue;
                };
                let Some((_, domain)) = domain(&selection.record.data.spec, service.siid, row.piid)
                    .filter(|(_, d)| d.contains(value))
                else {
                    continue;
                };
                let (grant, control) =
                    Grant::named(value, domain, if local { "local-" } else { "" });
                view.grants.insert((service.siid, row.piid), grant);
                row.control = Some(control);
            }
        }
        view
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

    pub(super) fn eligible(&self, catalog: &Catalog<impl Store>, target: &ReadTarget) -> bool {
        match &self.binding {
            Binding::Lan => true,
            Binding::Published { .. } => self
                .selection()
                .is_some_and(|s| s.eligible(catalog, target)),
            Binding::Unmapped(previous) => catalog.index.ready().is_some_and(|index| {
                previous.ptr_eq(&Arc::downgrade(&index))
                    && index.verified
                    && !index.retry
                    && index.fresh(catalog.now(), super::INDEX_TTL)
                    && matches!(index.data.resolve(&target.model, None), Ok(None))
            }),
        }
    }

    pub(super) fn selection(&self) -> Option<Selection> {
        let Binding::Published {
            index,
            entry,
            record,
        } = &self.binding
        else {
            return None;
        };
        Some(Selection {
            index: index.upgrade()?,
            entry: entry.upgrade()?,
            record: record.upgrade()?,
            stale: false,
            registry_stale: false,
        })
    }
}

impl Inventory {
    pub(crate) fn manual_command<'a>(
        &'a self,
        did: &'a str,
        listed: Option<(&str, &crate::RawTarget)>,
    ) -> anyhow::Result<Operation<'a>> {
        // The DID becomes a URL segment. Reject alternate spellings that
        // could bypass the inventory check after URL parsing or decoding.
        if did.starts_with("group.")
            || !super::valid_did(did)
            || matches!(did, "." | "..")
            || did.contains(['/', '\\', '%', '?', '#'])
        {
            anyhow::bail!("Device unavailable");
        }
        let operation =
            Operation::begin(self, did).ok_or_else(|| anyhow::anyhow!("Device busy"))?;
        // A manual method may affect either view even if its reply is lost.
        let mut list = self.list.lock().unwrap();
        if let Some((country, raw)) = listed {
            let valid = list
                .members
                .get(did)
                .and_then(|(_, m)| m.as_ref())
                .is_some_and(|m| {
                    list.country == country
                        && m.online
                        && !m.group
                        && m.model == raw.target.model
                        && m.spec_type == raw.target.spec_type
                        && m.row_ref == raw.row_ref
                });
            if !valid {
                anyhow::bail!("Device unavailable");
            }
        }
        if let Some((_, member)) = list.members.get_mut(did) {
            let member = member
                .as_mut()
                .filter(|m| !m.group)
                .ok_or_else(|| anyhow::anyhow!("Device unavailable"))?;
            member.controls = None;
            member.lan = None;
        }
        Ok(operation)
    }

    pub(super) fn update<R>(
        &self,
        target: &ReadTarget,
        order: u64,
        update: impl FnOnce(&mut super::Member) -> R,
    ) -> Option<R> {
        let mut list = self.list.lock().unwrap();
        let (_, member) = list
            .members
            .get_mut(&target.did)
            .filter(|(n, _)| *n == order)?;
        Some(update(member.as_mut()?))
    }

    pub(super) fn publish(&self, target: &ReadTarget, order: u64, snapshot: Snapshot) -> bool {
        self.update(target, order, |m| m.controls = Some(Box::new(snapshot)))
            .is_some()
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
        let pending = match reply.and_then(property_rows) {
            Err(e) if e.is::<SessionExpired>() => return Err(e),
            Ok(rows) => match change.acknowledged(rows) {
                Ok(pending) => pending,
                Err(result) => return Ok(result),
            },
            Err(_) => return Ok(Unknown),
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
                        let ticket = if !pending && snapshot.fresh(catalog) {
                            // MIoT can change the mode or power required by legacy
                            // controls. Keep the other MIoT grants and their deadline.
                            snapshot.lights.clear();
                            let (grant, control) = Grant::issue(actual, domain);
                            snapshot.grants.insert(key, grant);
                            self.inventory
                                .publish(target, order, snapshot)
                                .then_some(control.ticket)
                        } else {
                            None
                        };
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
    pub(super) fn acknowledged(&self, rows: Vec<Item>) -> Result<bool, WriteResult> {
        use WriteResult::*;
        let row = self.exact(rows).ok_or(Unknown)?;
        match row.code.as_i64() {
            Some(code @ (0 | 1)) if success_message(&row.message) => Ok(code == 1),
            Some(-4002 | -4003 | -4005 | -4007) => Err(Rejected),
            Some(code @ -709_999_999..=-700_000_000)
                if matches!(-code % 1000, 1 | 2 | 3 | 8 | 11 | 23 | 43 | 100 | 905) =>
            {
                Err(Rejected)
            }
            _ => Err(Unknown),
        }
    }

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
