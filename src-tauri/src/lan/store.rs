//! The app-wide LAN-only preference survives restarts and account changes.
use std::{fs, io, path::Path};
const ONLY: &str = "lan-only-v1";
/// Only a file that is certainly absent allows the cloud again.
pub fn lan_only(dir: &Path) -> bool {
    !matches!(
        fs::symlink_metadata(dir.join(ONLY)),
        Err(e) if e.kind() == io::ErrorKind::NotFound
    )
}

pub fn save_lan_only(dir: &Path, only: bool) -> io::Result<()> {
    let path = dir.join(ONLY);
    let result = if only {
        fs::create_dir_all(dir)?;
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        options.open(path).and_then(|file| file.sync_all())
    } else {
        fs::remove_file(path)
    };
    match result {
        Err(e) if only && e.kind() == io::ErrorKind::AlreadyExists => Ok(()),
        Err(e) if !only && e.kind() == io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}
