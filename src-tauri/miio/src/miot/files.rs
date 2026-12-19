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

// Only the files this store writes. Locks are empty and stay for other writers.
fn files(dir: &Path, slot: Slot) -> [PathBuf; 2] {
    ["json", "pending"].map(|kind| dir.join(format!("{}.{kind}", slot.number())))
}

fn is_missing(error: &io::Error) -> bool {
    error.kind() == io::ErrorKind::NotFound
}

// Never follow a link that replaced the directory.
fn exists(dir: &Path) -> io::Result<bool> {
    match dir.symlink_metadata() {
        Ok(metadata) if metadata.is_dir() => Ok(true),
        Ok(_) => Err(io::ErrorKind::NotADirectory.into()),
        Err(error) if is_missing(&error) => Ok(false),
        Err(error) => Err(error),
    }
}

fn size(dir: &Path) -> io::Result<u64> {
    let mut total = 0;
    if exists(dir)? {
        for path in Slot::all().flat_map(|slot| files(dir, slot)) {
            match path.symlink_metadata() {
                Ok(metadata) if metadata.is_file() => total += metadata.len(),
                Err(error) if !is_missing(&error) => return Err(error),
                _ => {}
            }
        }
    }
    Ok(total)
}

fn clear(dir: &Path) -> io::Result<()> {
    if !exists(dir)? {
        return Ok(());
    }
    for slot in Slot::all() {
        let files = files(dir, slot);
        let mut present = false;
        for path in &files {
            match path.symlink_metadata() {
                Ok(_) => present = true,
                Err(error) if !is_missing(&error) => return Err(error),
                _ => {}
            }
        }
        if !present {
            continue;
        }
        let lock = dir.join(format!("{}.lock", slot.number()));
        if lock.symlink_metadata().is_ok_and(|meta| !meta.is_file()) {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        // A writer holds this only to replace one small file.
        let lock = File::options()
            .create(true)
            .truncate(false)
            .write(true)
            .open(lock)?;
        lock.lock()?;
        for path in files {
            match fs::remove_file(path) {
                Err(error) if !is_missing(&error) => return Err(error),
                _ => {}
            }
        }
    }
    Ok(())
}

impl Store for FileStore {
    async fn size(&self) -> Option<u64> {
        let Some(dir) = self.0.clone() else {
            return Some(0);
        };
        spawn_blocking(move || size(&dir)).await.ok()?.ok()
    }

    async fn clear(&self) -> bool {
        let Some(dir) = self.0.clone() else {
            return true;
        };
        spawn_blocking(move || clear(&dir))
            .await
            .is_ok_and(|result| result.is_ok())
    }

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

    #[tokio::test]
    async fn clear_removes_and_counts_only_this_stores_files() {
        let dir = std::env::temp_dir().join(format!("miot-{}", uuid::Uuid::new_v4()));
        let store = FileStore(Some(dir.join("cache")));
        assert_eq!(store.size().await, Some(0));
        assert!(store.clear().await && !dir.exists());
        assert_eq!(FileStore(None).size().await, Some(0));
        assert!(FileStore(None).clear().await);

        store.replace(Slot::INDEX, None, "12345".into()).await;
        let last = Slot::all().last().unwrap();
        store.replace(last, None, "123".into()).await;
        let cache = dir.join("cache");
        // A crash can leave a partial file behind.
        fs::write(cache.join("7.pending"), "12").unwrap();
        for other in ["65.json", "notes.txt"] {
            fs::write(cache.join(other), "kept").unwrap();
        }
        fs::write(dir.join("sibling"), "kept").unwrap();
        assert_eq!(store.size().await, Some(10));
        let previous = store.read(Slot::INDEX).await;
        assert!(store.clear().await);
        assert_eq!(store.size().await, Some(0));
        assert!(store.read(Slot::INDEX).await.is_none());
        for kept in ["cache/65.json", "cache/notes.txt", "sibling"] {
            assert_eq!(fs::read_to_string(dir.join(kept)).unwrap(), "kept");
        }
        // A request from before the clear cannot bring its old slot back.
        store.replace(Slot::INDEX, previous, "late".into()).await;
        assert!(store.read(Slot::INDEX).await.is_none());

        // Never report a cache as clear while part of it remains.
        fs::create_dir_all(cache.join("3.json/nested")).unwrap();
        assert!(!store.clear().await);
        fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn clear_reports_inaccessible_cache_entries() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("miot-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        let file = dir.join("0.json");
        fs::write(&file, "cached").unwrap();
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o600)).unwrap();
        // Privileged test runners may still be able to search the directory.
        let denied = file
            .symlink_metadata()
            .is_err_and(|e| e.kind() == io::ErrorKind::PermissionDenied);
        let result = clear(&dir);
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
        fs::remove_dir_all(dir).unwrap();
        if denied {
            assert_eq!(result.unwrap_err().kind(), io::ErrorKind::PermissionDenied);
        }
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
