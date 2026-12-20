//! MIoT property arrays travel in the same authenticated envelope as the
//! classic bulb commands. The catalog owns the request and response schema.
use super::*;
use miio::miot::{
    local::{Plan, Rows},
    Catalog, Change, ReadTarget, ReadingService, Store,
};

impl Peer {
    async fn properties(
        &self,
        plan: &Plan,
        target: &ReadTarget,
        current: impl Fn() -> bool,
    ) -> Option<Vec<ReadingService>> {
        let mut replies = vec![];
        for batch in plan.batches(target) {
            let Ok(Reply::Ok(rows)) = self.call::<Rows>("get_properties", &batch, &current).await
            else {
                // Only an initial LAN-only read may display an answered prefix.
                break;
            };
            replies.push(rows);
        }
        plan.decode(target, replies)
    }
}

impl Hub {
    pub async fn read_properties(
        &self,
        a: &Access,
        target: &ReadTarget,
        catalog: &Catalog<impl Store>,
        plan: &Plan,
        refresh: bool,
        current: impl Fn() -> bool,
    ) -> Result<Readings, Local> {
        let valid = || current() && plan.current(catalog, target);
        if !self.begin_read(a, refresh) {
            return Err(Local::Cooldown);
        }
        if !valid() {
            return Err(Local::Skipped(miio::miot::local::Skip::Unverified));
        }
        let rows = match Peer::open(self.network.as_ref(), a, Protocol::Miot).await {
            Some(peer) => peer.properties(plan, target, valid).await,
            None => None,
        };
        let Some(rows) = rows else {
            self.failed(a);
            return Err(Local::Standby);
        };
        if !valid() {
            return Err(Local::Standby);
        }
        self.publish_properties(a, target, catalog, plan, rows)
            .ok_or(Local::Standby)
    }

    fn publish_properties(
        &self,
        a: &Access,
        target: &ReadTarget,
        catalog: &Catalog<impl Store>,
        plan: &Plan,
        rows: Vec<ReadingService>,
    ) -> Option<Readings> {
        let (readings, view) = plan.issue(catalog, target, rows)?;
        let mut shared = self.shared();
        if shared.epoch != a.epoch {
            return None;
        }
        shared.retry.remove(&a.did);
        shared.properties.insert(a.did, (a.revision, view));
        Some(readings)
    }

    pub async fn write_property(
        &self,
        a: &Access,
        catalog: &Catalog<impl Store>,
        change: &Change,
        current: impl Fn() -> bool,
    ) -> (WriteResult, Option<Readings>) {
        use WriteResult::*;
        let target = &change.target;
        let (plan, previous) = {
            let mut shared = self.shared();
            let Some((revision, view)) = shared.properties.get(&a.did) else {
                return (Stale, None);
            };
            if shared.epoch != a.epoch || *revision != a.revision {
                return (Stale, None);
            }
            let plan = match view.validate(catalog, change) {
                Ok(plan) => plan,
                Err(result) => return (result, None),
            };
            (plan, shared.properties.remove(&a.did).unwrap().1)
        };
        let valid = || current() && previous.current(catalog, target);
        if !valid() {
            return (Stale, None);
        }
        let Some(peer) = Peer::open(self.network.as_ref(), a, Protocol::Miot).await else {
            self.failed(a);
            return (Unsent, None);
        };
        let Some(fresh) = peer.properties(&plan, target, valid).await else {
            self.failed(a);
            // An incomplete answer may hide a changed dependency. Do not
            // automatically repeat the intent against a cached cloud value.
            return (Stale, None);
        };
        if !previous.unchanged(&fresh, change) {
            return (Stale, None);
        }
        let params =
            json!([{"did":target.did, "siid":change.siid,"piid":change.piid,"value":change.value}]);
        let pending = match peer.call::<Rows>("set_properties", &params, valid).await {
            Ok(Reply::Ok(rows)) if valid() => match rows.acknowledged(change) {
                Ok(pending) => pending,
                Err(result) => return (result, None),
            },
            Err(Unsent) => {
                self.failed(a);
                return (Unsent, None);
            }
            Err(Stale) => return (Stale, None),
            _ => return (Unknown, None),
        };
        // Only a complete readback of a settled change can replace all grants.
        let rows = peer
            .properties(&plan, target, valid)
            .await
            .filter(|_| valid());
        let check = rows
            .as_deref()
            .map_or(Check::Unavailable, |rows| readback(rows, change));
        let view = if !pending && matches!(check, Check::Matched { .. }) {
            rows.and_then(|rows| self.publish_properties(a, target, catalog, &plan, rows))
        } else {
            None
        };
        (Acknowledged { pending, check }, view)
    }
}

fn readback(rows: &[ReadingService], change: &Change) -> Check {
    let Some(row) = rows
        .iter()
        .find(|s| s.siid == change.siid)
        .and_then(|s| s.properties.iter().find(|r| r.piid == change.piid))
    else {
        return Check::Unavailable;
    };
    match &row.state {
        ReadingState::Value { value, .. } if *value == change.value => Check::Matched {
            state: row.state.clone(),
            ticket: None,
        },
        ReadingState::Value { .. } => Check::Different {
            state: row.state.clone(),
        },
        _ => Check::Unavailable,
    }
}
