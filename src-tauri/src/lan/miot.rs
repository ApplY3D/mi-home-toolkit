//! MIoT property arrays travel in the same authenticated envelope as the
//! classic bulb commands. The catalog owns the request and response schema.
use super::*;
use miio::miot::{
    local::{Plan, Rows},
    Catalog, Change, ReadTarget, ReadingService, Store,
};

pub(super) struct Published {
    revision: u64,
    interface: if_addrs::Interface,
    view: miio::miot::local::View,
}

pub(super) struct Verified {
    revision: u64,
    issued: Mutex<Stamp>,
    interface: if_addrs::Interface,
    check: Option<Plan>,
}

impl Shared {
    pub(super) fn verify(&mut self, a: &Access, peer: &Peer, check: Option<Plan>) {
        self.verified.insert(
            a.did,
            Arc::new(Verified {
                revision: a.revision,
                issued: Mutex::new(Stamp::now()),
                interface: peer.socket.interface(),
                check,
            }),
        );
    }
}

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
    /// The user selects the raw payload. Authenticate the current peer on
    /// this socket with a separate, known status read before dispatch.
    pub async fn raw(
        &self,
        a: &Access,
        target: &ReadTarget,
        catalog: &Catalog<impl Store>,
        method: &str,
        params: &Value,
        current: impl Fn() -> bool,
    ) -> Result<Value, WriteResult> {
        use WriteResult::*;
        let verified = self.shared().verified.get(&a.did).cloned().ok_or(Unsent)?;
        let valid = || {
            current()
                && verified.revision == a.revision
                && verified.issued.lock().unwrap().age() < LIFETIME
                && verified
                    .check
                    .as_ref()
                    .is_none_or(|plan| plan.current(catalog, target))
        };
        if !valid() || target.legacy_light() != verified.check.is_none() {
            return Err(Unsent);
        }
        let socket = self.network.open(a.ip).ok_or(Unsent)?;
        if socket.interface() != verified.interface || !socket.current() {
            return Err(Unsent);
        }
        let protocol = if verified.check.is_some() {
            Protocol::Miot
        } else {
            Protocol::Classic
        };
        let peer = Peer::hello(socket, a, protocol).await.ok_or(Unsent)?;
        let authenticated = match &verified.check {
            None => peer.read(&valid).await.is_some(),
            Some(plan) => peer.properties(plan, target, &valid).await.is_some(),
        };
        if !authenticated || !valid() || !peer.socket.current() {
            return Err(Unsent);
        }
        // The separate status read reauthenticated this exact endpoint.
        // Extend only its route proof, never a property ticket or spec.
        *verified.issued.lock().unwrap() = Stamp::now();
        match peer.call::<Value>(method, params, valid).await? {
            Reply::Ok(value) if peer.socket.current() && current() => Ok(value),
            Reply::Rejected => Err(Rejected),
            _ => Err(Unknown),
        }
    }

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
        let Some(peer) = Peer::open(self.network.as_ref(), a, Protocol::Miot).await else {
            self.failed(a);
            return Err(Local::Standby);
        };
        let Some(rows) = peer.properties(plan, target, valid).await else {
            self.failed(a);
            return Err(Local::Standby);
        };
        if !valid() {
            return Err(Local::Standby);
        }
        self.publish_properties(a, target, catalog, plan, rows, &peer)
            .ok_or(Local::Standby)
    }

    fn publish_properties(
        &self,
        a: &Access,
        target: &ReadTarget,
        catalog: &Catalog<impl Store>,
        plan: &Plan,
        rows: Vec<ReadingService>,
        peer: &Peer,
    ) -> Option<Readings> {
        let (readings, view) = plan.issue(catalog, target, rows)?;
        let check = view.raw_check(catalog);
        let mut shared = self.shared();
        if shared.epoch != a.epoch {
            return None;
        }
        shared.retry.remove(&a.did);
        if let Some(check) = check {
            shared.verify(a, peer, Some(check));
        } else {
            shared.verified.remove(&a.did);
        }
        shared.properties.insert(
            a.did,
            Published {
                revision: a.revision,
                interface: peer.socket.interface(),
                view,
            },
        );
        Some(readings)
    }

    // The caller holds the per-device lock. Only the last authenticated
    // report can select keys and the interface for this one read.
    pub async fn read_omitted(
        &self,
        a: &Access,
        target: &ReadTarget,
        catalog: &Catalog<impl Store>,
        page: usize,
        current: impl Fn() -> bool,
    ) -> Option<Vec<ReadingService>> {
        let (batch, interface) = {
            let shared = self.shared();
            let shown = shared.properties.get(&a.did)?;
            if !shared.only || shared.epoch != a.epoch || shown.revision != a.revision {
                return None;
            }
            (
                shown.view.omitted(catalog, target, page)?,
                shown.interface.clone(),
            )
        };
        let valid = || {
            current()
                && self
                    .shared()
                    .properties
                    .get(&a.did)
                    .is_some_and(|shown| shown.view.current(catalog, target))
        };
        let socket = self.network.open(a.ip)?;
        if socket.interface() != interface || !socket.current() || !valid() {
            return None;
        }
        let peer = Peer::hello(socket, a, Protocol::Miot).await?;
        let Reply::Ok(rows) = peer
            .call::<Rows>("get_properties", &batch.request(), valid)
            .await
            .ok()?
        else {
            return None;
        };
        if !peer.socket.current() || !valid() {
            return None;
        }
        batch.decode(rows)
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
            let Some(Published { revision, view, .. }) = shared.properties.get(&a.did) else {
                return (Stale, None);
            };
            if shared.epoch != a.epoch || *revision != a.revision {
                return (Stale, None);
            }
            let plan = match view.validate(catalog, change) {
                Ok(plan) => plan,
                Err(result) => return (result, None),
            };
            (plan, shared.properties.remove(&a.did).unwrap().view)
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
            rows.and_then(|rows| self.publish_properties(a, target, catalog, &plan, rows, &peer))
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
