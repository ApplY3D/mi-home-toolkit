//! A snapshot is a credential. Only hand it to protected storage, never to a
//! log, an IPC response, or a device cache.
use crate::{HttpTransport, MiCloudProtocol, Session, COUNTRIES};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SavedSession {
    version: u8,
    country: String,
    client_id: String,
    user_agent: String,
    session: Session,
}

pub(super) fn cookie_value(value: &str) -> bool {
    !value.is_empty()
        && value
            .bytes()
            .all(|b| b.is_ascii_graphic() && !matches!(b, b';' | b',' | b'"' | b'\\'))
}

pub(super) fn valid_user_id(id: &str) -> bool {
    id.parse::<u64>()
        .is_ok_and(|n| n > 0 && n.to_string() == id)
}

pub(super) fn valid_pass_token(value: &str) -> bool {
    // Cap the outgoing cookie independently of the desktop record limit.
    value.len() <= 4096
        && cookie_value(value)
        && !["deleted", "delete", "null", "expired"]
            .iter()
            .any(|s| value.eq_ignore_ascii_case(s))
}

impl SavedSession {
    /// An optional renewal cookie may put a normal session over the OS size limit.
    pub fn discard_pass_token(&mut self) {
        self.session.pass_token = None;
    }

    pub fn country(&self) -> &str {
        &self.country
    }

    pub fn same_user(&self, other: &Self) -> bool {
        self.session.user_id == other.session.user_id
    }

    /// What the account picker shows. Never proof of identity.
    pub fn mask(&self) -> String {
        match self.ends() {
            Some((first, last)) => format!("{first}{HIDDEN}{last}"),
            None => HIDDEN.into(),
        }
    }

    /// Whether a saved label can belong to this user. Labels from older
    /// versions show only the last digits. Always compare the users as well.
    pub fn fits(&self, mask: &str) -> bool {
        mask == self.mask()
            || self
                .ends()
                .is_some_and(|(_, last)| mask.strip_prefix(HIDDEN) == Some(last))
    }

    // A short ID stays fully hidden, or the label would give all of it away.
    fn ends(&self) -> Option<(&str, &str)> {
        let id = &self.session.user_id;
        (id.len() > 4).then(|| Some((id.get(..2)?, id.get(id.len() - 2..)?)))?
    }

    pub fn is_valid(&self) -> bool {
        let session = &self.session;
        self.version == 1
            && COUNTRIES.iter().any(|&(code, _)| code == self.country)
            && valid_user_id(&session.user_id)
            && !session.ssecurity.is_empty()
            && cookie_value(&session.service_token)
            && session.pass_token.as_deref().is_none_or(valid_pass_token)
            && self
                .client_id
                .strip_prefix("android_")
                .and_then(|id| Uuid::parse_str(id).ok())
                .is_some_and(|id| {
                    id.get_version_num() == 4 && format!("android_{id}") == self.client_id
                })
            && self
                .user_agent
                .strip_prefix(AGENT_PREFIX)
                .and_then(|id| id.strip_suffix(AGENT_SUFFIX))
                .is_some_and(|id| id.len() == 13 && id.bytes().all(|b| matches!(b, b'A'..=b'F')))
    }
}

pub(super) const HIDDEN: &str = "•••••";
pub(super) const AGENT_PREFIX: &str = "Android-7.1.1-1.0.0-ONEPLUS A3010-136-";
pub(super) const AGENT_SUFFIX: &str = " APP/xiaomi.smarthome APPV/62830";

impl<T: HttpTransport> MiCloudProtocol<T> {
    pub fn saved_session(&self, country: &str) -> Option<SavedSession> {
        let saved = SavedSession {
            version: 1,
            session: self.session.clone()?,
            country: country.into(),
            client_id: self.client_id.clone(),
            user_agent: self.user_agent.clone(),
        };
        saved.is_valid().then_some(saved)
    }

    /// The caller must verify the session with a read before publishing it.
    pub fn from_saved_session(transport: T, saved: SavedSession) -> Option<Self> {
        saved.is_valid().then_some(Self {
            transport,
            session: Some(saved.session),
            renewal: Default::default(),
            inventory: Default::default(),
            country: saved.country,
            client_id: saved.client_id,
            user_agent: saved.user_agent,
            locale: "en",
        })
    }
}
