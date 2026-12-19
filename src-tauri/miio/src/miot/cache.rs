//! A bounded set of independently refreshed records. Only public data lives
//! here. Never key by a device, account or session.
use super::{Failure, Lookup, Published, Record, Release, Unavailable};
use std::{
    future::Future,
    sync::{Arc, Mutex, Weak},
};
use tokio::sync::OnceCell;

const BACKOFF: u64 = 60;

#[derive(Default)]
pub(super) struct SpecEntry {
    pub record: Entry<Record<Published>>,
    // A pin can still select this exact release when a newer version
    // becomes the default. The last pinned reader drops its handle on
    // cancellation, just as it does on normal completion.
    pub pins: Arc<()>,
}

#[derive(Default)]
pub(super) struct Specs<const N: usize>(Mutex<Vec<(Release, Arc<SpecEntry>)>>);

impl<const N: usize> Specs<N> {
    pub fn entry(&self, release: &Release) -> Result<Arc<SpecEntry>, Unavailable> {
        let mut entries = self.0.lock().unwrap();
        if let Some((_, entry)) = entries.iter().find(|(key, _)| key == release) {
            return Ok(entry.clone());
        }
        // Don't reuse a superseded revision or join its in-flight request.
        // Keep active entries counted against the limit until their last waiter leaves.
        entries.retain(|(key, entry)| {
            key.model != release.model || key.urn != release.urn || Arc::strong_count(entry) > 1
        });
        if entries.len() == N {
            let oldest = entries
                .iter()
                .position(|(_, entry)| Arc::strong_count(entry) == 1)
                .ok_or(Unavailable)?;
            entries.remove(oldest);
        }
        let entry = Arc::new(SpecEntry::default());
        entries.push((release.clone(), entry.clone()));
        Ok(entry)
    }

    // Active entries still count against the limit, but lose their record.
    pub fn clear(&self) {
        self.0.lock().unwrap().retain(|(_, entry)| {
            entry.record.clear();
            Arc::strong_count(entry) > 1
        });
    }
}

pub(super) struct Entry<T> {
    loaded: OnceCell<()>,
    state: Mutex<State<T>>,
}

impl<T> Default for Entry<T> {
    fn default() -> Self {
        Self {
            loaded: OnceCell::new(),
            state: Mutex::new(State {
                value: None,
                retry: Retry::None,
                pending: Retry::None,
                prepare_only: false,
                failed_at: None,
                failure: None,
                flight: Weak::new(),
            }),
        }
    }
}

type Attempt<T> = OnceCell<Result<(Arc<T>, bool), Unavailable>>;

// The strictest waiter determines the effect of a failed shared request.
// A status retry suspends grants but can retain a fresh read-only view.
// An explicit inspection refresh invalidates even that fallback.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Retry {
    None,
    Verify,
    Refresh,
    // Failed validation remains binding even if a later retry hits an outage.
    Invalidate,
}

struct State<T> {
    value: Option<Arc<T>>,
    retry: Retry,
    pending: Retry,
    prepare_only: bool,
    failed_at: Option<u64>,
    failure: Option<Failure>,
    flight: Weak<Attempt<T>>,
}

impl<T> State<Record<T>> {
    fn on_failure(&self, error: Failure) -> Retry {
        // A malformed response or 404 must survive a subsequent outage,
        // including across restarts. An unrelated automatic registry miss
        // does not invalidate healthy models.
        if matches!(error, Failure::Transient)
            && (self.pending != Retry::None || self.value.as_ref().is_some_and(|v| !v.verified))
        {
            return Retry::Invalidate;
        }
        self.pending
    }
}

impl<T> Entry<T> {
    pub async fn initialize(&self, read: impl Future<Output = Option<T>>) {
        self.loaded
            .get_or_init(|| async {
                let value = read.await;
                self.state.lock().unwrap().value = value.map(Arc::new);
            })
            .await;
    }

    // Without a value there is no fallback left to guard, so the retry state
    // goes too. A request already in flight can still supply a new value.
    pub fn clear(&self) {
        let mut state = self.state.lock().unwrap();
        state.value = None;
        state.retry = Retry::None;
        state.failed_at = None;
        state.failure = None;
    }

    pub fn current(&self) -> Option<Arc<T>> {
        self.state.lock().unwrap().value.clone()
    }

    pub fn is_current(&self, value: &Arc<T>) -> bool {
        self.current().is_some_and(|v| Arc::ptr_eq(&v, value))
    }

    // A malformed response or a permanent HTTP error is not evidence
    // of a temporary outage. Keep that distinction during backoff.
    pub fn failure(&self) -> Option<Failure> {
        self.state.lock().unwrap().failure
    }

    pub fn ready(&self) -> Option<Arc<T>> {
        self.ready_for(false)
    }

    pub fn ready_for(&self, read_only: bool) -> Option<Arc<T>> {
        let state = self.state.lock().unwrap();
        if state.flight.upgrade().is_some()
            || state.retry >= Retry::Refresh
            || (state.retry == Retry::Verify && !read_only)
        {
            return None;
        }
        state.value.clone()
    }
}

// A registry outage suspends cloud grants. It provides no new evidence
// against an already verified LAN mapping. Never relax a spec check.
#[cfg(not(target_arch = "wasm32"))]
impl Entry<Record<super::Index>> {
    pub fn local_registry(&self, fallback: bool) -> Option<Arc<Record<super::Index>>> {
        let state = self.state.lock().unwrap();
        if state.flight.upgrade().is_some()
            || state.retry == Retry::Invalidate
            || ((fallback || state.retry != Retry::None)
                && !matches!(state.failure, Some(Failure::Outage)))
        {
            return None;
        }
        state.value.clone()
    }
}

impl<T> Entry<Record<T>> {
    pub fn invalidates(&self, error: Failure) -> bool {
        self.state.lock().unwrap().on_failure(error) >= Retry::Refresh
    }

    // Share a single refresh, including failures. A cancelled initializer
    // leaves the OnceCell available for another waiter and the old value intact.
    pub async fn get(
        &self,
        mode: Lookup,
        now: impl Fn() -> u64,
        reuse: impl FnOnce(&Record<T>, bool) -> bool,
        load: impl Future<Output = Result<Record<T>, Failure>>,
    ) -> Result<(Arc<Record<T>>, bool), Unavailable> {
        let flight = {
            let mut state = self.state.lock().unwrap();
            let policy = match mode {
                Lookup::Refresh => Retry::Refresh,
                Lookup::RetryControls | Lookup::RetryLocal => Retry::Verify,
                _ => Retry::None,
            };
            let force = policy != Retry::None;
            let retry = state.retry != Retry::None;
            if let Some(active) = state.flight.upgrade() {
                state.pending = state.pending.max(policy);
                state.prepare_only &= mode == Lookup::Prepare;
                active
            } else {
                if let Some(value) = &state.value {
                    // A LAN-only retry may just need to reconnect to the device.
                    // Reuse a verified exact mapping, bypass backoff otherwise.
                    if (!force || mode == Lookup::RetryLocal) && reuse(value, retry) {
                        return Ok((value.clone(), retry));
                    }
                }
                if !force
                    && (mode == Lookup::Prepare || !state.prepare_only)
                    && state
                        .failed_at
                        .is_some_and(|at| now().checked_sub(at).is_some_and(|age| age < BACKOFF))
                {
                    return state.value.clone().map(|v| (v, true)).ok_or(Unavailable);
                }
                state.pending = state.retry.max(policy);
                state.prepare_only = mode == Lookup::Prepare;
                let next = Arc::new(OnceCell::new());
                state.flight = Arc::downgrade(&next);
                next
            }
        };
        flight
            .get_or_init(|| async {
                let result = load.await.map(Arc::new);
                let mut state = self.state.lock().unwrap();
                state.flight = Weak::new();
                state.failure = match result {
                    Err(Failure::Superseded) | Ok(_) => None,
                    Err(reason) => Some(reason),
                };
                // Preparation alone must not delay the first real lookup.
                // Once a card joins, that lookup has already happened.
                state.failed_at = state.failure.map(|_| now());
                match result {
                    Ok(value) => {
                        state.retry = Retry::None;
                        state.value = Some(value.clone());
                        Ok((value, false))
                    }
                    Err(Failure::Invalid) => {
                        state.value = None;
                        Err(Unavailable)
                    }
                    Err(Failure::Superseded) => Err(Unavailable),
                    Err(error @ (Failure::Transient | Failure::Outage)) => {
                        state.retry = state.on_failure(error);
                        state.value.clone().map(|v| (v, true)).ok_or(Unavailable)
                    }
                }
            })
            .await
            .clone()
    }
}

#[cfg(all(test, not(target_arch = "wasm32")))]
mod tests {
    use super::*;
    use std::{future::ready, time::Duration};

    #[tokio::test]
    async fn bound_in_flight_loads_and_evict_completed_entries() {
        let cache = Specs::<1>::default();
        let release = |version| {
            serde_json::from_value::<Release>(serde_json::json!({
                "model": "dummy.light.demo", "version": version,
                "type": format!("urn:miot-spec-v2:device:light:0000A001:dummy-demo:{version}")
            }))
            .unwrap()
        };
        let first = cache.entry(&release(1)).unwrap();
        assert!(cache.entry(&release(2)).is_err());
        let evicted = Arc::downgrade(&first);
        drop(first);
        assert!(cache.entry(&release(2)).is_ok());
        assert!(evicted.upgrade().is_none());
    }

    fn record(data: i32) -> Record<i32> {
        Record {
            verified: true,
            format: super::super::FORMAT,
            fetched_at: 1,
            retry: false,
            data,
        }
    }

    #[tokio::test(start_paused = true)]
    async fn dropping_the_initializer_hands_loading_to_a_waiter() {
        let entry = Entry::<Record<i32>>::default();
        entry.initialize(ready(Some(record(1)))).await;
        let mut waiter = std::pin::pin!(entry.get(Lookup::Controls, || 0, |_, _| false, async {
            Ok(record(2))
        }));
        tokio::select! {
            biased;
            _ = entry.get(Lookup::Controls, || 0, |_, _| false, std::future::pending()) => panic!("initializer completed"),
            _ = &mut waiter => panic!("waiter did not wait"),
            _ = ready(()) => {}
        }
        assert_eq!(entry.current().unwrap().data, 1);
        let (value, stale) = tokio::time::timeout(Duration::from_secs(1), waiter)
            .await
            .unwrap()
            .unwrap();
        assert!(!stale);
        assert_eq!(value.data, 2);
        assert_eq!(entry.current().unwrap().data, 2);
    }

    #[tokio::test]
    async fn share_a_failed_attempt_but_allow_a_fresh_retry() {
        let entry = Entry::<Record<i32>>::default();
        let (first, waiter) = tokio::join!(
            biased;
            entry.get(Lookup::Controls, || 0, |_, _| true, async {
                tokio::task::yield_now().await;
                Err(Failure::Transient)
            }),
            entry.get(Lookup::Controls, || 0, |_, _| true, async {panic!("repeated request")})
        );
        assert!(first.is_err() && waiter.is_err());
        assert!(entry
            .get(Lookup::Refresh, || 0, |_, _| true, async { Ok(record(1)) })
            .await
            .is_ok());
    }
}
