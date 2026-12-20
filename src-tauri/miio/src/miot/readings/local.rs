//! Native MIoT uses the same released specification, property types and write
//! policy as the cloud. Only the transport owns endpoint credentials.
use super::*;
use crate::miot::{device_urn, Lookup, Specification};

const BATCH_SIZE: usize = 6;
const MAX_BATCHES: usize = 3;

impl ReadTarget {
    pub fn legacy_light(&self) -> bool {
        yeelight::color_bulb(&self.model)
    }

    pub(super) fn miot_candidate(&self) -> bool {
        self.spec_type
            .as_deref()
            .is_some_and(|urn| device_urn(urn).is_ok())
    }
}

// Deserialize directly from the authenticated envelope. Converting to Value
// first would silently discard duplicate status or identity fields.
#[derive(Deserialize)]
#[serde(transparent)]
pub struct Rows(Vec<Item>);

impl Rows {
    pub fn acknowledged(self, change: &Change) -> Result<bool, WriteResult> {
        change.acknowledged(self.0)
    }
}

impl Selection {
    fn local_eligible(&self, catalog: &Catalog<impl Store>, target: &ReadTarget) -> bool {
        match self {
            Self::Packaged(entry) => catalog.package_current(entry, target),
            Self::Downloaded(view) => view.local_eligible(catalog, target),
        }
    }
}

impl crate::miot::Downloaded {
    fn local_eligible(&self, catalog: &Catalog<impl Store>, target: &ReadTarget) -> bool {
        self.index.verified
            && self.record.verified
            && (!self.stale || self.registry_stale)
            && self.bound_to(
                catalog.now(),
                target,
                self.entry.record.ready(),
                catalog.index.local_registry(self.registry_stale),
            )
    }
}

type Key = (u32, u32);

#[derive(Clone)]
struct Fields {
    target: ReadTarget,
    keys: Vec<Key>,
    omitted: usize,
    text: usize,
}

impl Fields {
    fn select(spec: &Specification, target: &ReadTarget, only: bool) -> Result<Self, Skip> {
        const LIMIT: usize = MAX_BATCHES * BATCH_SIZE;
        let mut plan = read_plan(spec, false);
        let total = plan.len();
        if total == 0 {
            return Err(Skip::NoProperties);
        }
        plan.retain(|(_, p)| p.format != "string");
        let text = total - plan.len();
        // Auto keeps the full cloud report, including raw diagnostics.
        if plan.is_empty() || (!only && text > 0) {
            return Err(Skip::Text);
        }
        if !only && plan.len() > LIMIT {
            return Err(Skip::TooManyProperties);
        }

        plan.sort_unstable_by_key(|(s, p)| (s.iid, p.iid));
        let mut selected = BTreeSet::new();
        if plan.len() > LIMIT {
            // Reserve a whole setting and its trusted evidence together.
            // An incomplete group may still supply read-only values below.
            for &(s, p) in &plan {
                if selected.len() == LIMIT {
                    break;
                }
                let Some(peers) = policy::domain(spec, target, s.iid, p.iid)
                    // Secondary settings never displace existing read groups.
                    .filter(|cap| cap.role != policy::Role::Setting)
                    .and_then(|cap| cap.prerequisites(spec, s, true))
                else {
                    continue;
                };
                let mut group = vec![(s.iid, p.iid)];
                group.extend(peers.iter().map(|peer| (s.iid, peer.property.iid)));
                group.retain(|key| !selected.contains(key));
                if selected.len() + group.len() <= LIMIT {
                    selected.extend(group);
                }
            }
            // Stable sort retains the IID order within each priority.
            plan.sort_by_cached_key(|(s, p)| match display_hint(spec, s, p) {
                Some("AirTemperature" | "Humidity" | "Battery" | "Measurement") => 0,
                Some(_) => 1,
                None => 2,
            });
        }
        for (s, p) in plan {
            if selected.len() == LIMIT {
                break;
            }
            selected.insert((s.iid, p.iid));
        }
        Ok(Self {
            target: target.clone(),
            omitted: total - selected.len(),
            text,
            keys: selected.into_iter().collect(),
        })
    }

    fn matches(&self, services: &[ReadingService]) -> bool {
        let mut keys = services
            .iter()
            .flat_map(|s| s.properties.iter().map(|p| (s.siid, p.piid)))
            .collect::<Vec<_>>();
        keys.sort_unstable();
        keys == self.keys
    }
}

pub struct Plan {
    selection: Selection,
    fields: Fields,
    allow_partial: bool,
}

/// The first rule that prevented a local read. Never include catalog data.
#[derive(Debug, Serialize, PartialEq)]
pub enum Skip {
    NoSpec,
    SpecUnavailable,
    Unverified,
    CloudActions,
    CloudLight,
    NoProperties,
    TooManyProperties,
    Text,
}

impl<S: Store> Catalog<S> {
    pub async fn local_plan(
        &self,
        transport: &impl HttpTransport,
        target: &ReadTarget,
        retry: bool,
        only: bool,
    ) -> Option<Plan> {
        self.check_local_plan(transport, target, retry, only)
            .await
            .ok()
    }

    pub async fn check_local_plan(
        &self,
        transport: &impl HttpTransport,
        target: &ReadTarget,
        retry: bool,
        only: bool,
    ) -> Result<Plan, Skip> {
        if target.legacy_light() || !target.miot_candidate() {
            return Err(Skip::NoSpec);
        }
        let mode = if retry && only {
            Lookup::RetryLocal
        } else if retry {
            Lookup::RetryControls
        } else {
            Lookup::Controls
        };
        let selection = self
            .select(transport, &target.model, target.spec_type.as_deref(), mode)
            .await
            .map_err(|_| Skip::SpecUnavailable)?
            .ok_or(Skip::NoSpec)?;
        let spec = selection.spec();
        // Stay on the cloud when switching would lose an action or a
        // separately mapped Yeelight control.
        if !selection.local_eligible(self, target) {
            return Err(Skip::Unverified);
        }
        if !only && actions::supported(spec) {
            return Err(Skip::CloudActions);
        }
        if !only && !yeelight::lights(target, Some(spec)).is_empty() {
            return Err(Skip::CloudLight);
        }
        let fields = Fields::select(spec, target, only)?;
        Ok(Plan {
            selection,
            fields,
            allow_partial: only,
        })
    }
}

impl Plan {
    pub fn current(&self, catalog: &Catalog<impl Store>, target: &ReadTarget) -> bool {
        self.fields.target == *target && self.selection.local_eligible(catalog, target)
    }

    pub fn batches(&self, target: &ReadTarget) -> Vec<Value> {
        if *target != self.fields.target {
            return vec![];
        }
        self.fields
            .keys
            .chunks(BATCH_SIZE)
            .map(|batch| {
                Value::Array(
                    batch
                        .iter()
                        .map(|(s, p)| json!({"did":target.did,"siid":s,"piid":p}))
                        .collect(),
                )
            })
            .collect()
    }

    pub fn decode(&self, target: &ReadTarget, replies: Vec<Rows>) -> Option<Vec<ReadingService>> {
        let spec = self.selection.spec();
        let batches = self.fields.keys.chunks(BATCH_SIZE);
        if *target != self.fields.target || replies.len() > batches.len() || replies.is_empty() {
            return None;
        }
        let mut replies = replies.into_iter();
        let mut services = vec![];
        for keys in batches {
            let rows = replies.next().map_or_else(Vec::new, |rows| rows.0);
            let mut seen = HashSet::new();
            for item in &rows {
                let Item::Property(row) = item else {
                    return None;
                };
                let key = (row.siid, row.piid);
                if row.did != target.did || !keys.contains(&key) || !seen.insert(key) {
                    return None;
                }
            }
            let mut batch = vec![];
            for &(siid, piid) in keys {
                let service = spec.services.iter().find(|s| s.iid == siid)?;
                let property = service.properties.iter().find(|p| p.iid == piid)?;
                batch.push((service, property));
            }
            append_batch(&self.selection, &mut services, target, &batch, rows);
        }
        let values = services
            .iter()
            .flat_map(|s| &s.properties)
            .filter(|r| matches!(r.state, ReadingState::Value { .. }))
            .count();
        (values == self.fields.keys.len() || (self.allow_partial && values > 0)).then_some(services)
    }

    pub fn issue(
        &self,
        catalog: &Catalog<impl Store>,
        target: &ReadTarget,
        mut services: Vec<ReadingService>,
    ) -> Option<(Readings, View)> {
        if !self.current(catalog, target) || !self.fields.matches(&services) {
            return None;
        }
        let wall = catalog.wall_time()?;
        let batch_failed = services
            .iter()
            .flat_map(|s| &s.properties)
            .any(|r| !matches!(r.state, ReadingState::Value { .. }));
        let snapshot = if batch_failed {
            if !self.allow_partial {
                return None;
            }
            // A partial report carries no grants or catalog binding.
            Snapshot::lan(wall)
        } else {
            Snapshot::properties(&self.selection, target, &mut services, wall, true, true)
        };
        let state = settings(&services);
        let view = View {
            snapshot,
            fields: self.fields.clone(),
            state: state.unwrap_or_default(),
        };
        Some((
            Readings::Available {
                services,
                lights: vec![],
                truncated: self.fields.omitted > 0,
                omitted: self.fields.omitted,
                omitted_text: self.fields.text,
                batch_failed,
                unavailable_actions: action_count(self.selection.spec()),
                verify_spec: false,
            },
            view,
        ))
    }
}

// Compare the settings that a change can depend on. Ambient temperature
// or a diagnostic counter changing between reads should not block a fan.
type Settings = HashMap<Key, Value>;

fn settings(services: &[ReadingService]) -> Option<Settings> {
    let mut state = HashMap::new();
    for service in services {
        for row in &service.properties {
            let ReadingState::Value { value, .. } = &row.state else {
                return None;
            };
            if row.control.as_ref().is_some_and(|c| c.setting)
                || matches!(
                    row.hint,
                    None | Some(
                        "AirTemperature"
                            | "Humidity"
                            | "Battery"
                            | "Status"
                            | "Volume"
                            | "Light"
                            | "Measurement"
                    )
                )
            {
                continue;
            }
            if state
                .insert((service.siid, row.piid), value.clone())
                .is_some()
            {
                return None;
            }
        }
    }
    Some(state)
}

pub struct View {
    snapshot: Snapshot,
    fields: Fields,
    state: Settings,
}

impl View {
    pub fn current(&self, catalog: &Catalog<impl Store>, target: &ReadTarget) -> bool {
        self.fields.target == *target
            && self.snapshot.fresh(catalog)
            && self
                .snapshot
                .selection(catalog)
                .is_some_and(|s| s.local_eligible(catalog, target))
    }

    pub fn unchanged(&self, services: &[ReadingService], change: &Change) -> bool {
        let Some(grant) = self.snapshot.grants.get(&(change.siid, change.piid)) else {
            return false;
        };
        if grant.ticket != change.ticket
            || self.fields.target != change.target
            || !self.fields.matches(services)
        {
            return false;
        }
        // Keep the original appliance checks, but only compare the requested
        // setting and its own peers. A sibling timer can tick (ZA5 2.10).
        let mut fresh = HashMap::new();
        for service in services {
            for row in &service.properties {
                let ReadingState::Value { value, .. } = &row.state else {
                    return false;
                };
                fresh.insert((service.siid, row.piid), value);
            }
        }
        self.state
            .iter()
            .all(|(key, value)| fresh.get(key) == Some(&value))
            && grant
                .preflight
                .iter()
                .all(|(piid, value)| fresh.get(&(change.siid, *piid)) == Some(&value))
    }

    pub fn validate(
        &self,
        catalog: &Catalog<impl Store>,
        change: &Change,
    ) -> Result<Plan, WriteResult> {
        use WriteResult::*;
        let grant = self
            .snapshot
            .grants
            .get(&(change.siid, change.piid))
            .ok_or(Stale)?;
        if grant.ticket != change.ticket || !self.current(catalog, &change.target) {
            return Err(Stale);
        }
        let selection = self.snapshot.selection(catalog).ok_or(Stale)?;
        let domain = policy::domain(selection.spec(), &change.target, change.siid, change.piid)
            .ok_or(Stale)?
            .domain;
        if !matches!(grant.preflight.last(), Some((piid, value)) if *piid == change.piid && *value == grant.reported)
        {
            return Err(Stale);
        }
        if !domain.contains(&change.value) || grant.reported == change.value {
            return Err(Invalid);
        }
        Ok(Plan {
            selection,
            fields: self.fields.clone(),
            allow_partial: false,
        })
    }
}
