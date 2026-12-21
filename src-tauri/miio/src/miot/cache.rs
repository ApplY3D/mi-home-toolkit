//! A bounded set of independently refreshed records. Only public data lives
//! here. Never key by a device, account or session.
use super::{Failure, Lookup, Published, Record, Release, Unavailable, SPEC_LIMIT, SPEC_TTL};
use rand::seq::SliceRandom;
use std::{
    future::Future,
    sync::{Arc, Mutex, Weak},
};
use tokio::sync::OnceCell;

const BACKOFF: u64 = 60;

#[derive(Default)]
pub(super) struct SpecEntry {
    pub packaged: OnceCell<Published>,
    pub retired: std::sync::atomic::AtomicBool,
    pub record: Entry<Record<Published>>,
    // A pin can still select this exact release when a newer version
    // becomes the default. The last pinned reader drops its handle on
    // cancellation, just as it does on normal completion.
    pub pins: Arc<()>,
}

#[derive(Default)]
pub(super) struct Specs<const N: usize>(Mutex<Vec<(Release, Arc<SpecEntry>)>>);

impl<const N: usize> Specs<N> {
    pub fn package_entry(
        &self,
        release: &Release,
        now: u64,
    ) -> Result<Arc<SpecEntry>, Unavailable> {
        // Never revive old grants, even when a plan still holds the old entry.
        self.0.lock().unwrap().retain(|(key, entry)| {
            key != release
                || if entry.record.initialized() {
                    !entry.record.empty_after_check()
                } else {
                    !entry.retired.load(std::sync::atomic::Ordering::Acquire)
                }
        });
        self.entry(release, now)
    }

    pub fn entry(&self, release: &Release, now: u64) -> Result<Arc<SpecEntry>, Unavailable> {
        let mut entries = self.0.lock().unwrap();
        // Reserve a full slot even for a hit. It can start a larger refresh.
        let hit = entries
            .iter()
            .find(|(key, _)| key == release)
            .map(|(_, e)| e.clone());
        if hit.is_none() {
            // Don't reuse a superseded revision or join its in-flight request.
            entries.retain(|(key, entry)| {
                key.model != release.model || key.urn != release.urn || Arc::strong_count(entry) > 1
            });
        }
        let excess = (entries.len() + usize::from(hit.is_none())).saturating_sub(N);
        if excess > 0 {
            // Keep N ordinary slots, including every in-flight request. Allow
            // current inventory snapshots to share ONE additional document's
            // byte budget, with at most N extra entries even for tiny specs.
            // Weak references only affect eviction priority, never authority.
            let mut idle = Vec::new();
            let mut bound = Vec::new();
            for (i, (_, entry)) in entries.iter().enumerate() {
                if Arc::strong_count(entry) != 1 {
                    continue;
                }
                if let Some(data) = entry
                    .packaged
                    .get()
                    .filter(|_| !entry.record.initialized() && Arc::weak_count(entry) > 0)
                {
                    bound.push((i, data.source_bytes.max(SPEC_LIMIT.div_ceil(N))));
                    continue;
                }
                let Some(record) = entry.record.ready().filter(|r| {
                    r.verified && !r.retry && r.fresh(now, SPEC_TTL) && Arc::weak_count(r) > 0
                }) else {
                    idle.push(i);
                    continue;
                };
                let cost = record.data.source_bytes.max(SPEC_LIMIT.div_ceil(N));
                bound.push((i, cost));
            }
            let mut remove = evictions(idle, &mut bound, excess, &mut rand::thread_rng())?;
            remove.sort_unstable();
            for i in remove.into_iter().rev() {
                entries.remove(i).1.record.clear();
            }
        }
        if let Some(entry) = hit {
            return Ok(entry);
        }
        let entry = Arc::new(SpecEntry::default());
        entries.push((release.clone(), entry.clone()));
        Ok(entry)
    }

    pub fn contains(&self, entry: &Arc<SpecEntry>) -> bool {
        self.0
            .lock()
            .unwrap()
            .iter()
            .any(|(_, e)| Arc::ptr_eq(e, entry))
    }

    pub fn retire_conflicts(&self, previous: Option<&super::Index>, index: &super::Index) {
        for (release, entry) in self.0.lock().unwrap().iter() {
            if index.resolve(&release.model, None).ok().flatten() != Some(release) {
                // A later registry rollback must not restore an old ticket.
                if previous.is_some_and(|old| {
                    old.resolve(&release.model, None).ok().flatten() == Some(release)
                }) || index
                    .resolve(&release.model, Some(&release.urn))
                    .ok()
                    .flatten()
                    != Some(release)
                {
                    entry.record.require_check();
                }
                entry
                    .retired
                    .store(true, std::sync::atomic::Ordering::Release);
            }
        }
    }

    pub fn retire_package(&self, model: &str, pin: Option<&str>) {
        for (release, entry) in self.0.lock().unwrap().iter() {
            if release.model == model && pin.is_none_or(|urn| urn == release.urn) {
                entry
                    .retired
                    .store(true, std::sync::atomic::Ordering::Release);
            }
        }
    }

    // Active entries still count against the limit, but lose their record.
    pub fn clear(&self) {
        self.0.lock().unwrap().retain(|(_, entry)| {
            entry.record.clear();
            entry.record.initialized() && Arc::strong_count(entry) > 1
        });
    }
}

// Each bound record that fits in the shared budget frees one ordinary
// slot. Charge the cheapest first so insertion order cannot waste space.
fn evictions(
    mut idle: Vec<usize>,
    bound: &mut [(usize, usize)],
    mut excess: usize,
    rng: &mut impl rand::Rng,
) -> Result<Vec<usize>, Unavailable> {
    bound.sort_unstable_by_key(|&(_, cost)| cost);
    let mut remaining = SPEC_LIMIT;
    let mut funded = 0;
    for &(_, cost) in bound.iter() {
        if cost > remaining || excess == 0 {
            break;
        }
        remaining -= cost;
        funded += 1;
        excess -= 1;
    }
    idle.truncate(excess);
    let needed = excess - idle.len();
    if needed > bound.len() - funded {
        return Err(Unavailable);
    }
    if needed > 0 {
        // Evicting the oldest can miss every time on a repeated scan.
        // Sample without replacement, including interchangeable records
        // tied with the first one outside the budget.
        let cutoff = bound[funded].1;
        let start = bound.partition_point(|&(_, cost)| cost < cutoff);
        idle.extend(bound[start..].choose_multiple(rng, needed).map(|&(i, _)| i));
    }
    Ok(idle)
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

    pub(super) fn initialized(&self) -> bool {
        self.loaded.initialized()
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

    fn empty_after_check(&self) -> bool {
        let state = self.state.lock().unwrap();
        state.value.is_none()
            && state.flight.upgrade().is_none()
            && matches!(state.failure, None | Some(Failure::Outage))
            && state.retry != Retry::Invalidate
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

impl Entry<Record<super::Index>> {
    // A passive refresh may overlap a packaged read. A manual check or an
    // observed conflict takes precedence, even if the stored record expired.
    pub fn permits_package(&self, release: &Release) -> bool {
        let state = self.state.lock().unwrap();
        state.retry != Retry::Invalidate
            && (state.retry == Retry::None || matches!(state.failure, Some(Failure::Outage)))
            && (state.flight.upgrade().is_none() || state.pending == Retry::None)
            && !matches!(state.failure, Some(Failure::Invalid))
            && state.value.as_ref().is_none_or(|old| {
                old.data.resolve(&release.model, None).ok().flatten() == Some(release)
            })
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

    // An explicit check of this spec must retire its old tickets even if
    // the caller drops the request once the registry has been verified.
    pub fn require_check(&self) {
        let mut state = self.state.lock().unwrap();
        if state.value.is_some() {
            state.retry = state.retry.max(Retry::Verify);
        }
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
        self.get_with(mode, now, reuse, load, |_, _| ()).await
    }

    pub async fn get_with(
        &self,
        mode: Lookup,
        now: impl Fn() -> u64,
        reuse: impl FnOnce(&Record<T>, bool) -> bool,
        load: impl Future<Output = Result<Record<T>, Failure>>,
        on_success: impl FnOnce(&Record<T>, &mut Record<T>),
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
                let result = load.await;
                let mut state = self.state.lock().unwrap();
                state.flight = Weak::new();
                let healthy = state.retry == Retry::None && state.failure.is_none();
                state.failure = match result {
                    Err(Failure::Superseded) | Ok(_) => None,
                    Err(reason) => Some(reason),
                };
                // Preparation alone must not delay the first real lookup.
                // Once a card joins, that lookup has already happened.
                state.failed_at = state.failure.map(|_| now());
                match result {
                    Ok(mut value) => {
                        if let Some(old) = state.value.as_ref().filter(|_| healthy) {
                            on_success(old, &mut value);
                        }
                        let value = Arc::new(value);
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
    use rand::{rngs::StdRng, SeedableRng};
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
        let first = cache.entry(&release(1), 1).unwrap();
        assert!(cache.entry(&release(2), 1).is_err());
        let evicted = Arc::downgrade(&first);
        drop(first);
        assert!(cache.entry(&release(2), 1).is_ok());
        assert!(evicted.upgrade().is_none());
    }

    async fn bind<const N: usize>(
        cache: &Specs<N>,
        i: usize,
        bytes: usize,
        verified: bool,
    ) -> (Release, Weak<Record<Published>>) {
        let urn = format!("urn:miot-spec-v2:device:light:0000A001:dummy-demo:{i}");
        let release = serde_json::json!({"model":"dummy.light.demo","type":urn,"version":i});
        let mut data: Published = serde_json::from_value(serde_json::json!({
            "release":release, "spec":{"type":urn,"services":[]}
        }))
        .unwrap();
        data.source_bytes = bytes;
        let key = data.release.clone();
        let entry = cache.entry(&key, 1).unwrap();
        entry
            .record
            .initialize(ready(Some(Record {
                verified,
                format: super::super::FORMAT,
                fetched_at: 1,
                retry: false,
                data,
            })))
            .await;
        (key, Arc::downgrade(&entry.record.current().unwrap()))
    }

    #[tokio::test]
    async fn fit_small_snapshots_even_when_large_documents_arrive_last() {
        let cache = Specs::<4>::default();
        let mut views = Vec::new();
        // Five tiny records let any four share the byte budget, even
        // while a hit on the fifth reserves a full slot for replacement.
        for i in 0..8 {
            let bytes = if i < 5 { 1 } else { SPEC_LIMIT };
            views.push(bind(&cache, i + 1, bytes, true).await);
        }
        for (key, view) in views.iter().chain(views.iter().rev()) {
            let entry = cache.entry(key, 1).unwrap();
            assert!(entry.record.is_current(&view.upgrade().unwrap()));
        }
    }

    #[test]
    fn eviction_keeps_the_cheapest_and_accounts_for_each_slot_once() {
        let mut rng = StdRng::seed_from_u64(1);
        let mut bound = [(1, SPEC_LIMIT), (2, SPEC_LIMIT / 2), (3, SPEC_LIMIT)];
        assert_eq!(evictions(vec![0], &mut bound, 2, &mut rng).unwrap(), [0]);
        let mut removed = evictions(vec![0], &mut bound, 4, &mut rng).unwrap();
        removed.sort_unstable();
        assert_eq!(removed, [0, 1, 3]);
        assert!(evictions(vec![0], &mut bound, 5, &mut rng).is_err());
    }

    #[test]
    fn repeated_scans_spread_misses_across_equal_cost_records() {
        let mut rng = StdRng::seed_from_u64(1);
        for reverse in [false, true] {
            let mut resident: Vec<_> = (0..64).collect();
            let mut misses = [0; 66];
            for _ in 0..66 {
                let mut count = 0;
                for i in 0..66 {
                    let key = if reverse { 65 - i } else { i };
                    if resident.contains(&key) {
                        continue;
                    }
                    misses[key] += 1;
                    count += 1;
                    let mut bound: Vec<_> = (0..64).map(|i| (i, SPEC_LIMIT / 32)).collect();
                    let remove = evictions(vec![], &mut bound, 33, &mut rng).unwrap();
                    assert_eq!(remove.len(), 1);
                    resident.remove(remove[0]);
                    resident.push(key);
                }
                assert!(count < 33, "a scan should not reload most of the cache");
            }
            // A fixed midpoint repeatedly penalized just 22 of 66 releases.
            assert!(misses.iter().filter(|&&n| n > 0).count() > 33);
        }
    }

    #[tokio::test]
    async fn only_bound_verified_records_share_the_extra_byte_budget() {
        for (bytes, verified, retained) in
            [(1, true, 4), (SPEC_LIMIT / 2 + 1, true, 3), (1, false, 2)]
        {
            let cache = Specs::<2>::default();
            let mut views = Vec::new();
            for i in 1..=5 {
                views.push(bind(&cache, i, bytes, verified).await.1);
            }
            assert_eq!(cache.0.lock().unwrap().len(), retained);
            assert_eq!(
                views.iter().filter(|v| v.upgrade().is_some()).count(),
                retained
            );
            drop(views);
            let key = cache.0.lock().unwrap().last().unwrap().0.clone();
            cache.entry(&key, 1).unwrap();
            assert_eq!(cache.0.lock().unwrap().len(), 2);
        }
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
