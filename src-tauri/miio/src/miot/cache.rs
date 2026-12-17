//! Only public data lives here. Never key by a device, account or session.
use super::Unavailable;
use std::{
    future::Future,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::OnceCell;
#[cfg(not(target_arch = "wasm32"))]
use tokio::time::Instant;
#[cfg(target_arch = "wasm32")]
use web_time::Instant;

const TTL: Duration = Duration::from_secs(24 * 60 * 60);

struct Entry<T> {
    key: String,
    result: OnceCell<Result<(Instant, Arc<T>), Unavailable>>,
}

pub(super) struct Cache<T, const N: usize>(Mutex<Vec<Arc<Entry<T>>>>);

impl<T, const N: usize> Default for Cache<T, N> {
    fn default() -> Self {
        Self(Mutex::default())
    }
}

impl<T, const N: usize> Cache<T, N> {
    // Share one attempt (including a failure) with all current waiters. A
    // cancelled initializer leaves the cell available for another waiter.
    pub async fn get(
        &self,
        key: &str,
        load: impl Future<Output = Result<T, Unavailable>>,
    ) -> Result<Arc<T>, Unavailable> {
        let entry = self.entry(key)?;
        let result = entry
            .result
            .get_or_init(|| async {
                let value = load.await?;
                Ok((Instant::now(), Arc::new(value)))
            })
            .await;
        result
            .as_ref()
            .map(|(_, value)| value.clone())
            .map_err(|_| Unavailable)
    }

    pub fn discard(&self, value: &Arc<T>) {
        self.0.lock().unwrap().retain(|entry| {
            !matches!(entry.result.get(), Some(Ok((_, cached))) if Arc::ptr_eq(cached, value))
        });
    }

    fn entry(&self, key: &str) -> Result<Arc<Entry<T>>, Unavailable> {
        let mut entries = self.0.lock().unwrap();
        entries.retain(|entry| match entry.result.get() {
            Some(Ok((when, _))) => when.elapsed() < TTL,
            Some(Err(_)) => false,
            None => Arc::strong_count(entry) > 1,
        });
        if let Some(entry) = entries.iter().find(|e| e.key == key) {
            return Ok(entry.clone());
        }
        // Evict the oldest completed entry. Bound in-flight work too.
        if entries.len() == N {
            let oldest = entries
                .iter()
                .position(|e| e.result.initialized())
                .ok_or(Unavailable)?;
            entries.remove(oldest);
        }
        let entry = Arc::new(Entry {
            key: key.into(),
            result: OnceCell::new(),
        });
        entries.push(entry.clone());
        Ok(entry)
    }
}

#[cfg(all(test, not(target_arch = "wasm32")))]
mod tests {
    use super::*;

    #[tokio::test]
    async fn bound_in_flight_loads_and_evict_completed_entries() {
        let cache = Cache::<i32, 1>::default();
        let (first, other) = tokio::join!(
            biased;
            cache.get("one", async {
                tokio::task::yield_now().await;
                Ok(1)
            }),
            cache.get("two", async {Ok(2)})
        );
        assert_eq!(*first.unwrap(), 1);
        assert!(other.is_err());
        assert_eq!(*cache.get("two", async { Ok(2) }).await.unwrap(), 2);
        assert_eq!(*cache.get("one", async { Ok(3) }).await.unwrap(), 3);
    }

    #[tokio::test(start_paused = true)]
    async fn dropping_the_initializer_hands_loading_to_a_waiter() {
        let cache = Cache::<i32, 1>::default();
        let mut waiter = std::pin::pin!(cache.get("one", async { Ok(2) }));
        // Poll the initializer and its waiter once, then drop only the former.
        tokio::select! {
            biased;
            _ = cache.get("one", std::future::pending()) => panic!("initializer completed"),
            _ = &mut waiter => panic!("waiter did not wait"),
            _ = std::future::ready(()) => {}
        }
        let value = tokio::time::timeout(Duration::from_secs(1), waiter)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(*value, 2);
        assert_eq!(*cache.get("one", async { Ok(3) }).await.unwrap(), 2);
    }

    #[tokio::test]
    async fn share_a_failed_attempt_but_allow_a_fresh_retry() {
        let cache = Cache::<i32, 1>::default();
        let (first, waiter) = tokio::join!(
            biased;
            cache.get("one", async {
                tokio::task::yield_now().await;
                Err(Unavailable)
            }),
            cache.get("one", async {panic!("repeated request")})
        );
        assert!(first.is_err() && waiter.is_err());
        assert!(cache.get("one", async { Ok(1) }).await.is_ok());
    }
}
