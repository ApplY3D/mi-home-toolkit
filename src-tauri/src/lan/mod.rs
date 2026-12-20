//! One short, authenticated miIO exchange per read or change. A public hello
//! supplies the device clock only. A setter always requires a fresh signed
//! status on that same socket, even when the last read just succeeded.
#[cfg(test)]
pub mod fake;
mod miot;
mod net;
mod packet;
mod policy;
mod store;
#[cfg(test)]
mod tests;
mod wire;

use miio::miot::{Check, Control, LightField, LightReading, ReadingState, Readings, WriteResult};
use miio::LocalDevice;
pub use net::{Network, System};
use packet::{Codec, Reply};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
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
// The receive timeout bounds one reply. All calls after hello share a
// five-second window, including preflight and readback.
// See [limits](../../../docs/limits.md#lan-reads).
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

#[derive(Clone, Copy)]
enum Protocol {
    Classic,
    Miot,
}

struct Peer {
    protocol: Protocol,
    socket: Box<dyn net::Datagram>,
    codec: Codec,
    stamp: u32,
    started: Stamp,
}

impl Peer {
    async fn open(net: &dyn Network, access: &Access, protocol: Protocol) -> Option<Self> {
        let socket = net.open(access.ip)?;
        Self::hello(socket, access, protocol).await
    }

    async fn hello(
        socket: Box<dyn net::Datagram>,
        access: &Access,
        protocol: Protocol,
    ) -> Option<Self> {
        if !socket.send(&packet::HELLO) {
            return None;
        }
        let hello = timeout(WAIT, socket.receive()).await.ok()??;
        if hello.len() != 32 || (matches!(protocol, Protocol::Miot) && hello[4..8] != [0; 4]) {
            return None;
        }
        let stamp = packet::header(&hello, access.did)?;
        Some(Self {
            protocol,
            socket,
            codec: Codec::new(access.did, access.token),
            stamp,
            started: Stamp::now(),
        })
    }
    async fn call<T: serde::de::DeserializeOwned>(
        &self,
        method: &str,
        params: &Value,
        current: impl FnOnce() -> bool,
    ) -> Result<Reply<T>, WriteResult> {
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
        if request.len() > 2048 {
            return Err(WriteResult::Invalid);
        }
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
        // MIoT includes the high word of its 64-bit DID. Classic bulbs
        // use those four bytes as a reserved field.
        if self.started.age() > Duration::from_secs(5)
            || (matches!(self.protocol, Protocol::Miot) && data.get(4..8) != Some(&[0; 4][..]))
        {
            return Err(WriteResult::Unknown);
        }
        self.codec
            .decode(&data, id, stamp)
            .ok_or(WriteResult::Unknown)
    }
    async fn read(&self, current: impl FnOnce() -> bool) -> Option<State> {
        let Reply::Ok(values) = self
            .call::<Vec<String>>("get_prop", &json!(PROPS), current)
            .await
            .ok()?
        else {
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
    properties: HashMap<u32, miot::Published>,
    retry: HashMap<u32, Instant>,
    // A status refresh retires grants before awaiting a reply. Keep the prior
    // interface and read-only identity check available if Raw interrupts it.
    verified: HashMap<u32, Arc<miot::Verified>>,
}
impl Shared {
    fn retire(&mut self) {
        self.epoch += 1;
        self.views.clear();
        self.verified.clear();
        self.properties.clear();
        self.retry.clear();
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

#[derive(serde::Serialize)]
pub enum Local {
    Active,
    /// Attempted a local connection, but got no verified report.
    Standby,
    Cooldown,
    Skipped(miio::miot::local::Skip),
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

    pub fn access(&self, device: LocalDevice) -> Access {
        Access {
            epoch: self.shared().epoch,
            revision: device.revision,
            did: device.did,
            ip: device.ip,
            token: device.token,
        }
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

    pub fn forget(&self, did: &str) {
        if let Ok(key) = did.parse::<u32>() {
            self.shared().verified.remove(&key);
        }
        self.revoke(did);
    }

    pub fn revoke(&self, did: &str) {
        if let Ok(did) = did.parse::<u32>() {
            let mut shared = self.shared();
            shared.views.remove(&did);
            shared.properties.remove(&did);
        }
    }

    fn begin_read(&self, a: &Access, refresh: bool) -> bool {
        let mut shared = self.shared();
        if shared.epoch != a.epoch {
            return false;
        }
        shared.views.remove(&a.did);
        shared.properties.remove(&a.did);
        refresh
            || shared
                .retry
                .get(&a.did)
                .is_none_or(|until| Instant::now() >= *until)
    }

    pub async fn read(
        &self,
        a: &Access,
        refresh: bool,
        current: impl Fn() -> bool,
    ) -> Result<Readings, Local> {
        if !self.begin_read(a, refresh) {
            return Err(Local::Cooldown);
        }
        let peer = Peer::open(self.network.as_ref(), a, Protocol::Classic).await;
        let state = match &peer {
            Some(p) => p.read(current).await,
            None => None,
        };
        match (peer, state) {
            (Some(peer), Some(state)) => self.publish(a, state, &peer).ok_or(Local::Standby),
            _ => {
                self.failed(a);
                Err(Local::Standby)
            }
        }
    }
    fn failed(&self, a: &Access) {
        let mut shared = self.shared();
        if shared.epoch == a.epoch {
            shared.verified.remove(&a.did);
            shared.retry.insert(a.did, Instant::now() + RETRY);
        }
    }
    fn publish(&self, a: &Access, state: State, peer: &Peer) -> Option<Readings> {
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
                    control = Some(Control {
                        ticket,
                        domain,
                        setting: false,
                        vendor: false,
                    });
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
        shared.verify(a, peer, None);
        shared.views.insert(a.did, view);
        Some(Readings::Available {
            services: vec![],
            lights,
            truncated: false,
            omitted: 0,
            omitted_text: 0,
            batch_failed: false,
            unavailable_actions: 0,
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
            shared.views.remove(&a.did).unwrap()
        };
        let Some(peer) = Peer::open(self.network.as_ref(), a, Protocol::Classic).await else {
            self.failed(a);
            return (Unsent, None);
        };
        let Some(fresh) = peer.read(&current).await else {
            self.failed(a);
            return (Unsent, None);
        };
        // A request for the stored value recalls the opposite mode. Mode 3
        // also marks it inactive, but cannot authorize either shortcut.
        if value(&previous.state, field).as_ref() == Some(wanted) {
            let expected = match field {
                LightField::Rgb => Mode::White,
                LightField::Temperature => Mode::Rgb,
                _ => return (Invalid, None),
            };
            if previous.state.mode != Some(expected) || fresh.mode != Some(expected) {
                return (Stale, None);
            }
        }
        if fresh.power != previous.state.power
            || value(&fresh, field) != value(&previous.state, field)
            || inactive(&fresh, field) != inactive(&previous.state, field)
        {
            return (Stale, None);
        }
        let valid = || previous.issued.age() < LIFETIME && current();
        match peer.call::<Vec<String>>(method, &params, valid).await {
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
                readings = self.publish(a, s, &peer);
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
