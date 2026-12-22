use anyhow::{anyhow, Context, Result};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use hmac::{Hmac, Mac, NewMac};
use rand::{thread_rng, Rng};
use serde::{Deserialize, Serialize};
use serde_json::{json, Number, Value};
use sha2::{Digest, Sha256};
use std::iter;
#[cfg(not(target_arch = "wasm32"))]
use std::net::Ipv4Addr;
use uuid::Uuid;
use web_time::{SystemTime, UNIX_EPOCH};

pub mod accounts;
pub mod miot;
mod renewal;
pub use renewal::RenewalError;
mod session;
pub use session::SavedSession;
use session::{AGENT_PREFIX, AGENT_SUFFIX};

mod login;
pub use login::{Answer, Challenge, Delivery, LoginIssue, QrProgress};

pub mod transport;
pub use transport::{CookieJar, HttpRequest, HttpResponse, HttpTransport, TransportError};

#[cfg(not(target_arch = "wasm32"))]
pub mod reqwest_transport;
#[cfg(not(target_arch = "wasm32"))]
pub use reqwest_transport::ReqwestTransport;

/// Only explicit RPC refusals establish non-execution after dispatch.
#[derive(Debug)]
pub enum RawFailure {
    Busy,
    Unavailable,
    Cloud { code: i32, rejected: bool },
}

impl std::fmt::Display for RawFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Busy => f.write_str("Device busy"),
            Self::Unavailable => f.write_str("Device unavailable"),
            Self::Cloud { code, .. } => write!(f, "Xiaomi error {code}"),
        }
    }
}
impl std::error::Error for RawFailure {}

/// The cloud explicitly rejected the service token. HTTP status alone is insufficient.
#[derive(Debug)]
pub struct SessionExpired;
impl std::fmt::Display for SessionExpired {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Xiaomi session expired")
    }
}
impl std::error::Error for SessionExpired {}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Session {
    user_id: String,
    service_token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pass_token: Option<String>,
    ssecurity: Vec<u8>,
}

fn parse_response_json(text: &str) -> Result<Value> {
    serde_json::from_str(text.strip_prefix("&&&START&&&").unwrap_or(text))
        .map_err(|_| anyhow!("Invalid JSON response"))
}

fn serde_value_to_string(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        _ => value.to_string(),
    }
}

fn object_to_query_string(obj: &Value) -> String {
    obj.as_object()
        .into_iter()
        .flatten()
        .map(|(key, value)| {
            let value = serde_value_to_string(value);
            format!("{key}={}", urlencoding::encode(&value))
        })
        .collect::<Vec<_>>()
        .join("&")
}

// https://www.openhab.org/addons/bindings/miio/#country-servers
pub const COUNTRIES: &[(&str, &str)] = &[
    ("cn", "China"),
    ("ru", "Russia"),
    ("us", "USA"),
    ("i2", "India"),
    ("tw", "Taiwan"),
    ("sg", "Singapore"),
    ("de", "Germany"),
];

type Stop = tokio::sync::oneshot::Sender<tokio::sync::oneshot::Sender<()>>;

/// Scope Stop waiting to one operation. Drop its transport future and device
/// guard before acknowledging the stop. This cannot recall a sent packet.
#[derive(Default)]
pub struct Waits(std::sync::Mutex<std::collections::HashMap<(u64, String), Stop>>);

impl Waits {
    pub async fn run<R>(
        &self,
        session: u64,
        key: &str,
        task: impl std::future::Future<Output = R>,
    ) -> Option<R> {
        let (send, stop) = tokio::sync::oneshot::channel::<tokio::sync::oneshot::Sender<()>>();
        let id = (session, key.to_owned());
        {
            let mut waits = self.0.lock().unwrap();
            waits.retain(|_, tx| !tx.is_closed());
            if waits.contains_key(&id) {
                return None;
            }
            waits.insert(id, send);
        }
        let result = tokio::select! {
            biased;
            _ack = stop => None,
            result = task => Some(result)
        };
        self.0.lock().unwrap().retain(|_, tx| !tx.is_closed());
        result
    }

    pub async fn stop(&self, session: u64, key: &str) {
        let wait = self.0.lock().unwrap().remove(&(session, key.to_owned()));
        if let Some(wait) = wait {
            let (ack, done) = tokio::sync::oneshot::channel();
            if wait.send(ack).is_ok() {
                let _ = done.await;
            }
        }
    }
}

pub struct MiCloudProtocol<T: HttpTransport> {
    transport: T,
    session: Option<Session>,
    renewal: renewal::Renewal,
    inventory: miot::Inventory,
    country: String,
    user_agent: String,
    client_id: String,
    locale: &'static str,
}

#[derive(Serialize, Deserialize)]
struct DeviceListResponse {
    list: Vec<Device>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RawTarget {
    pub target: miot::ReadTarget,
    pub row_ref: Uuid,
    pub revision: u64,
}

#[derive(Default, Clone, Serialize)]
pub struct InventorySnapshot {
    pub version: u64,
    pub devices: Vec<Device>,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Device {
    #[serde(rename = "adminFlag")]
    admin_flag: Number,
    // Consume network and location identifiers without retaining them or
    // shifting the remaining fields in Serde's positional representation.
    #[serde(default, rename = "bssid", skip_serializing)]
    _bssid: serde::de::IgnoredAny,
    #[serde(default, deserialize_with = "optional_text")]
    desc: String,
    #[serde(deserialize_with = "inventory_id")]
    did: String,
    #[serde(deserialize_with = "firmware_only")]
    extra: Value,
    family_id: Number,
    #[serde(rename = "isOnline")]
    is_online: bool,
    #[serde(default, rename = "latitude", skip_serializing)]
    _latitude: serde::de::IgnoredAny,
    #[serde(default, deserialize_with = "optional_text")]
    localip: String,
    #[serde(default, rename = "longitude", skip_serializing)]
    _longitude: serde::de::IgnoredAny,
    mac: String,
    model: String,
    #[serde(
        skip_deserializing,
        rename = "lanControl",
        skip_serializing_if = "std::ops::Not::not"
    )]
    lan_control: bool,
    #[serde(
        skip_deserializing,
        rename = "localControl",
        skip_serializing_if = "std::ops::Not::not"
    )]
    local_control: bool,
    #[serde(
        default,
        deserialize_with = "spec_hint",
        skip_serializing_if = "Option::is_none"
    )]
    spec_type: Option<String>,
    name: String,
    #[serde(default, rename = "p2p_id", skip_serializing)]
    _p2p_id: serde::de::IgnoredAny,
    parent_id: String,
    parent_model: String,
    pd_id: Number,
    #[serde(rename = "permitLevel")]
    permit_level: Number,
    #[serde(deserialize_with = "inventory_id")]
    pid: String,
    reset_flag: Number,
    #[serde(
        default,
        deserialize_with = "listed_rssi",
        skip_serializing_if = "Option::is_none"
    )]
    rssi: Option<i8>,
    #[serde(rename = "shareFlag")]
    share_flag: Number,
    show_mode: Number,
    #[serde(default, rename = "ssid", skip_serializing)]
    _ssid: serde::de::IgnoredAny,
    #[serde(default)]
    token: String,
    // Opaque identity of this inventory observation, independent of Reveal.
    #[serde(
        skip_deserializing,
        rename = "rowRef",
        skip_serializing_if = "Option::is_none"
    )]
    row_ref: Option<Uuid>,
    #[serde(skip)]
    order: u64,
    #[cfg(not(target_arch = "wasm32"))]
    #[serde(
        skip_deserializing,
        rename = "tokenRef",
        skip_serializing_if = "Option::is_none"
    )]
    token_ref: Option<Uuid>,
    uid: Number,
}

/// Native inventory credential. Never serialize, log or persist it.
#[cfg(not(target_arch = "wasm32"))]
#[derive(Clone, Copy)]
pub struct LocalDevice {
    pub did: u32,
    pub ip: Ipv4Addr,
    pub token: [u8; 16],
    pub revision: u64,
}

// Reveal remains available even when the row cannot be contacted locally.
#[cfg(not(target_arch = "wasm32"))]
struct LocalMember {
    owner: String,
    token: String,
    token_ref: Option<Uuid>,
    endpoint: Option<LocalDevice>,
}

#[cfg(not(target_arch = "wasm32"))]
fn local_address(text: &str) -> Option<Ipv4Addr> {
    text.parse().ok().filter(Ipv4Addr::is_private)
}

#[cfg(not(target_arch = "wasm32"))]
fn local_token(text: &str) -> Option<[u8; 16]> {
    if text.len() != 32 || !text.bytes().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    let mut out = [0; 16];
    for (i, v) in out.iter_mut().enumerate() {
        *v = u8::from_str_radix(&text[2 * i..2 * i + 2], 16).ok()?;
    }
    (out != [0; 16] && out != [255; 16]).then_some(out)
}

fn optional_text<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<String, D::Error> {
    Ok(Option::<String>::deserialize(deserializer)?.unwrap_or_default())
}

// Device info shows the firmware version. Drop all other private metadata.
fn firmware_only<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<Value, D::Error> {
    let extra = Value::deserialize(deserializer)?;
    Ok(match extra.get("fw_version") {
        Some(Value::String(version)) => json!({ "fw_version": version }),
        _ => json!({}),
    })
}

// Keep identifiers as exact strings across both IPC boundaries.
fn inventory_id<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<String, D::Error> {
    match Value::deserialize(deserializer)? {
        Value::String(id) => Ok(id),
        Value::Number(id) if id.is_u64() => Ok(id.to_string()),
        _ => Err(serde::de::Error::custom("Invalid inventory identifier")),
    }
}

// Match the existing Device info display rule. A list value has no freshness
// guarantee and must never decide whether to attempt a read.
fn listed_rssi<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<Option<i8>, D::Error> {
    Ok(Value::deserialize(deserializer)?
        .as_f64()
        .filter(|n| n.fract() == 0.0 && (-127.0..0.0).contains(n))
        .map(|n| n as i8))
}

// Older inventories may omit spec_type or use a non-string placeholder.
// Both IPC adapters accept an optional string. Preserve real pins verbatim.
fn spec_hint<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
    Ok(match Value::deserialize(deserializer)? {
        Value::String(hint) if !hint.is_empty() => Some(hint),
        _ => None,
    })
}

impl Device {
    fn is_group(&self) -> bool {
        self.did.starts_with("group.") || self.pid == "17"
    }

    pub fn matches_id(&self, did: &str) -> bool {
        self.did == did
    }

    #[cfg(not(target_arch = "wasm32"))]
    fn local(&mut self, revision: u64) -> LocalMember {
        self.token_ref = (!self.token.is_empty()).then(Uuid::new_v4);
        LocalMember {
            owner: self.uid.to_string(),
            endpoint: self.endpoint(revision),
            token: std::mem::take(&mut self.token),
            token_ref: self.token_ref,
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
    fn endpoint(&self, revision: u64) -> Option<LocalDevice> {
        let did = self.did.parse::<u32>().ok()?;
        if did == 0
            || did == u32::MAX
            || did.to_string() != self.did
            || self.share_flag.as_i64() != Some(0)
            || self.pid != "0"
            || !self.parent_id.is_empty()
        {
            return None;
        }
        Some(LocalDevice {
            did,
            ip: local_address(&self.localip)?,
            token: local_token(&self.token)?,
            revision,
        })
    }
}

// Keep Debug useful to callers of Result::unwrap_err without dumping device
// tokens, passwords, local network details or identifiers.
impl std::fmt::Debug for Device {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Device").finish_non_exhaustive()
    }
}

impl<T: HttpTransport> MiCloudProtocol<T> {
    pub fn new(transport: T) -> Self {
        let mut rng = rand::thread_rng();
        let agent_id: String =
            iter::repeat_with(|| b"ABCDEF"[rng.gen_range(0..b"ABCDEF".len())] as char)
                .take(13)
                .collect();

        let uuidv4 = Uuid::new_v4();
        // Another known type of client_id (deviceId) is "wb_{uuidv4}", which likely stands for "web browser"
        let client_id: String = format!("android_{uuidv4}");

        Self {
            transport,
            session: None,
            renewal: Default::default(),
            inventory: Default::default(),
            country: "cn".to_string(),
            user_agent: format!("{AGENT_PREFIX}{agent_id}{AGENT_SUFFIX}"),
            client_id,
            locale: "en",
        }
    }

    pub fn get_available_countries(&self) -> Vec<Vec<&'static str>> {
        COUNTRIES.iter().map(|&(id, name)| vec![id, name]).collect()
    }

    pub fn is_country_supported(&self, country: &str) -> bool {
        COUNTRIES.iter().any(|&(id, _)| id == country)
    }

    pub fn set_country(&mut self, country: &str) {
        if self.country != country && self.is_country_supported(country) {
            self.clear_inventory();
            self.country = country.to_string();
        }
    }

    pub async fn get_devices(
        &self,
        device_ids: Option<&[&str]>,
        country: Option<&str>,
    ) -> Result<Vec<Device>> {
        let country = country.unwrap_or(&self.country);
        let inventory = self.inventory.begin();
        let req = if let Some(ids) = device_ids {
            json!({ "dids": ids })
        } else {
            json!({ "getVirtualModel": false, "getHuamiDevices": 0 })
        };

        let result = self
            .request("/home/device_list", req, Some(country), "Device list")
            .await?;
        let mut devices: DeviceListResponse =
            serde_json::from_value(result).map_err(|_| anyhow!("Invalid device list response"))?;
        for device in &mut devices.list {
            if device.is_group() {
                device.token.clear();
                device.extra = json!({});
            } else {
                device.lan_control = miot::supports_lan(&device.model, &device.did);
            }
        }
        inventory.apply(country, device_ids, &mut devices.list);
        // Even rejected or superseded rows must leave the desktop list stripped.
        #[cfg(not(target_arch = "wasm32"))]
        {
            self.mark_local(country, &mut devices.list);
            for device in &mut devices.list {
                device.token = String::new();
            }
        }
        Ok(devices.list)
    }

    pub async fn get_device(&self, device_id: &str, country: Option<&str>) -> Result<Vec<Device>> {
        let mut devices = self.get_devices(Some(&[device_id]), country).await?;
        devices.retain(|d| d.matches_id(device_id));
        Ok(devices)
    }

    /// Send one signed command. The caller decides how to handle a failure,
    /// including a [`SessionExpired`] error, since the command may be a write.
    pub async fn call_device(
        &self,
        device_id: &str,
        method: &str,
        params: Option<Value>,
        country: Option<&str>,
    ) -> Result<Value> {
        let _operation = self.inventory.manual_command(device_id, None)?;
        self.send_command(device_id, method, params, country).await
    }

    /// UI commands must name the exact row that opened the draft.
    #[cfg(not(target_arch = "wasm32"))]
    pub fn local_command<'a>(
        &'a self,
        country: &str,
        raw: &'a RawTarget,
    ) -> Result<impl Drop + 'a> {
        self.inventory
            .manual_command(&raw.target.did, Some((country, raw)))
    }

    pub async fn call_listed_device(
        &self,
        country: &str,
        raw: &RawTarget,
        method: &str,
        params: Option<Value>,
        current: impl FnOnce() -> bool,
    ) -> Result<Value> {
        let did = &raw.target.did;
        let _operation = self.inventory.manual_command(did, Some((country, raw)))?;
        if !current() {
            anyhow::bail!(RawFailure::Unavailable);
        }
        self.send_command(did, method, params, Some(country)).await
    }

    async fn send_command(
        &self,
        device_id: &str,
        method: &str,
        params: Option<Value>,
        country: Option<&str>,
    ) -> Result<Value> {
        let data = json!({ "method": method, "params": params });
        self.request(
            &format!("/home/rpc/{device_id}"),
            data,
            country,
            "Device command",
        )
        .await
    }

    async fn send(&self, req: HttpRequest, stage: &'static str) -> Result<HttpResponse> {
        self.transport
            .execute(req.header("User-Agent", &self.user_agent))
            .await
            .map_err(|err| {
                let message = format!("{stage}: {err}");
                anyhow!(err).context(message)
            })
    }

    async fn request(
        &self,
        path: &str,
        data: Value,
        country: Option<&str>,
        stage: &'static str,
    ) -> Result<Value> {
        let req = self.signed_post(path, data, country)?;
        let res = self.send(req, stage).await?;
        Self::response(res, stage)
    }

    fn signed_post(&self, path: &str, data: Value, country: Option<&str>) -> Result<HttpRequest> {
        let session = self.session.as_ref().context("Not logged in")?;
        let country = country.unwrap_or(&self.country);
        if !self.is_country_supported(country) {
            return Err(anyhow!("Unsupported server location"));
        }

        let region = if country == "cn" {
            String::new()
        } else {
            format!("{country}.")
        };
        let url = format!("https://{region}api.io.mi.com/app{path}");
        let nonce = self.generate_nonce()?;
        let signed_nonce = self.signed_nonce(&session.ssecurity, &nonce)?;
        let signature =
            self.generate_signature(path, &signed_nonce, &nonce, &json!({"data": data}))?;
        let body = object_to_query_string(&json!({
            "_nonce": nonce,
            "data": data,
            "signature": signature
        }));
        let req = HttpRequest::post(url)
            .header("x-xiaomi-protocal-flag-cli", "PROTOCAL-HTTP2")
            .header("mishop-client-id", "180100041079")
            .header("Cookie", self.get_cookie(session))
            .raw_body("application/x-www-form-urlencoded", body);

        Ok(req)
    }

    fn response(res: HttpResponse, stage: &'static str) -> Result<Value> {
        // Reject duplicate envelope fields, but read the expiry marker
        // independently of the error format, even on HTTP 426.
        #[derive(Deserialize)]
        struct Envelope {
            #[serde(flatten)]
            _extra: serde::de::IgnoredAny,
            #[serde(default)]
            code: Value,
            #[serde(default)]
            error: Value,
            #[serde(default)]
            message: Value,
            #[serde(default)]
            result: Value,
        }
        let parsed = serde_json::from_slice::<Envelope>(&res.body);
        if parsed
            .as_ref()
            .is_ok_and(|v| v.message == "SERVICETOKEN_EXPIRED")
        {
            return Err(SessionExpired.into());
        }
        let status = res.status;
        if !res.is_success() {
            return Err(anyhow!("{stage}: HTTP {status}"));
        }
        let response = parsed.map_err(|_| anyhow!("{stage}: invalid JSON (HTTP {status})"))?;
        if stage == "Device command" {
            // Value collapses duplicate nested codes. Check the original
            // bytes before treating any command reply as a refusal.
            #[derive(Deserialize)]
            struct RpcError {
                #[serde(flatten)]
                _extra: serde::de::IgnoredAny,
                code: i32,
            }
            #[derive(Deserialize)]
            struct Command {
                code: Option<i32>,
                error: Option<RpcError>,
            }
            let command: Command =
                serde_json::from_slice(&res.body).map_err(|_| anyhow!("Invalid command reply"))?;
            let top = command.code.filter(|&c| c != 0);
            let nested = command.error.map(|e| e.code);
            if let Some(code) = top.or(nested) {
                anyhow::ensure!(
                    code != 0 && response.result.is_null() && (top.is_none() || nested.is_none()),
                    "Ambiguous command reply"
                );
                return Err(RawFailure::Cloud {
                    code,
                    rejected: matches!(code, -32700 | -32600 | -32601 | -32602),
                }
                .into());
            }
        } else if let Some(code) = response
            .code
            .as_i64()
            .filter(|&code| code != 0)
            .or_else(|| response.error["code"].as_i64())
        {
            return Err(anyhow!("{stage}: Xiaomi error {code} (HTTP {status})"));
        }
        if matches!(
            response.message.as_str(),
            Some("INVALID_SIGNATURE" | "invalid signature")
        ) {
            return Err(anyhow!("{stage}: invalid signature (HTTP {status})"));
        }
        if response.result.is_null() {
            return Err(anyhow!("{stage}: missing result (HTTP {status})"));
        }
        Ok(response.result)
    }

    fn generate_nonce(&self) -> Result<String> {
        let mut bytes = [0u8; 12];
        thread_rng().fill(&mut bytes[..8]);
        let minutes = SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs() / 60;
        bytes[8..].copy_from_slice(&(minutes as u32).to_be_bytes());
        Ok(BASE64.encode(bytes))
    }

    fn signed_nonce(&self, secret: &[u8], nonce: &str) -> Result<String> {
        let nonce_bytes = BASE64.decode(nonce).map_err(|_| anyhow!("Invalid nonce"))?;
        let mut hasher = Sha256::new();
        hasher.update(secret);
        hasher.update(&nonce_bytes);
        Ok(BASE64.encode(hasher.finalize()))
    }

    fn generate_signature(
        &self,
        path: &str,
        signed_nonce: &str,
        nonce: &str,
        params: &Value,
    ) -> Result<String> {
        let mut exps = vec![
            path.to_string(),
            signed_nonce.to_string(),
            nonce.to_string(),
        ];

        if let Some(obj) = params.as_object() {
            let mut param_keys: Vec<&str> = obj.keys().map(|k| k.as_str()).collect();
            param_keys.sort();
            for key in param_keys {
                if let Some(value) = obj.get(key) {
                    exps.push(format!(r"{}={}", key, value));
                }
            }
        }
        let exps_str = exps.join("&");

        let key = BASE64
            .decode(signed_nonce)
            .map_err(|_| anyhow!("Invalid signed nonce"))?;
        let mut signing_key =
            Hmac::<Sha256>::new_varkey(&key).map_err(|_| anyhow!("Invalid signing key"))?;
        signing_key.update(exps_str.as_bytes());
        let result = signing_key.finalize().into_bytes();
        Ok(BASE64.encode(result))
    }

    fn get_cookie(&self, session: &Session) -> String {
        format!(
            "sdkVersion=accountsdk-18.8.15; deviceId={}; userId={}; serviceToken={}; yetAnotherServiceToken={}; locale={}; channel=MI_APP_STORE",
            self.client_id, session.user_id, session.service_token, session.service_token, self.locale
        )
    }
}

#[cfg(all(test, not(target_arch = "wasm32")))]
mod tests;
#[cfg(all(test, target_arch = "wasm32"))]
mod wasm_tests;
