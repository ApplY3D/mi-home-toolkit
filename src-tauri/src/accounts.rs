//! The local index contains only picker labels and opaque keys. Keep selection
//! independent of keyring access so signing out works even with a locked store.
use miio::{
    accounts::{Account, AccountStore, Index, Status},
    SavedSession,
};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    future::Future,
    io,
    path::PathBuf,
    sync::{mpsc, Arc},
    thread,
};
use tokio::sync::oneshot;
use uuid::Uuid;

// Windows CRED_MAX_CREDENTIAL_BLOB_SIZE. Use binary secrets on every platform
// so this is per session, measured in bytes, without UTF-16 expansion.
const MAX_SECRET: usize = 5 * 512;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Record {
    id: Uuid,
    session: SavedSession,
}

/// Blocking desktop operations, replaced by a scripted backend in tests.
pub trait Backend: Send + Sync + 'static {
    fn read_index(&self) -> Result<Index, ()>;
    fn write_index(&self, index: &Index) -> Result<(), ()>;
    fn read(&self, id: Uuid) -> Result<Vec<u8>, ()>;
    fn write(&self, id: Uuid, secret: &[u8]) -> Result<(), ()>;
    fn delete(&self, id: Uuid) -> Result<(), ()>;
}

pub struct DesktopStore(pub Option<PathBuf>);

impl DesktopStore {
    fn entry(id: Uuid) -> Result<keyring::Entry, ()> {
        // keyring otherwise defaults to a mock on unsupported targets.
        if !cfg!(any(
            target_os = "macos",
            target_os = "windows",
            target_os = "linux"
        )) {
            return Err(());
        }
        keyring::Entry::new("com.mi-home-toolkit.session.v1", &id.to_string()).map_err(|_| ())
    }
}

impl Backend for DesktopStore {
    fn read_index(&self) -> Result<Index, ()> {
        let dir = self.0.as_ref().ok_or(())?;
        let accounts: Vec<Account> = match fs::read(dir.join("session-index-v1.json")) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| ())?,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Index::default()),
            Err(_) => return Err(()),
        };
        // Consume the startup choice once. A completed transient failure can rearm it.
        let path = dir.join("auto-sign-in");
        let selected = match fs::read(&path) {
            Ok(bytes) => {
                fs::remove_file(path).map_err(|_| ())?;
                Uuid::from_slice(&bytes).ok().filter(|id| {
                    accounts
                        .iter()
                        .any(|a| a.id == *id && a.status == Status::Ready)
                })
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => None,
            Err(_) => return Err(()),
        };
        Ok(Index { accounts, selected })
    }

    fn write_index(&self, index: &Index) -> Result<(), ()> {
        let dir = self.0.as_ref().ok_or(())?;
        fs::create_dir_all(dir).map_err(|_| ())?;
        let selection = dir.join("auto-sign-in");
        if let Err(error) = fs::remove_file(&selection) {
            if error.kind() != io::ErrorKind::NotFound {
                return Err(());
            }
        }
        let path = dir.join("session-index-v1.json");
        let temp = dir.join(format!("{}.tmp", Uuid::new_v4()));
        let bytes = serde_json::to_vec(&index.accounts).map_err(|_| ())?;
        // Publish the list last. A failed marker write must not leave the
        // list pointing at a credential the caller will discard.
        let result = fs::write(&temp, bytes)
            .and_then(|()| match index.selected {
                Some(id) => fs::write(&selection, id.as_bytes()),
                None => Ok(()),
            })
            .and_then(|()| fs::rename(&temp, &path));
        if result.is_err() {
            let _ = fs::remove_file(temp);
            let _ = fs::remove_file(selection);
        }
        result.map_err(|_| ())
    }

    fn read(&self, id: Uuid) -> Result<Vec<u8>, ()> {
        Self::entry(id)?.get_secret().map_err(|_| ())
    }

    fn write(&self, id: Uuid, secret: &[u8]) -> Result<(), ()> {
        Self::entry(id)?.set_secret(secret).map_err(|_| ())
    }

    fn delete(&self, id: Uuid) -> Result<(), ()> {
        match Self::entry(id)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err(()),
        }
    }
}

// OS prompts can block and cannot be interrupted by dropping an async task.
// Serialize keyring operations on their own thread. Index writes have a
// separate FIFO, enqueued in the same critical section as session changes.
type Job = Box<dyn FnOnce(&dyn Backend) + Send>;
#[derive(Clone)]
struct Queue(mpsc::Sender<Job>);

impl Queue {
    fn new(store: Arc<dyn Backend>) -> Self {
        let (tx, rx) = mpsc::channel::<Job>();
        thread::spawn(move || {
            for job in rx {
                job(store.as_ref());
            }
        });
        Self(tx)
    }

    fn run<R: Send + 'static>(
        &self,
        job: impl FnOnce(&dyn Backend) -> R + Send + 'static,
    ) -> oneshot::Receiver<R> {
        let (tx, rx) = oneshot::channel();
        let _ = self.0.send(Box::new(move |store| {
            let _ = tx.send(job(store));
        }));
        rx
    }
}

#[derive(Clone)]
pub struct Storage {
    secrets: Queue,
    metadata: Queue,
}

pub type Write = oneshot::Receiver<Result<(), ()>>;
/// Lists a key that could not be deleted, so that Forget can retry.
pub type Undeleted = Box<dyn FnOnce(Account) + Send>;

impl Storage {
    pub fn new(store: Arc<dyn Backend>) -> Self {
        Self {
            secrets: Queue::new(store.clone()),
            metadata: Queue::new(store),
        }
    }

    /// Enqueue synchronously. Each job finishes reconciling its result
    /// before the next one takes its snapshot, even if the caller goes away.
    pub fn commit(
        &self,
        job: impl FnOnce(&dyn Backend) -> Result<(), ()> + Send + 'static,
    ) -> Write {
        self.metadata.run(job)
    }

    pub async fn flush_index(&self) {
        let _ = self.metadata.run(|_| ()).await;
    }

    pub async fn prepare(
        &self,
        session: SavedSession,
        accounts: Vec<Account>,
        undeleted: Undeleted,
    ) -> Option<Prepared> {
        // A mask only avoids needless keyring prompts. Records are replaced and
        // preferences kept only for the same verified user.
        let mut previous = Vec::new();
        for candidate in accounts {
            if candidate.status != Status::Removing && session.fits(&candidate.mask) {
                let found = (candidate.id, candidate.profile);
                if self
                    .load(candidate)
                    .await
                    .is_ok_and(|saved| saved.same_user(&session))
                {
                    previous.push(found);
                }
            }
        }
        let mut save = self
            .replace(session, previous.first().copied(), undeleted)
            .await?;
        save.previous = previous.into_iter().map(|(id, _)| id).collect();
        Some(save)
    }

    // Renewals already know which record issued the credential. Never scan
    // other accounts or write over the last usable key in place.
    pub async fn replace(
        &self,
        session: SavedSession,
        previous: Option<(Uuid, Uuid)>,
        undeleted: Undeleted,
    ) -> Option<Prepared> {
        let mut pending = Prepared {
            account: Account {
                id: Uuid::new_v4(),
                mask: session.mask(),
                country: session.country().into(),
                status: Status::Ready,
                profile: previous.map_or_else(Uuid::new_v4, |(_, profile)| profile),
            },
            previous: previous.into_iter().map(|(id, _)| id).collect(),
            cleanup: Some((self.secrets.clone(), undeleted)),
        };
        if self.save(pending.account.id, session).await.is_err() {
            pending.cleanup = None;
            return None;
        }
        Some(pending)
    }
}

impl AccountStore for Storage {
    type Error = ();

    async fn read_index(&self) -> Result<Index, ()> {
        let index = self
            .metadata
            .run(|store| store.read_index())
            .await
            .map_err(|_| ())??;
        index.is_valid().then_some(index).ok_or(())
    }

    fn write_index(&self, index: Index) -> impl Future<Output = Result<(), ()>> {
        // Queue now, while the caller still owns the publication order.
        let write = self.commit(move |store| store.write_index(&index));
        async move { write.await.map_err(|_| ())? }
    }

    async fn delete(&self, id: Uuid) -> Result<(), ()> {
        self.secrets
            .run(move |store| store.delete(id))
            .await
            .map_err(|_| ())?
    }

    async fn load(&self, account: Account) -> Result<SavedSession, ()> {
        let bytes = self
            .secrets
            .run(move |store| store.read(account.id))
            .await
            .map_err(|_| ())??;
        if bytes.len() > MAX_SECRET {
            return Err(());
        }
        let record: Record = serde_json::from_slice(&bytes).map_err(|_| ())?;
        let session = record.session;
        (record.id == account.id
            && session.is_valid()
            && session.country() == account.country
            && session.fits(&account.mask))
        .then_some(session)
        .ok_or(())
    }

    async fn save(&self, id: Uuid, session: SavedSession) -> Result<(), ()> {
        let mut record = Record { id, session };
        let mut bytes = serde_json::to_vec(&record).map_err(|_| ())?;
        if bytes.len() > MAX_SECRET {
            record.session.discard_pass_token();
            bytes = serde_json::to_vec(&record).map_err(|_| ())?;
        }
        if bytes.len() > MAX_SECRET {
            return Err(());
        }
        self.secrets
            .run(move |store| store.write(id, &bytes))
            .await
            .map_err(|_| ())?
    }
}

// A late OS write only creates an unreferenced, unique key. Dropping the
// command or losing the publication race also schedules its removal.
pub struct Prepared {
    account: Account,
    previous: Vec<Uuid>,
    cleanup: Option<(Queue, Undeleted)>,
}

impl Prepared {
    pub fn id(&self) -> Uuid {
        self.account.id
    }

    pub fn previous(&self) -> &[Uuid] {
        &self.previous
    }

    pub fn include_current(&mut self, id: Uuid, profile: Uuid) {
        if !self.previous.contains(&id) {
            self.previous.push(id);
            self.account.profile = profile;
        }
    }

    pub fn profile(&self) -> Uuid {
        self.account.profile
    }

    pub fn stage(&self, index: &mut Index) {
        for old in index
            .accounts
            .iter_mut()
            .filter(|a| self.previous.contains(&a.id))
        {
            old.status = Status::Removing;
        }
        index.accounts.push(self.account.clone());
    }

    pub fn install(mut self, index: &mut Index) {
        self.stage(index);
        self.cleanup = None;
    }
}

impl Drop for Prepared {
    fn drop(&mut self) {
        if let Some((queue, undeleted)) = self.cleanup.take() {
            let mut account = self.account.clone();
            queue.run(move |store| {
                if store.delete(account.id).is_err() {
                    account.status = Status::Removing;
                    undeleted(account);
                }
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_legacy_account_keeps_its_key_as_a_stable_profile() {
        let id = Uuid::new_v4();
        let legacy =
            serde_json::json!({"id": id, "suffix": "", "country": "de", "status": "Ready"});
        let account: Account = serde_json::from_value(legacy.clone()).unwrap();
        assert_eq!(account.profile, id);
        let saved = serde_json::to_value(&account).unwrap();
        assert_eq!(saved["profile"], serde_json::json!(id));
        assert_eq!(saved["mask"], "•••••");
        assert!(saved.get("suffix").is_none());
        assert_eq!(serde_json::from_value::<Account>(saved).unwrap(), account);
        let mut extra = legacy;
        extra["token"] = "x".into();
        assert!(serde_json::from_value::<Account>(extra).is_err());
        let index = |profile| Index {
            accounts: vec![Account {
                profile,
                ..account.clone()
            }],
            selected: None,
        };
        assert!(index(Uuid::new_v4()).is_valid());
        assert!(!index(Uuid::nil()).is_valid());
    }

    #[test]
    fn labels_show_at_most_two_digits_at_each_end() {
        let read = |fields: serde_json::Value| {
            let mut account = serde_json::json!({
                "id": Uuid::new_v4(), "country": "de", "status": "Ready"
            });
            account
                .as_object_mut()
                .unwrap()
                .extend(fields.as_object().unwrap().clone());
            let account: Account = serde_json::from_value(account).unwrap();
            let index = Index {
                accounts: vec![account.clone()],
                selected: None,
            };
            index.is_valid().then_some(account.mask)
        };
        for (fields, expected) in [
            (serde_json::json!({"suffix": "6789"}), Some("•••••89")),
            (serde_json::json!({"suffix": ""}), Some("•••••")),
            (serde_json::json!({"mask": "12•••••89"}), Some("12•••••89")),
            (serde_json::json!({"mask": "•••••89"}), Some("•••••89")),
            (serde_json::json!({"mask": "•••••"}), Some("•••••")),
            (serde_json::json!({"suffix": "89"}), None),
            (serde_json::json!({"suffix": "x789"}), None),
            (serde_json::json!({"mask": "123456789"}), None),
            (serde_json::json!({"mask": "12•••••"}), None),
            (serde_json::json!({"mask": "123•••••789"}), None),
            (serde_json::json!({"mask": "12••••••89"}), None),
            (
                serde_json::json!({"mask": "•••••89", "suffix": "6789"}),
                None,
            ),
            (serde_json::json!({}), None),
        ] {
            assert_eq!(read(fields.clone()).as_deref(), expected, "{fields}");
        }
    }

    #[test]
    fn desktop_index_replaces_metadata_and_consumes_only_valid_startup_choices() {
        // Exercise only the two metadata methods, under a fresh disposable path.
        let root = std::env::temp_dir().join(format!("mi-home-index-{}", Uuid::new_v4()));
        let store = DesktopStore(Some(root.clone()));
        assert!(store.read_index().unwrap().accounts.is_empty());
        let mut account = Account {
            id: Uuid::new_v4(),
            mask: "12•••••89".into(),
            country: "cn".into(),
            status: Status::Ready,
            profile: Uuid::new_v4(),
        };
        for country in ["cn", "de"] {
            account.country = country.into();
            store
                .write_index(&Index {
                    accounts: vec![account.clone()],
                    selected: Some(account.id),
                })
                .unwrap();
            let index = store.read_index().unwrap();
            assert_eq!(index.selected, Some(account.id));
            assert_eq!(index.accounts, [account.clone()]);
            assert!(store.read_index().unwrap().selected.is_none());
        }
        let marker = root.join("auto-sign-in");
        for bytes in [vec![0; 7], Uuid::new_v4().as_bytes().to_vec()] {
            fs::write(&marker, bytes).unwrap();
            let index = store.read_index().unwrap();
            assert_eq!(index.accounts, [account.clone()]);
            assert!(index.selected.is_none() && !marker.exists());
        }
        assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
        let path = root.join("session-index-v1.json");
        fs::write(&path, b"[").unwrap();
        assert!(store.read_index().is_err());

        // A directory at the destination makes the final rename fail.
        fs::remove_file(&path).unwrap();
        fs::create_dir(&path).unwrap();
        assert!(store
            .write_index(&Index {
                selected: Some(account.id),
                accounts: vec![account],
            })
            .is_err());
        assert!(!marker.exists());
        assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
        fs::remove_dir_all(root).unwrap();
    }
}
