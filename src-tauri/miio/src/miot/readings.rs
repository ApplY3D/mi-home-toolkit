//! One device snapshot. Keep inventory authority on the signed
//! client, separate from both the public catalog and the caller's view.
mod actions;
mod controls;
#[cfg(not(target_arch = "wasm32"))]
pub mod local;
mod policy;
mod yeelight;
use super::{
    spec, Catalog, Index, Property, Published, Record, Selection, Store, Unavailable, INDEX_TTL,
    SPEC_TTL,
};
use crate::{Device, HttpTransport, MiCloudProtocol, SessionExpired};
pub use actions::{ActionControl, ActionInput, ActionKind, ActionResult, Argument, Invocation};
pub use controls::{Change, Check, Control, Domain, WriteResult};
use controls::{Operation, Snapshot};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeSet, HashMap, HashSet},
    sync::{Arc, Mutex},
};
use tokio::sync::Semaphore;
pub use yeelight::{LanControl, LightChange, LightField, LightReading};

// Local budgets, not claims about a server limit. Send at most five
// sequential batches per card, never queue an unbounded set of refreshes.
// Compare sequential reads in Homebridge. Completeness is local policy.
// https://github.com/merdok/homebridge-miot/blob/e2be59240bb510b2a5341190a31f6781c2744a5e/lib/protocol/MiotDevice.js#L574-L588
const BATCH: usize = 14;
const MAX_PROPERTIES: usize = 5 * BATCH;
const RESPONSE_LIMIT: usize = 256 * 1024;

#[derive(Clone, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReadTarget {
    pub did: String,
    pub model: String,
    pub spec_type: Option<String>,
}

struct Member {
    row_ref: uuid::Uuid,
    #[cfg(not(target_arch = "wasm32"))]
    local: crate::LocalMember,
    model: String,
    spec_type: Option<String>,
    online: bool,
    group: bool,
    lan_candidate: bool,
    controls: Option<Box<Snapshot>>,
    lan: Option<Box<Snapshot>>,
}

// Track the order requests started, independently of the order replies arrive.
// A targeted absence only needs remembering while an older request could
// still reintroduce that DID. This includes DIDs we have never seen before.
const MAX_ABSENCES: usize = 4096;

#[derive(Default)]
struct List {
    // Publish only what the signed inventory accepted. IPC can deliver
    // overlapping list and card updates in either order.
    snapshot: crate::InventorySnapshot,
    issued: u64,
    latest: u64,
    country: String,
    pending: BTreeSet<u64>,
    absent: HashMap<String, u64>,
    // A conflicting row involving a group blocks raw RPCs for that DID
    // without trusting either row as an identity for property reads.
    members: HashMap<String, (u64, Option<Member>)>,
}

pub(crate) struct Inventory {
    list: Mutex<List>,
    permits: Semaphore,
    active: Mutex<HashSet<String>>,
}

impl Default for Inventory {
    fn default() -> Self {
        Self {
            list: Mutex::default(),
            // Bound whole cloud reads even when callers bypass the card queue.
            // See [limits](../../../../docs/limits.md#cloud-reads-and-concurrency).
            permits: Semaphore::new(4),
            active: Mutex::default(),
        }
    }
}

pub(crate) struct PendingInventory<'a> {
    list: &'a Mutex<List>,
    order: u64,
}

impl Drop for PendingInventory<'_> {
    fn drop(&mut self) {
        // Also retire failed or cancelled requests.
        let mut list = self.list.lock().unwrap();
        list.pending.remove(&self.order);
        let oldest = list.pending.first().copied().unwrap_or(u64::MAX);
        list.absent.retain(|_, stamp| *stamp > oldest);
    }
}

fn valid_did(did: &str) -> bool {
    !did.is_empty() && did.len() <= 128 && did.bytes().all(|b| b.is_ascii_graphic())
}

impl PendingInventory<'_> {
    pub(crate) fn apply(self, country: &str, ids: Option<&[&str]>, devices: &mut [Device]) {
        let order = self.order;
        let mut list = self.list.lock().unwrap();
        if !list.pending.contains(&order) {
            return;
        }
        if list.country != country {
            if order < list.latest {
                return;
            }
            // A region change supersedes requests from before the last
            // accepted region, even if its inventory was empty.
            let latest = list.latest;
            list.pending.retain(|n| *n > latest);
            list.members.clear();
            list.snapshot.devices.clear();
            list.absent.clear();
            country.clone_into(&mut list.country);
        }
        list.latest = list.latest.max(order);
        let mut updates = HashMap::new();
        for d in devices.iter_mut() {
            if valid_did(&d.did) && ids.is_none_or(|ids| ids.contains(&d.did.as_str())) {
                // Reject duplicate identities but retain any group restriction.
                let group = d.is_group();
                updates
                    .entry(d.did.clone())
                    .and_modify(|(row, blocked)| {
                        *row = None;
                        *blocked |= group;
                    })
                    .or_insert((Some(d), group));
            }
        }
        if let Some(ids) = ids {
            for &did in ids {
                if valid_did(did) {
                    updates.entry(did.to_owned()).or_default();
                }
            }
        } else {
            list.pending.retain(|n| *n >= order);
            list.members.retain(|_, (stamp, _)| *stamp > order);
        }
        let mut skipped = HashSet::new();
        for (did, (device, group)) in updates {
            if list
                .members
                .get(&did)
                .is_some_and(|(stamp, _)| *stamp > order)
                || list.absent.get(&did).is_some_and(|stamp| *stamp > order)
            {
                skipped.insert(did);
                continue;
            }
            if device.is_some() || group {
                list.absent.remove(&did);
                let member = device.map(|d| {
                    let row_ref = uuid::Uuid::new_v4();
                    d.row_ref = Some(row_ref);
                    d.lan_control = !group && yeelight::lan_candidate(d);
                    Member {
                        row_ref,
                        #[cfg(not(target_arch = "wasm32"))]
                        local: d.local(order),
                        model: d.model.clone(),
                        spec_type: d.spec_type.clone(),
                        online: d.is_online,
                        group,
                        lan_candidate: d.lan_control,
                        controls: None,
                        lan: None,
                    }
                });
                list.members.insert(did, (order, member));
            } else {
                list.members.remove(&did);
                if list.pending.first().is_some_and(|n| *n < order) {
                    if list.absent.len() == MAX_ABSENCES {
                        // Fail closed if a very slow request outlives too many
                        // removals. Newer requests can still refresh normally.
                        list.pending.retain(|n| *n >= order);
                    } else {
                        list.absent.insert(did, order);
                    }
                }
            }
        }

        // Keep newer card updates, including absences, when an earlier list
        // finishes last. A targeted refresh preserves the order of siblings.
        let rows = &mut list.snapshot.devices;
        let position = rows
            .iter()
            .position(|d| ids.is_some_and(|ids| ids.contains(&d.did.as_str())));
        rows.retain(|d| {
            skipped.contains(&d.did)
                || ids.map_or_else(|| d.order > order, |ids| !ids.contains(&d.did.as_str()))
        });
        let at = position.unwrap_or(if ids.is_none() { 0 } else { rows.len() });
        let incoming = devices
            .iter_mut()
            .filter(|d| {
                !skipped.contains(&d.did) && ids.is_none_or(|ids| ids.contains(&d.did.as_str()))
            })
            .map(|d| {
                d.order = order;
                #[cfg(not(target_arch = "wasm32"))]
                d.token.clear();
                d.clone()
            });
        rows.splice(at..at, incoming);
        list.snapshot.version += 1;
    }
}

impl Inventory {
    pub(crate) fn begin(&self) -> PendingInventory<'_> {
        let mut list = self.list.lock().unwrap();
        list.issued += 1;
        let order = list.issued;
        list.pending.insert(order);
        PendingInventory {
            list: &self.list,
            order,
        }
    }

    fn member(&self, country: &str, target: &ReadTarget) -> Option<(u64, bool)> {
        // All command paths, including the separate LAN exchange, require
        // a physical device. Only signed property reads may target groups.
        let (order, online, group) = self.reading_member(country, target)?;
        (!group).then_some((order, online))
    }

    fn reading_member(&self, country: &str, target: &ReadTarget) -> Option<(u64, bool, bool)> {
        let list = self.list.lock().unwrap();
        let (order, row) = list.members.get(&target.did)?;
        let row = row.as_ref()?;
        (list.country == country && row.model == target.model && row.spec_type == target.spec_type)
            .then_some((*order, row.online, row.group))
    }
}

#[derive(Serialize)]
#[serde(tag = "kind")]
pub enum Readings {
    Busy,
    ReadFailed,
    NoSpec,
    Unsupported,
    Offline,
    Stale,
    SpecUnavailable,
    Renewed,
    /// The user allows only local control. The cloud was not asked.
    LanOnly,
    Available {
        services: Vec<ReadingService>,
        #[serde(skip_serializing_if = "Vec::is_empty")]
        lights: Vec<LightReading>,
        truncated: bool,
        #[serde(skip_serializing_if = "is_zero")]
        omitted: usize,
        #[serde(rename = "omittedText", skip_serializing_if = "is_zero")]
        omitted_text: usize,
        #[serde(rename = "batchFailed", skip_serializing_if = "std::ops::Not::not")]
        batch_failed: bool,
        #[serde(rename = "unavailableActions", skip_serializing_if = "is_zero")]
        unavailable_actions: usize,
        #[serde(rename = "verifySpec")]
        verify_spec: bool,
    },
}

fn is_zero(n: &usize) -> bool {
    *n == 0
}

fn action_count(spec: &super::Specification) -> usize {
    spec.services.iter().map(|s| s.actions.len()).sum()
}

#[derive(Serialize)]
pub struct ReadingService {
    pub siid: u32,
    pub label: String,
    pub properties: Vec<Reading>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub actions: Vec<ActionControl>,
}

#[derive(Serialize)]
pub struct Reading {
    /// Optional read-only presentation. A candidate shape carries no ticket.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<&'static str>,
    /// Display only while the local power prerequisite is off.
    #[serde(skip_serializing_if = "Option::is_none", rename = "sleepDomain")]
    pub sleep_domain: Option<Domain>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hint: Option<&'static str>,
    pub piid: u32,
    pub label: String,
    pub format: String,
    pub unit: Option<String>,
    pub state: ReadingState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub control: Option<Control>,
}

#[derive(Serialize, Clone)]
#[serde(tag = "kind")]
pub enum ReadingState {
    Unavailable,
    Unsupported,
    Offline,
    Value {
        #[serde(serialize_with = "spec::serialize_choice")]
        value: Value,
        choice: Option<String>,
    },
}

impl Selection {
    fn verified(&self) -> bool {
        match self {
            Self::Packaged(_) => true,
            Self::Downloaded(s) => s.verified(),
        }
    }

    fn eligible(&self, catalog: &Catalog<impl Store>, target: &ReadTarget) -> bool {
        self.verified() && self.readable(catalog, target)
    }

    fn readable(&self, catalog: &Catalog<impl Store>, target: &ReadTarget) -> bool {
        match self {
            Self::Packaged(entry) => catalog.package_current(entry, target),
            Self::Downloaded(s) => s.readable(catalog, target),
        }
    }
}

impl super::Downloaded {
    fn verified(&self) -> bool {
        !self.stale && self.index.verified && self.record.verified
    }

    // A fresh mapping can still support signed reads during a catalog outage.
    // It cannot authorize cloud controls or cloud writes. A registry that was
    // reused unchanged plays no part, even if another model's lookup failed.
    fn readable<S: Store>(&self, catalog: &Catalog<S>, target: &ReadTarget) -> bool {
        use super::Failure::Outage;
        if !self.stale {
            return self.current(catalog, target);
        }
        let spec = self.entry.record.failure();
        let outage = if self.registry_stale {
            matches!(
                (catalog.index.failure(), spec),
                (Some(Outage), None | Some(Outage))
            )
        } else {
            matches!(spec, Some(Outage))
        };
        outage && self.current(catalog, target)
    }

    fn current<S: Store>(&self, catalog: &Catalog<S>, target: &ReadTarget) -> bool {
        self.bound_to(
            catalog.now(),
            target,
            self.entry.record.ready_for(self.stale),
            catalog.index.ready_for(self.stale),
        )
    }

    fn bound_to(
        &self,
        now: u64,
        target: &ReadTarget,
        record: Option<Arc<Record<Published>>>,
        index: Option<Arc<Record<Index>>>,
    ) -> bool {
        record.is_some_and(|r| Arc::ptr_eq(&self.record, &r))
            && index.is_some_and(|i| Arc::ptr_eq(&self.index, &i))
            && !self.record.retry
            && self.record.fresh(now, SPEC_TTL)
            && !self.index.retry
            && self.index.fresh(now, INDEX_TTL)
            && now
                .checked_sub(self.index_at)
                .is_some_and(|age| age < INDEX_TTL)
            && self
                .index
                .data
                .resolve(&target.model, target.spec_type.as_deref())
                .ok()
                .flatten()
                == Some(&self.record.data.release)
    }
}

impl<T: HttpTransport> MiCloudProtocol<T> {
    /// Invalidate pending inventory responses when reusing this client for a
    /// different frontend or region.
    pub fn clear_inventory(&self) {
        let mut list = self.inventory.list.lock().unwrap();
        list.pending.clear();
        list.absent.clear();
        list.members.clear();
        list.snapshot.devices.clear();
    }

    pub fn inventory_snapshot(&self, country: &str) -> crate::InventorySnapshot {
        let list = self.inventory.list.lock().unwrap();
        if list.country != country {
            return crate::InventorySnapshot::default();
        }
        #[cfg(target_arch = "wasm32")]
        return list.snapshot.clone();
        #[cfg(not(target_arch = "wasm32"))]
        {
            let mut snapshot = list.snapshot.clone();
            self.mark_local_rows(&list, country, &mut snapshot.devices);
            snapshot
        }
    }

    /// Revoke every issued control but keep the device list.
    #[cfg(not(target_arch = "wasm32"))]
    pub fn revoke_controls(&self) {
        let mut list = self.inventory.list.lock().unwrap();
        for member in list.members.values_mut().filter_map(|row| row.1.as_mut()) {
            member.controls = None;
            member.lan = None;
        }
    }

    /// Reveal only the exact individual row the signed inventory supplied.
    /// This is independent of whether the device supports local control.
    #[cfg(not(target_arch = "wasm32"))]
    pub fn reveal_token(
        &self,
        country: &str,
        target: &ReadTarget,
        token_ref: uuid::Uuid,
    ) -> Option<String> {
        let list = self.inventory.list.lock().unwrap();
        let member = list.members.get(&target.did)?.1.as_ref()?;
        (list.country == country
            && !member.group
            && member.model == target.model
            && member.spec_type == target.spec_type
            && member.local.token_ref == Some(token_ref))
        .then(|| member.local.token.clone())
    }

    /// A local snapshot replaces the last cloud grants for this light. Its
    /// separate LAN setting can still be edited from Device info.
    #[cfg(not(target_arch = "wasm32"))]
    pub fn retire_cloud_view(&self, target: &ReadTarget) {
        let mut list = self.inventory.list.lock().unwrap();
        if let Some((_, Some(member))) = list.members.get_mut(&target.did) {
            member.controls = None;
        }
    }

    /// The local identity of one Wi-Fi device this account itself owns,
    /// exactly as the signed inventory last reported it. No shared, grouped
    /// or child device. Never log it or pass it to the webview.
    #[cfg(not(target_arch = "wasm32"))]
    pub fn local_device(&self, country: &str, target: &ReadTarget) -> Option<crate::LocalDevice> {
        let list = self.inventory.list.lock().unwrap();
        self.local_member(&list, country, target)
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub fn listed_local_device(
        &self,
        country: &str,
        listed: &crate::RawTarget,
        require_online: bool,
    ) -> Option<crate::LocalDevice> {
        let list = self.inventory.list.lock().unwrap();
        let member = list.members.get(&listed.target.did)?.1.as_ref()?;
        if (require_online && !member.online) || member.row_ref != listed.row_ref {
            return None;
        }
        self.local_member(&list, country, &listed.target)
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn mark_local(&self, country: &str, devices: &mut [Device]) {
        let list = self.inventory.list.lock().unwrap();
        self.mark_local_rows(&list, country, devices);
    }

    #[cfg(not(target_arch = "wasm32"))]
    fn mark_local_rows(&self, list: &List, country: &str, devices: &mut [Device]) {
        for d in devices {
            d.local_control = self
                .local_member(
                    list,
                    country,
                    &ReadTarget {
                        did: d.did.clone(),
                        model: d.model.clone(),
                        spec_type: d.spec_type.clone(),
                    },
                )
                .is_some_and(|endpoint| endpoint.revision == d.order);
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
    fn local_member(
        &self,
        list: &List,
        country: &str,
        target: &ReadTarget,
    ) -> Option<crate::LocalDevice> {
        let member = list.members.get(&target.did)?.1.as_ref()?;
        let bulb = &member.local;
        if list.country != country
            || member.group
            || member.model != target.model
            || member.spec_type != target.spec_type
            || (!target.legacy_light() && !target.miot_candidate())
            || bulb.owner != self.session.as_ref()?.user_id
        {
            return None;
        }
        // A lease can be reused. The signed, unique DID selects the endpoint.
        // The connected peer must prove that DID and token on every read.
        bulb.endpoint
    }

    /// The owner checks session identity across await points. The signed
    /// inventory must confirm the target. Only the catalog supplies IIDs.
    pub async fn read_properties(
        &self,
        catalog: &Catalog<impl Store>,
        country: &str,
        target: &ReadTarget,
        refresh_spec: bool,
        current: impl Fn() -> bool,
    ) -> anyhow::Result<Readings> {
        let identity @ (order, online, group) = self
            .inventory
            .reading_member(country, target)
            .ok_or_else(|| anyhow::anyhow!("Device unavailable"))?;
        if !online {
            return Ok(Readings::Offline);
        }
        let Ok(_permit) = self.inventory.permits.try_acquire() else {
            return Ok(Readings::Busy);
        };
        let Some(_operation) = Operation::begin(&self.inventory, &target.did) else {
            return Ok(Readings::Busy);
        };
        // A new attempt supersedes the previous view even if it fails.
        self.inventory.update(target, order, |m| m.controls = None);
        let device_current =
            || current() && self.inventory.reading_member(country, target) == Some(identity);
        if !device_current() {
            return Ok(Readings::Stale);
        }
        let selection = catalog
            .select(
                &self.transport,
                &target.model,
                target.spec_type.as_deref(),
                if refresh_spec {
                    super::Lookup::RetryControls
                } else {
                    super::Lookup::Controls
                },
            )
            .await;
        if !device_current() {
            return Ok(Readings::Stale);
        }
        let selection = match selection {
            Ok(selection) => selection,
            Err(_) => return Ok(Readings::SpecUnavailable),
        };
        let valid = || {
            device_current()
                && selection
                    .as_ref()
                    .is_none_or(|s| s.readable(catalog, target))
        };
        if !valid() {
            return Ok(Readings::Stale);
        }
        let spec = selection.as_ref().map(Selection::spec);
        let fields = if group {
            Vec::new()
        } else {
            yeelight::lights(target, spec)
        };
        // A missing pin or failed lookup cannot authorize another protocol.
        if spec.is_none() && (target.spec_type.is_some() || fields.is_empty()) {
            return Ok(Readings::NoSpec);
        }

        let mut plan = spec.map(|s| read_plan(s, group)).unwrap_or_default();
        let omitted = plan.len().saturating_sub(MAX_PROPERTIES);
        if let Some(spec) = spec.filter(|_| omitted != 0 && !group) {
            let selected = bounded_keys(spec, target, &mut plan.clone(), MAX_PROPERTIES, false);
            plan.retain(|(s, p)| selected.contains(&(s.iid, p.iid)));
        } else {
            plan.truncate(MAX_PROPERTIES);
        }
        let mut services: Vec<ReadingService> = Vec::new();
        let mut batch_failed = false;
        let mut complete = true;
        for (i, batch) in plan.chunks(BATCH).enumerate() {
            let Some(selected) = &selection else {
                return Ok(Readings::Stale);
            };
            if !valid() {
                return Ok(Readings::Stale);
            }
            let params: Vec<_> = batch
                .iter()
                .map(|(s, p)| json!({"did": target.did, "siid": s.iid, "piid": p.iid}))
                .collect();
            let result = self.read_batch(country, params).await;
            if !valid() {
                return Ok(Readings::Stale);
            }
            let rows = match result {
                Err(e) if e.is::<SessionExpired>() => return Err(e),
                Err(_) if services.is_empty() => anyhow::bail!("Property read unavailable"),
                Err(_) => {
                    // Keep the completed batches, but don't repeat a failed
                    // round trip for each remaining group of properties.
                    batch_failed = true;
                    append_batch(
                        selected,
                        &mut services,
                        target,
                        &plan[i * BATCH..],
                        Vec::new(),
                    );
                    break;
                }
                Ok(rows) => rows,
            };
            complete &= append_batch(selected, &mut services, target, batch, rows);
        }
        let verify_spec = selection.as_ref().is_some_and(|s| !s.verified());
        if !valid() {
            return Ok(Readings::Stale);
        }
        // An offline item or a failed batch makes the whole snapshot
        // read-only, including actions without companion readings.
        let offline = services
            .iter()
            .flat_map(|s| &s.properties)
            .any(|row| matches!(row.state, ReadingState::Offline));
        if services.is_empty()
            && fields.is_empty()
            && (group
                || !spec.is_some_and(|s| {
                    actions::available(s, target.spec_type.as_ref() == Some(&s.urn))
                }))
        {
            return Ok(Readings::Unsupported);
        }
        let mut lights = Vec::new();
        if !group && !verify_spec && !offline && !batch_failed {
            let Some(now) = catalog.wall_time() else {
                return Ok(Readings::Stale);
            };
            let mut snapshot = if let Some(selection) = &selection {
                Snapshot::issue(selection, target, &mut services, now, complete)
            } else {
                let Some(view) = Snapshot::unmapped(catalog, now) else {
                    return Ok(Readings::Stale);
                };
                if !view.eligible(catalog, target) {
                    return Ok(Readings::Stale);
                }
                view
            };
            if !fields.is_empty() {
                let reply = self
                    .read_lights(country, target, &fields, &mut snapshot, &mut services)
                    .await;
                if !device_current() || !snapshot.eligible(catalog, target) {
                    return Ok(Readings::Stale);
                }
                lights = match reply {
                    Ok(rows) => rows,
                    Err(e) if e.is::<SessionExpired>() => return Err(e),
                    Err(_) if services.is_empty() => anyhow::bail!("Light read unavailable"),
                    // A failed supplemental exchange must not discard MIoT data.
                    Err(_) => Vec::new(),
                };
            }
            if !self.inventory.publish(target, order, snapshot) {
                return Ok(Readings::Stale);
            }
        }
        let unavailable_actions = if group {
            0
        } else {
            spec.map_or(0, action_count)
                .saturating_sub(services.iter().map(|s| s.actions.len()).sum())
        };
        Ok(Readings::Available {
            lights,
            verify_spec,
            services,
            truncated: omitted > 0,
            omitted,
            omitted_text: 0,
            batch_failed,
            unavailable_actions,
        })
    }

    // xiaomiio form POST, signed over the path without /app. This is the
    // HMAC variant, not the separate OAuth /app/v2 API or LAN get_properties.
    async fn read_batch(&self, country: &str, params: Vec<Value>) -> anyhow::Result<Vec<Item>> {
        let mut req = self.signed_post(
            "/miotspec/prop/get",
            json!({"datasource":1, "params":params}),
            Some(country),
        )?;
        req.response_limit = Some(RESPONSE_LIMIT);
        property_rows(self.send(req, "Property read").await?)
    }
}

// Decode named fields directly so duplicate identity, value or status keys
// cannot silently replace earlier ones. Preserve malformed rows in the count
// for single-item exchanges, but allow unrelated batch readings to survive.
#[derive(Deserialize)]
#[serde(untagged)]
enum Item {
    Property(Row),
    Other(serde::de::IgnoredAny),
}

#[derive(Deserialize)]
struct Row {
    // Flatten forces map deserialization. Serde otherwise accepts positional
    // arrays as structs, including arrays in place of a success envelope.
    #[serde(flatten)]
    _extra: serde::de::IgnoredAny,
    did: String,
    siid: u32,
    piid: u32,
    #[serde(default)]
    code: Value,
    #[serde(default)]
    value: Value,
    #[serde(default)]
    error: Value,
    #[serde(default)]
    message: Value,
}

fn success_message(message: &Value) -> bool {
    message.is_null() || matches!(message.as_str(), Some("" | "ok" | "OK" | "success"))
}

fn property_rows(response: crate::HttpResponse) -> anyhow::Result<Vec<Item>> {
    let rows: Vec<Item> = cloud_result(response)?;
    if rows.len() > 4 * BATCH {
        return Err(Unavailable.into());
    }
    Ok(rows)
}

fn cloud_result<R: serde::de::DeserializeOwned>(
    response: crate::HttpResponse,
) -> anyhow::Result<R> {
    // Expiry may arrive with a different result shape. Inspect the explicit
    // marker before requiring a successful response shape.
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum ResultField<R> {
        Parsed(R),
        Other(serde::de::IgnoredAny),
    }
    #[derive(Deserialize)]
    struct Envelope<R> {
        #[serde(flatten)]
        _extra: serde::de::IgnoredAny,
        #[serde(default)]
        code: Value,
        #[serde(default)]
        message: Value,
        #[serde(default)]
        error: Value,
        result: Option<ResultField<R>>,
    }
    if response.body.len() > RESPONSE_LIMIT {
        return Err(Unavailable.into());
    }
    let body: Envelope<R> = serde_json::from_slice(&response.body).map_err(|_| Unavailable)?;
    if body.message == "SERVICETOKEN_EXPIRED" {
        return Err(SessionExpired.into());
    }
    if response.status != 200
        || body.code.as_i64() != Some(0)
        || !body.error.is_null()
        || !success_message(&body.message)
    {
        return Err(Unavailable.into());
    }
    match body.result {
        Some(ResultField::Parsed(result)) => Ok(result),
        _ => Err(Unavailable.into()),
    }
}

fn append_batch(
    selection: &Selection,
    services: &mut Vec<ReadingService>,
    target: &ReadTarget,
    batch: &[(&super::Service, &Property)],
    rows: Vec<Item>,
) -> bool {
    let spec = selection.spec();
    let pinned = selection.verified() && target.spec_type.as_ref() == Some(&spec.urn);
    // A complete cloud batch can contain explicit property errors. Every
    // planned key still needs exactly one well-formed, matching reply.
    let mut complete = rows.len() == batch.len();
    let mut matches = HashMap::new();
    for item in rows {
        let Item::Property(row) = item else { continue };
        if row.did == target.did {
            // Every duplicate invalidates the key, even a third copy.
            matches
                .entry((row.siid, row.piid))
                .and_modify(|v| *v = None)
                .or_insert(Some(row));
        }
    }
    for &(s, p) in batch {
        if services.last().is_none_or(|group| group.siid != s.iid) {
            services.push(ReadingService {
                siid: s.iid,
                label: s.label.clone(),
                properties: Vec::new(),
                actions: Vec::new(),
            });
        }
        let row = matches.remove(&(s.iid, p.iid)).flatten();
        let isolated_error = row.as_ref().is_some_and(Row::property_error);
        let state = row.map_or(ReadingState::Unavailable, |v| decode(p, v));
        complete &= isolated_error || matches!(state, ReadingState::Value { .. });
        let hint = display_hint(spec, s, p);
        services.last_mut().unwrap().properties.push(Reading {
            sleep_domain: None,
            detail: if hint.is_none() {
                policy::detail(spec, s, p, &state, pinned)
            } else {
                None
            },
            hint,
            piid: p.iid,
            label: p.label.clone(),
            format: p.format.clone(),
            unit: p.unit.clone(),
            control: None,
            state,
        });
    }
    complete
}

impl Row {
    fn property_error(&self) -> bool {
        // Only explicit property failures, never an offline indication,
        // malformed success, contradictory value or unknown status.
        self.error.is_null()
            && self.value.is_null()
            && (self.message.is_null() || self.message.is_string())
            && match self.code.as_i64() {
                Some(-4001 | -4003 | -4004) => true,
                Some(code @ -709_999_999..=-700_000_000) => matches!(-code % 1000, 2 | 3 | 13 | 43),
                _ => false,
            }
    }
}

// Display hints only. Private lookalikes, indicator switches and arbitrary
// descriptions must not become the primary state. Grants still come solely
// from policy::domain and the reported value.
fn display_hint(
    spec: &super::Specification,
    s: &super::Service,
    p: &Property,
) -> Option<&'static str> {
    policy::capability(spec, s, p)
        .map(|c| c.hint)
        .or_else(|| policy::relay_reading(spec, s, p))
        .or_else(|| policy::measurement(spec, s, p))
        .or_else(|| group_hint(spec, s, p))
}

// Keep group polling within the original limited read set.
fn group_hint(
    spec: &super::Specification,
    s: &super::Service,
    p: &Property,
) -> Option<&'static str> {
    fn key(urn: &str) -> Option<(&str, &str)> {
        let mut parts = urn.strip_prefix("urn:miot-spec-v2:")?.split(':').skip(1);
        Some((parts.next()?, parts.next()?))
    }
    let light = ("light", "00007802");
    let fan = ("fan", "00007808");
    Some(match (key(&s.urn)?, key(&p.urn)?) {
        (("switch", "0000780C"), ("on", "00000006"))
            if p.format == "bool"
                && policy::capability(spec, s, p)
                    .is_some_and(|c| c.role == policy::Role::Relay) =>
        {
            "Relay"
        }
        (kind, ("on", "00000006"))
            if kind == fan && p.format == "bool" && key(&spec.urn)? == ("fan", "0000A005") =>
        {
            "Power"
        }
        // A work light on another appliance isn't primary power.
        (kind, ("on", "00000006")) if kind == light && p.format == "bool" => {
            if key(&spec.urn)? == ("light", "0000A001") {
                "Power"
            } else {
                "Light"
            }
        }
        (kind, ("mode", "00000008")) if kind == light || kind == fan => "Mode",
        (kind, ("brightness", "0000000D")) if kind == light => {
            if p.range.as_ref()?.get(1)?.as_u64()? > 100 {
                return None;
            }
            "Brightness"
        }
        (kind, ("color-temperature", "0000000F")) if kind == light => "Temperature",
        (kind, ("color", "0000000E")) if kind == light && p.unit.as_deref() == Some("rgb") => "Rgb",
        (kind, ("fan-level", "00000016")) if kind == fan => "Speed",
        (
            ("temperature-humidity-sensor", "00007814") | ("environment", "0000780A"),
            ("temperature", "00000020"),
        ) => "AirTemperature",
        (
            ("temperature-humidity-sensor", "00007814") | ("environment", "0000780A"),
            ("relative-humidity", "0000000C"),
        ) => "Humidity",
        (("battery", "00007805"), ("battery-level", "00000014")) => "Battery",
        (("vacuum", "00007810"), ("status", "00000007")) => "Status",
        (("speaker", "0000781C"), ("volume", "00000013")) => "Volume",
        _ => return None,
    })
}

// Reserve settings together with the fields that can authorize them.
// Keep physical request order within each service after choosing keys.
fn bounded_keys(
    spec: &super::Specification,
    target: &ReadTarget,
    plan: &mut [(&super::Service, &Property)],
    limit: usize,
    local: bool,
) -> BTreeSet<(u32, u32)> {
    type Key = (u32, u32);
    fn reserve(limit: usize, selected: &mut BTreeSet<Key>, mut group: Vec<Key>) {
        group.retain(|key| !selected.contains(key));
        if selected.len() + group.len() <= limit {
            selected.extend(group);
        }
    }

    let mut selected = BTreeSet::new();
    if plan.len() > limit {
        let mut settings = Vec::new();
        // Reserve a whole setting and its trusted evidence together.
        // An incomplete group may still supply read-only values below.
        for &(s, p) in plan.iter() {
            if selected.len() == limit {
                break;
            }
            let Some(cap) = policy::domain(spec, target, s.iid, p.iid) else {
                continue;
            };
            let Some(peers) = cap.prerequisites(spec, s, local) else {
                continue;
            };
            let mut group = vec![(s.iid, p.iid)];
            group.extend(peers.iter().map(|peer| (s.iid, peer.property.iid)));
            if local && cap.role == policy::Role::Setting {
                settings.push(group);
                continue;
            }
            reserve(limit, &mut selected, group);
        }
        // Stable sort retains the IID order within each priority.
        plan.sort_by_cached_key(|(s, p)| match display_hint(spec, s, p) {
            Some("AirTemperature" | "Humidity" | "Battery" | "Measurement") => 0,
            Some(_) => 1,
            None => 2,
        });

        // Keep existing hints, potential detail rows and complete settings.
        // Only replace unclassified slots in the original bounded plan.
        let mut original = selected.clone();
        for &(s, p) in plan.iter() {
            if original.len() == limit {
                break;
            }
            let key = (s.iid, p.iid);
            original.insert(key);
            if display_hint(spec, s, p).is_some()
                || p.format == "bool"
                || !p.values.is_empty()
                || p.unit.as_deref().is_some_and(|unit| unit != "none")
            {
                selected.insert(key);
            }
        }
        settings.sort_by_key(|group| !group.iter().all(|key| original.contains(key)));
        for group in settings {
            reserve(limit, &mut selected, group);
        }
    }
    for (s, p) in plan {
        if selected.len() == limit {
            break;
        }
        selected.insert((s.iid, p.iid));
    }
    selected
}

fn read_plan(spec: &super::Specification, group: bool) -> Vec<(&super::Service, &Property)> {
    let mut plan = readable_properties(spec, group);
    plan.retain(|(_, p)| !withheld(p));
    plan
}

fn readable_properties(
    spec: &super::Specification,
    group: bool,
) -> Vec<(&super::Service, &Property)> {
    let mut plan = Vec::new();
    for service in &spec.services {
        if service
            .urn
            .split(':')
            .nth(3)
            .is_some_and(|s| s.eq_ignore_ascii_case("device-information"))
        {
            continue;
        }
        for property in &service.properties {
            // Avoid arbitrary member data, including JSON in string properties.
            if group
                && (property.format == "string" || group_hint(spec, service, property).is_none())
            {
                continue;
            }
            if readable(property) {
                plan.push((service, property));
            }
        }
    }
    plan
}

fn machine_name(p: &Property) -> String {
    p.urn
        .split(':')
        .nth(3)
        .unwrap_or_default()
        .to_ascii_lowercase()
}

// Location, account and network identifiers have no use on the card or in the
// report. Keep similar names readable: "coordinates" is a chart, for example.
fn withheld(p: &Property) -> bool {
    let name = machine_name(p);
    // Some devices use "city" for a boolean setting.
    if p.format == "string" && matches!(name.as_str(), "city" | "province") {
        return true;
    }
    matches!(
        name.as_str(),
        "current-address"
            | "city-name"
            | "location-province"
            | "location-city"
            | "location-district"
            | "uid"
            | "device-owner-uid"
            | "wifi-name"
            | "wifiname"
            | "hotspot-name"
            | "router-name"
            | "ap-name"
    ) || name.split(['-', '_', '.']).any(|part| {
        matches!(
            part,
            "latitude"
                | "longitude"
                | "imei"
                | "iccid"
                | "pwd"
                | "ipaddr"
                | "macaddr"
                | "username"
                | "userid"
        )
    })
}

fn readable(p: &Property) -> bool {
    // Keep technical identifiers and secrets out of the ordinary card.
    let name = machine_name(p);
    p.access.iter().any(|a| a == "read")
        && p.supported()
        && !name.split(['-', '_', '.']).any(|part| {
            matches!(
                part,
                "model"
                    | "serial"
                    | "token"
                    | "did"
                    | "id"
                    | "ip"
                    | "mac"
                    | "password"
                    | "ssid"
                    | "bssid"
            )
        })
}

fn decode(p: &Property, row: Row) -> ReadingState {
    use ReadingState::*;
    if !row.error.is_null() {
        return Unavailable;
    }
    match row.code.as_i64() {
        Some(0) if success_message(&row.message) => {}
        Some(-4001 | -4003) => return Unsupported,
        Some(code @ -709_999_999..=-700_000_000) => {
            return match -code % 1000 {
                2 | 3 | 13 => Unsupported,
                11 => Offline,
                _ => Unavailable,
            }
        }
        _ => return Unavailable,
    }
    let value = row.value;
    let valid = match &value {
        serde_json::Value::Bool(_) => p.format == "bool",
        serde_json::Value::String(s) => p.format == "string" && s.len() <= 4096,
        serde_json::Value::Number(n) => spec::number_fits(&p.format, n),
        _ => false,
    };
    if !valid {
        return Unavailable;
    }
    // number_fits proved integrality and the format bounds. Normalize
    // decimal spellings such as 60.0 for control eligibility and readback,
    // without passing int64 values through floating point.
    let value = match p.format.as_str() {
        "uint8" | "uint16" | "uint32" => value.as_f64().map_or(value, |n| (n as u32).into()),
        "int8" | "int16" | "int32" if !p.values.is_empty() => {
            value.as_f64().map_or(value, |n| (n as i64).into())
        }
        "int8" | "int16" | "int32" | "float" => policy::normalize_decimal(p, value),
        _ => value,
    };
    let key = spec::choice_key(&value);
    let mut choices = p
        .values
        .iter()
        .filter(|c| spec::choice_key(&c.value) == key);
    let choice = choices
        .next()
        .filter(|c| choices.next().is_none() && !c.label.trim().is_empty())
        .map(|c| c.label.clone());
    Value { value, choice }
}

#[cfg(all(test, not(target_arch = "wasm32")))]
mod tests {
    use super::*;

    #[test]
    fn cloud_budget_reserves_a_late_setting_and_its_mute_peer() {
        let mut doc: Value =
            serde_json::from_str(include_str!("../tests/e2e_miot/readings/settings.json")).unwrap();
        doc["services"].as_array_mut().unwrap().insert(0,json!({
            "iid":1,"type":"urn:example-spec:service:extra:000000AB",
            "properties":(1..=70).map(|i| json!({"iid":i,"format":"bool","access":["read"],
                "type":format!("urn:example-spec:property:flag-{i}:000000AB")})).collect::<Vec<_>>()
        }));
        let urn = doc["type"].as_str().unwrap();
        let spec = super::super::parse_spec(doc.to_string().as_bytes(), urn).unwrap();
        let target = ReadTarget {
            did: "1".into(),
            model: "example.station.test".into(),
            spec_type: Some(urn.into()),
        };
        let mut plan = read_plan(&spec, false);
        assert_eq!(plan.len(), 76);
        let keys = bounded_keys(&spec, &target, &mut plan, MAX_PROPERTIES, false);
        assert_eq!(keys.len(), 70);
        assert!(keys.contains(&(19, 4)) && keys.contains(&(19, 17)));
    }

    #[test]
    fn absences_expire_with_the_last_older_request() {
        let inventory = Inventory::default();
        let first = inventory.begin();
        inventory.begin().apply("ru", Some(&["d1"]), &mut []);
        let second = inventory.begin();
        inventory.begin().apply("ru", Some(&["d2"]), &mut []);
        assert_eq!(inventory.list.lock().unwrap().absent.len(), 2);
        drop(first);
        {
            let list = inventory.list.lock().unwrap();
            assert_eq!(list.pending.len(), 1);
            assert_eq!(list.absent.len(), 1);
            assert!(list.absent.contains_key("d2"));
        }
        drop(second);
        let list = inventory.list.lock().unwrap();
        assert!(list.pending.is_empty() && list.absent.is_empty());
    }

    #[test]
    fn excessive_removals_retire_the_old_request_instead_of_forgetting_a_did() {
        let inventory = Inventory::default();
        let old = inventory.begin();
        let ids: Vec<_> = (0..=MAX_ABSENCES).map(|n| n.to_string()).collect();
        let ids: Vec<_> = ids.iter().map(String::as_str).collect();
        inventory.begin().apply("ru", Some(&ids), &mut []);
        {
            let list = inventory.list.lock().unwrap();
            assert!(list.pending.is_empty() && list.absent.is_empty());
        }
        old.apply("ru", None, &mut []);
        assert_eq!(inventory.list.lock().unwrap().latest, 2);
    }
}
