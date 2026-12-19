//! One short, authenticated miIO exchange per read or change. A public hello
//! supplies the device clock only. A setter always requires a fresh signed
//! status on that same socket, even when the last read just succeeded.
#[cfg(test)]
pub mod fake;
mod net;
mod packet;
mod policy;
mod store;
#[cfg(test)]
mod tests;
mod wire;

use miio::miot::{Check, Control, LightField, LightReading, ReadingState, Readings, WriteResult};
use miio::LocalBulb;
pub use net::{Network, System};
use packet::{Codec, Reply};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, VecDeque},
    net::Ipv4Addr,
    path::PathBuf,
    sync::{Arc, Mutex, MutexGuard},
    time::{Duration, SystemTime},
};
use tokio::{
    sync::OwnedMutexGuard,
    time::{timeout, Instant},
};
use uuid::Uuid;
use wire::{Mode, State, PROPS};
const LIFETIME: Duration = Duration::from_secs(5 * 60);
const WAIT: Duration = Duration::from_millis(850);
const RETRY: Duration = Duration::from_secs(10);

#[derive(PartialEq)]
pub struct Access {
    epoch: u64,
    revision: u64,
    did: u32,
    ip: Ipv4Addr,
    token: [u8; 16],
}

struct Peer {
    socket: Box<dyn net::Datagram>,
    codec: Codec,
    stamp: u32,
    started: Stamp,
}

impl Peer {
    async fn open(net: &dyn Network, access: &Access) -> Option<Self> {
        let socket = net.open(access.ip)?;
        if !socket.send(&packet::HELLO) {
            return None;
        }
        let hello = timeout(WAIT, socket.receive()).await.ok()??;
        if hello.len() != 32 {
            return None;
        }
        let stamp = packet::header(&hello, access.did)?;
        Some(Self {
            socket,
            codec: Codec::new(access.did, access.token),
            stamp,
            started: Stamp::now(),
        })
    }
    async fn call(
        &self,
        method: &str,
        params: &Value,
        current: impl FnOnce() -> bool,
    ) -> Result<Reply, WriteResult> {
        let elapsed = self.started.age();
        if elapsed > Duration::from_secs(5) || !self.socket.current() {
            return Err(WriteResult::Unsent);
        }
        let id = (Uuid::new_v4().as_u128() % 0x7fff_ffff) as u32 + 1;
        let stamp = self
            .stamp
            .checked_add(elapsed.as_secs() as u32 + 1)
            .ok_or(WriteResult::Unsent)?;
        let request = self.codec.request(id, stamp, method, params);
        if !current() {
            return Err(WriteResult::Stale);
        }
        if !self.socket.send(&request) {
            return Err(WriteResult::Unsent);
        }
        // Once handed to the kernel, even a timeout is an uncertain delivery.
        let data = timeout(WAIT, self.socket.receive())
            .await
            .ok()
            .flatten()
            .ok_or(WriteResult::Unknown)?;
        if self.started.age() > Duration::from_secs(5) {
            return Err(WriteResult::Unknown);
        }
        self.codec
            .decode(&data, id, stamp)
            .ok_or(WriteResult::Unknown)
    }
    async fn read(&self, current: impl FnOnce() -> bool) -> Option<State> {
        let Reply::Ok(values) = self.call("get_prop", &json!(PROPS), current).await.ok()? else {
            return None;
        };
        State::full(&values)
    }
}

struct Stamp(Instant, SystemTime);
impl Stamp {
    fn now() -> Self {
        Self(Instant::now(), SystemTime::now())
    }
    fn age(&self) -> Duration {
        self.0
            .elapsed()
            .max(self.1.elapsed().unwrap_or(Duration::MAX))
    }
}
struct View {
    revision: u64,
    state: State,
    tickets: HashMap<LightField, String>,
    issued: Stamp,
}
#[derive(Default)]
struct Shared {
    epoch: u64,
    only: bool,
    modes: u64,
    views: HashMap<u32, View>,
    retry: HashMap<u32, Instant>,
    sent: HashMap<u32, VecDeque<Instant>>,
}
impl Shared {
    fn retire(&mut self) {
        self.epoch += 1;
        self.views.clear();
        self.retry.clear();
        self.sent.clear();
    }
    // Bound status traffic while keeping capacity for interactive changes.
    fn spend(&mut self, did: u32, count: usize) -> bool {
        let times = self.sent.entry(did).or_default();
        while times
            .front()
            .is_some_and(|t| t.elapsed() >= Duration::from_secs(60))
        {
            times.pop_front();
        }
        let limit = if count == 1 { 24 } else { 54 };
        if times.len() + count > limit {
            return false;
        }
        times.extend(std::iter::repeat_n(Instant::now(), count));
        true
    }
}
fn value(state: &State, field: LightField) -> Option<Value> {
    match field {
        LightField::Power => state.power.map(Value::from),
        LightField::Brightness => state.bright.map(Value::from),
        LightField::Temperature => state.ct.map(Value::from),
        LightField::Rgb => state.rgb.map(Value::from),
        _ => None,
    }
}

/// A remembered color or warmth the light does not currently show.
fn inactive(state: &State, field: LightField) -> bool {
    let shown = match field {
        LightField::Rgb => Mode::Rgb,
        LightField::Temperature => Mode::White,
        _ => return false,
    };
    state.mode.is_some_and(|mode| mode != shown)
}

fn shows(state: &State, field: LightField, wanted: &Value) -> bool {
    value(state, field).as_ref() == Some(wanted) && !inactive(state, field)
}

fn reading(state: &State, field: LightField) -> ReadingState {
    value(state, field).map_or(ReadingState::Unavailable, |value| ReadingState::Value {
        value,
        choice: None,
    })
}

pub struct Hub {
    network: Arc<dyn Network>,
    dir: Option<PathBuf>,
    shared: Mutex<Shared>,
    devices: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
}
impl Hub {
    pub fn new(network: Arc<dyn Network>, dir: Option<PathBuf>) -> Self {
        // An unresolved directory cannot confirm that the marker is absent.
        let only = dir.as_deref().is_none_or(store::lan_only);
        Self {
            network,
            dir,
            shared: Mutex::new(Shared {
                only,
                ..Shared::default()
            }),
            devices: Mutex::default(),
        }
    }
    fn shared(&self) -> MutexGuard<'_, Shared> {
        self.shared.lock().unwrap()
    }

    /// One change at a time per device, whichever route it takes.
    pub fn exclusive(&self, did: &str) -> Option<OwnedMutexGuard<()>> {
        let mut devices = self.devices.lock().unwrap();
        devices.retain(|_, lock| Arc::strong_count(lock) > 1);
        let lock = devices.entry(did.to_owned()).or_default().clone();
        lock.try_lock_owned().ok()
    }

    pub fn access(&self, bulb: LocalBulb) -> Option<Access> {
        let did = bulb.did.parse::<u32>().ok()?;
        if did == 0 || did == u32::MAX || did.to_string() != bulb.did {
            return None;
        }
        Some(Access {
            epoch: self.shared().epoch,
            revision: bulb.revision,
            did,
            ip: policy::address(&bulb.ip)?,
            token: packet::token(&bulb.token)?,
        })
    }
    pub fn retire(&self) {
        self.shared().retire();
    }

    /// Permission to reach a device through the cloud. It ends as soon as it
    /// differs from the present one.
    pub fn cloud_route(&self) -> Option<u64> {
        let shared = self.shared();
        (!shared.only).then_some(shared.modes)
    }

    pub fn only(&self) -> bool {
        self.shared().only
    }

    /// Apply the choice at once and end all work begun under the other one.
    /// False means it could not be saved for the next start.
    pub fn set_only(&self, only: bool) -> bool {
        let mut shared = self.shared();
        if shared.only != only {
            shared.only = only;
            shared.modes += 1;
            shared.retire();
        }
        let dir = self.dir.as_deref();
        dir.is_some_and(|dir| store::save_lan_only(dir, only).is_ok())
    }

    pub async fn read(
        &self,
        a: &Access,
        refresh: bool,
        current: impl Fn() -> bool,
    ) -> Option<Readings> {
        {
            let mut shared = self.shared();
            if shared.epoch != a.epoch {
                return None;
            }
            shared.views.remove(&a.did);
            if !refresh
                && shared
                    .retry
                    .get(&a.did)
                    .is_some_and(|until| Instant::now() < *until)
            {
                return None;
            }
            if !shared.spend(a.did, 1) {
                return None;
            }
        }
        let state = match Peer::open(self.network.as_ref(), a).await {
            Some(p) => p.read(current).await,
            None => None,
        };
        match state {
            Some(state) => self.publish(a, state),
            None => {
                self.failed(a);
                None
            }
        }
    }
    fn failed(&self, a: &Access) {
        let mut shared = self.shared();
        if shared.epoch == a.epoch {
            shared.retry.insert(a.did, Instant::now() + RETRY);
        }
    }
    fn publish(&self, a: &Access, state: State) -> Option<Readings> {
        let mut shared = self.shared();
        if shared.epoch != a.epoch {
            return None;
        }
        shared.retry.remove(&a.did);
        let mut tickets = HashMap::new();
        let lights = policy::FIELDS
            .into_iter()
            .filter_map(|field| {
                let mut control = None;
                // Never turn the light on as a side effect of an adjustment.
                let usable = field == LightField::Power || state.power == Some(true);
                if usable && value(&state, field).is_some() {
                    let ticket = format!("local-{}", Uuid::new_v4());
                    tickets.insert(field, ticket.clone());
                    let domain = policy::domain(field)?;
                    control = Some(Control { ticket, domain });
                }
                Some(LightReading {
                    field,
                    state: reading(&state, field),
                    control,
                    inactive: inactive(&state, field),
                })
            })
            .collect();
        let view = View {
            revision: a.revision,
            state,
            tickets,
            issued: Stamp::now(),
        };
        shared.views.insert(a.did, view);
        Some(Readings::Available {
            services: vec![],
            lights,
            truncated: false,
            verify_spec: false,
        })
    }

    /// The ticket decides the route. It can never name a cloud grant.
    pub fn issued(ticket: &str) -> bool {
        ticket.starts_with("local-")
    }

    pub async fn write(
        &self,
        a: &Access,
        field: LightField,
        ticket: &str,
        wanted: &Value,
        current: impl Fn() -> bool,
    ) -> (WriteResult, Option<Readings>) {
        use WriteResult::*;
        let Some((method, params)) = policy::command(field, wanted) else {
            return (Invalid, None);
        };
        let previous = {
            let mut shared = self.shared();
            let Some(view) = shared.views.get(&a.did) else {
                return (Stale, None);
            };
            if shared.epoch != a.epoch
                || view.revision != a.revision
                || view.issued.age() >= LIFETIME
                || view.tickets.get(&field).is_none_or(|t| t != ticket)
            {
                return (Stale, None);
            }
            if shows(&view.state, field, wanted) {
                return (Invalid, None);
            }
            let view = shared.views.remove(&a.did).unwrap();
            if !shared.spend(a.did, 3) {
                return (Busy, None);
            }
            view
        };
        let Some(peer) = Peer::open(self.network.as_ref(), a).await else {
            self.failed(a);
            return (Unsent, None);
        };
        let Some(fresh) = peer.read(&current).await else {
            self.failed(a);
            return (Unsent, None);
        };
        if fresh.power != previous.state.power
            || value(&fresh, field) != value(&previous.state, field)
            || inactive(&fresh, field) != inactive(&previous.state, field)
        {
            return (Stale, None);
        }
        let valid = || previous.issued.age() < LIFETIME && current();
        match peer.call(method, &params, valid).await {
            Ok(Reply::Ok(v)) if v == ["ok"] => (),
            Ok(Reply::Rejected) => return (Rejected, None),
            Err(Unsent) => {
                self.failed(a);
                return (Unsent, None);
            }
            Err(Stale) => return (Stale, None),
            _ => return (Unknown, None),
        }
        let mut check = Check::Unavailable;
        let mut readings = None;
        if current() {
            if let Some(s) = peer.read(&current).await.filter(|_| current()) {
                readings = self.publish(a, s);
                if readings.is_some() && value(&s, field).is_some() {
                    let state = reading(&s, field);
                    check = if shows(&s, field, wanted) {
                        Check::Matched {
                            state,
                            ticket: None,
                        }
                    } else {
                        Check::Different { state }
                    };
                }
            }
        }
        (
            Acknowledged {
                pending: false,
                check,
            },
            readings,
        )
    }
}
