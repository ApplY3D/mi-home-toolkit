use super::{Slot, Store};
use std::{
    fs::{self, File},
    io::{self, Read, Write},
    path::{Path, PathBuf},
};
use tokio::task::spawn_blocking;

/// A dedicated directory below the host application's cache root.
pub struct FileStore(pub Option<PathBuf>);

fn read(dir: &Path, slot: Slot) -> Option<String> {
    let path = dir.join(format!("{}.json", slot.number()));
    let metadata = path.symlink_metadata().ok()?;
    if !metadata.is_file() || metadata.len() > slot.limit() as u64 {
        return None;
    }
    let mut value = String::new();
    File::open(path)
        .ok()?
        .take(slot.limit() as u64 + 1)
        .read_to_string(&mut value)
        .ok()?;
    (value.len() <= slot.limit()).then_some(value)
}

fn replace(dir: &Path, slot: Slot, previous: Option<String>, value: String) -> io::Result<()> {
    fs::create_dir_all(dir)?;
    if !dir.symlink_metadata()?.is_dir() || value.len() > slot.limit() {
        return Ok(());
    }
    // A fixed temporary name also bounds debris after a crash. Never open
    // an existing temporary file for writing, even if it's a symlink.
    let path = dir.join(format!("{}.lock", slot.number()));
    if path.symlink_metadata().is_ok_and(|meta| !meta.is_file()) {
        return Ok(());
    }
    let lock = File::options()
        .create(true)
        .truncate(false)
        .write(true)
        .open(path)?;
    if lock.try_lock().is_err() || read(dir, slot) != previous {
        return Ok(());
    }
    let temp = dir.join(format!("{}.pending", slot.number()));
    let _ = fs::remove_file(&temp);
    let mut file = File::create_new(&temp)?;
    file.write_all(value.as_bytes())?;
    drop(file);
    fs::rename(temp, dir.join(format!("{}.json", slot.number())))
}

impl Store for FileStore {
    async fn read(&self, slot: Slot) -> Option<String> {
        let dir = self.0.clone()?;
        spawn_blocking(move || {
            if !dir.symlink_metadata().ok()?.is_dir() {
                return None;
            }
            read(&dir, slot)
        })
        .await
        .ok()
        .flatten()
    }

    async fn replace(&self, slot: Slot, previous: Option<String>, value: String) {
        if let Some(dir) = self.0.clone() {
            let _ = spawn_blocking(move || replace(&dir, slot, previous, value)).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn late_native_writer_cannot_clobber_a_replacement() {
        let dir = std::env::temp_dir().join(format!("miot-{}", uuid::Uuid::new_v4()));
        let store = FileStore(Some(dir.clone()));
        let slot = Slot::INDEX;
        store.replace(slot, None, "first".into()).await;
        let previous = store.read(slot).await;
        store.replace(slot, previous.clone(), "new".into()).await;
        store.replace(slot, previous, "late".into()).await;
        assert_eq!(store.read(slot).await.as_deref(), Some("new"));
        fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn ignore_links_to_files_outside_the_cache() {
        use std::os::unix::fs::symlink;
        let dir = std::env::temp_dir().join(format!("miot-{}", uuid::Uuid::new_v4()));
        let cache = dir.join("cache");
        fs::create_dir_all(&cache).unwrap();
        let outside = dir.join("other");
        fs::write(&outside, "untouched").unwrap();
        for name in ["0.json", "0.pending"] {
            symlink(&outside, cache.join(name)).unwrap();
        }
        let store = FileStore(Some(cache));
        assert!(store.read(Slot::INDEX).await.is_none());
        store.replace(Slot::INDEX, None, "public".into()).await;
        assert_eq!(fs::read_to_string(outside).unwrap(), "untouched");
        assert_eq!(store.read(Slot::INDEX).await.as_deref(), Some("public"));
        fs::remove_dir_all(dir).unwrap();
    }
}
