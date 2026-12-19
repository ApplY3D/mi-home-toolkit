//! Native MIoT uses the same released specification, property types and write
//! policy as the cloud. Only the transport owns endpoint credentials.
use super::*;
use crate::miot::{device_urn, Lookup};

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

pub struct Plan(Selection);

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
    NoDisplay,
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
        let spec = &selection.record.data.spec;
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
        let plan = read_plan(spec, false);
        if plan.is_empty() {
            return Err(Skip::NoProperties);
        }
        if plan.len() > MAX_BATCHES * BATCH_SIZE {
            return Err(Skip::TooManyProperties);
        }
        if plan.iter().any(|(_, p)| p.format == "string") {
            return Err(Skip::Text);
        }
        if !plan.iter().any(|(s, p)| display_hint(spec, s, p).is_some()) {
            return Err(Skip::NoDisplay);
        }
        Ok(Plan(selection))
    }
}

impl Plan {
    pub fn current(&self, catalog: &Catalog<impl Store>, target: &ReadTarget) -> bool {
        self.0.local_eligible(catalog, target)
    }

    pub fn batches(&self, target: &ReadTarget) -> Vec<Value> {
        read_plan(&self.0.record.data.spec, false)
            .chunks(BATCH_SIZE)
            .map(|batch| {
                Value::Array(
                    batch
                        .iter()
                        .map(|(s, p)| json!({"did":target.did,"siid":s.iid,"piid":p.iid}))
                        .collect(),
                )
            })
            .collect()
    }

    pub fn decode(&self, target: &ReadTarget, replies: Vec<Rows>) -> Option<Vec<ReadingService>> {
        let plan = read_plan(&self.0.record.data.spec, false);
        if replies.len() != plan.len().div_ceil(BATCH_SIZE) {
            return None;
        }
        let mut services = vec![];
        for (batch, Rows(rows)) in plan.chunks(BATCH_SIZE).zip(replies) {
            if rows.len() != batch.len() {
                return None;
            }
            append_batch(
                &self.0.record.data.spec,
                &mut services,
                &target.did,
                batch,
                rows,
            );
        }
        // append_batch joins by DID and both IIDs. A missing/duplicate key,
        // invalid type or device error must never authorize a partial view.
        services
            .iter()
            .flat_map(|s| &s.properties)
            .all(|r| matches!(r.state, ReadingState::Value { .. }))
            .then_some(services)
    }

    pub fn issue(
        &self,
        catalog: &Catalog<impl Store>,
        target: &ReadTarget,
        mut services: Vec<ReadingService>,
    ) -> Option<(Readings, View)> {
        if !self.current(catalog, target) {
            return None;
        }
        let snapshot =
            Snapshot::properties(&self.0, target, &mut services, catalog.wall_time()?, true);
        let view = View {
            snapshot,
            state: settings(&services)?,
        };
        Some((
            Readings::Available {
                services,
                lights: vec![],
                truncated: false,
                omitted: 0,
                batch_failed: false,
                unavailable_actions: action_count(&self.0.record.data.spec),
                verify_spec: false,
            },
            view,
        ))
    }
}

// Compare the settings that a change can depend on. Ambient temperature
// or a diagnostic counter changing between reads should not block a fan.
type Settings = HashMap<(u32, u32), Value>;

fn settings(services: &[ReadingService]) -> Option<Settings> {
    let mut state = HashMap::new();
    for service in services {
        for row in &service.properties {
            if matches!(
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
            ) {
                continue;
            }
            let ReadingState::Value { value, .. } = &row.state else {
                return None;
            };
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
    state: Settings,
}

impl View {
    pub fn current(&self, catalog: &Catalog<impl Store>, target: &ReadTarget) -> bool {
        self.snapshot.fresh(catalog)
            && self
                .snapshot
                .selection()
                .is_some_and(|s| s.local_eligible(catalog, target))
    }

    pub fn unchanged(&self, services: &[ReadingService]) -> bool {
        settings(services).as_ref() == Some(&self.state)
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
        let selection = self.snapshot.selection().ok_or(Stale)?;
        let domain = policy::domain(
            &selection.record.data.spec,
            &change.target,
            change.siid,
            change.piid,
        )
        .ok_or(Stale)?
        .domain;
        if self.state.get(&(change.siid, change.piid)) != Some(&grant.reported) {
            return Err(Stale);
        }
        if !domain.contains(&change.value) || grant.reported == change.value {
            return Err(Invalid);
        }
        Ok(Plan(selection))
    }
}
