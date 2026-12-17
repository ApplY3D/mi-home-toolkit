//! A bounded set of independently refreshed records. Only public data lives
//! here. Never key by a device, account or session.
use super::{Failure, Published, Record, Release, Unavailable};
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
                retry: false,
                manual: false,
                failed_at: None,
                flight: Weak::new(),
            }),
        }
    }
}

type Attempt<T> = OnceCell<Result<(Arc<T>, bool), Unavailable>>;

struct State<T> {
    value: Option<Arc<T>>,
    retry: bool,
    manual: bool,
    failed_at: Option<u64>,
    flight: Weak<Attempt<T>>,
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

    pub fn current(&self) -> Option<Arc<T>> {
        self.state.lock().unwrap().value.clone()
    }

    pub fn is_current(&self, value: &Arc<T>) -> bool {
        self.current().is_some_and(|v| Arc::ptr_eq(&v, value))
    }

    pub fn manual(&self) -> bool {
        self.state.lock().unwrap().manual
    }

    // A cloud read must not race a pending refresh or use a fallback.
    pub fn ready(&self) -> Option<Arc<T>> {
        let state = self.state.lock().unwrap();
        if state.retry || state.flight.upgrade().is_some() {
            return None;
        }
        state.value.clone()
    }

    // Share a single refresh, including failures. A cancelled initializer
    // leaves the OnceCell available for another waiter and the old value intact.
    pub async fn get(
        &self,
        manual: bool,
        now: impl Fn() -> u64,
        reuse: impl FnOnce(&T, bool) -> bool,
        load: impl Future<Output = Result<T, Failure>>,
    ) -> Result<(Arc<T>, bool), Unavailable> {
        let flight = {
            let mut state = self.state.lock().unwrap();
            if let Some(active) = state.flight.upgrade() {
                state.manual |= manual;
                active
            } else {
                if let Some(value) = &state.value {
                    if !manual && reuse(value, state.retry) {
                        return Ok((value.clone(), state.retry));
                    }
                }
                if !manual
                    && state
                        .failed_at
                        .is_some_and(|at| now().checked_sub(at).is_some_and(|age| age < BACKOFF))
                {
                    return state.value.clone().map(|v| (v, true)).ok_or(Unavailable);
                }
                state.manual = manual;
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
                state.failed_at = match result {
                    Err(Failure::Transient | Failure::Invalid) => Some(now()),
                    _ => None,
                };
                match result {
                    Ok(value) => {
                        state.retry = false;
                        state.value = Some(value.clone());
                        Ok((value, false))
                    }
                    Err(Failure::Invalid) => {
                        state.value = None;
                        Err(Unavailable)
                    }
                    Err(Failure::Superseded) => Err(Unavailable),
                    Err(Failure::Transient) => {
                        // Automatic misses should not force a refresh for
                        // unrelated healthy models. Expired records stay expired.
                        state.retry |= state.manual;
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

    #[tokio::test(start_paused = true)]
    async fn dropping_the_initializer_hands_loading_to_a_waiter() {
        let entry = Entry::<i32>::default();
        entry.initialize(ready(Some(1))).await;
        let mut waiter = std::pin::pin!(entry.get(false, || 0, |_, _| false, async { Ok(2) }));
        tokio::select! {
            biased;
            _ = entry.get(false, || 0, |_, _| false, std::future::pending()) => panic!("initializer completed"),
            _ = &mut waiter => panic!("waiter did not wait"),
            _ = ready(()) => {}
        }
        assert_eq!(*entry.current().unwrap(), 1);
        let (value, stale) = tokio::time::timeout(Duration::from_secs(1), waiter)
            .await
            .unwrap()
            .unwrap();
        assert!(!stale);
        assert_eq!(*value, 2);
        assert_eq!(*entry.current().unwrap(), 2);
    }

    #[tokio::test]
    async fn share_a_failed_attempt_but_allow_a_fresh_retry() {
        let entry = Entry::<i32>::default();
        let (first, waiter) = tokio::join!(
            biased;
            entry.get(false, || 0, |_, _| true, async {
                tokio::task::yield_now().await;
                Err(Failure::Transient)
            }),
            entry.get(false, || 0, |_, _| true, async {panic!("repeated request")})
        );
        assert!(first.is_err() && waiter.is_err());
        assert!(entry
            .get(true, || 0, |_, _| true, async { Ok(1) })
            .await
            .is_ok());
    }
}
