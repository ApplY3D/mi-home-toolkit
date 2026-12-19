use std::{
    fs::{self, File, TryLockError},
    io,
    path::Path,
};

/// Keep the handle for the entire run. The OS releases the lock on exit.
/// Never unlink the file, as another process could lock a replacement.
pub fn acquire(dir: &Path) -> io::Result<Option<File>> {
    fs::create_dir_all(dir)?;
    let file = File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(dir.join("instance.lock"))?;
    match file.try_lock() {
        Ok(()) => Ok(Some(file)),
        Err(TryLockError::WouldBlock) => Ok(None),
        Err(TryLockError::Error(error)) => Err(error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        accounts::{Backend, DesktopStore},
        lan::{fake::Offline, Hub},
    };
    use miio::accounts::{Account, Index, Status};
    use std::{env, path::PathBuf, process, sync::Arc};
    use uuid::Uuid;

    #[test]
    fn exclusive_startup() {
        const CHILD_DIR: &str = "MI_HOME_TEST_INSTANCE_DIR";
        if let Some(dir) = env::var_os(CHILD_DIR) {
            let dir = PathBuf::from(dir);
            assert!(acquire(&dir).unwrap().is_none());
            let _other = acquire(&dir.join("other")).unwrap().unwrap();
            // Simulate exit without running destructors.
            process::exit(0);
        }

        let dir = env::temp_dir().join(Uuid::new_v4().to_string());
        let owner = acquire(&dir).unwrap().unwrap();
        let second_launch = || {
            let status = process::Command::new(env::current_exe().unwrap())
                .args(["--exact", "instance::tests::exclusive_startup"])
                .env(CHILD_DIR, &dir)
                .status()
                .unwrap();
            assert!(status.success());
        };
        // Even a launch before the first save must not cache an empty picker and Auto.
        second_launch();
        let store = DesktopStore(Some(dir.clone()));
        let hub = || Hub::new(Arc::new(Offline), Some(dir.clone()));
        assert!(!hub().only());
        let account = Account {
            id: Uuid::new_v4(),
            mask: "12•••••34".into(),
            country: "de".into(),
            status: Status::Ready,
            profile: Uuid::new_v4(),
        };
        store
            .write_index(&Index {
                selected: Some(account.id),
                accounts: vec![account.clone()],
            })
            .unwrap();
        assert!(hub().set_only(true));
        second_launch();
        drop(owner);

        let restart = acquire(&dir).unwrap().unwrap();
        let index = store.read_index().unwrap();
        assert_eq!(index.selected, Some(account.id));
        assert_eq!(index.accounts, [account]);
        assert!(hub().only());
        drop(restart);
        let other = dir.join("other");
        assert!(other.is_dir());
        assert!(acquire(&other).unwrap().is_some());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn inaccessible_lock_is_an_error() {
        let dir = env::temp_dir().join(Uuid::new_v4().to_string());
        fs::create_dir_all(dir.join("instance.lock")).unwrap();
        assert!(acquire(&dir).is_err());
        fs::remove_dir_all(dir).unwrap();
    }
}
