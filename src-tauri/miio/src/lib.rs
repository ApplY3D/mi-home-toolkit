use anyhow::{anyhow, Context, Result};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use hmac::{Hmac, Mac, NewMac};
use rand::{thread_rng, Rng};
use serde::{Deserialize, Serialize};
use serde_json::{json, Number, Value};
use sha2::{Digest, Sha256};
use std::iter;
use std::time::{SystemTime, UNIX_EPOCH};
use uuid::Uuid;

mod async_challenge;
mod login;
pub use async_challenge::AsyncChallengeState;

pub mod transport;
pub use transport::{CookieJar, HttpRequest, HttpResponse, HttpTransport, TransportError};

pub mod reqwest_transport;
pub use reqwest_transport::ReqwestTransport;

/// The cloud explicitly rejected the service token. HTTP status alone is insufficient.
#[derive(Debug)]
pub struct SessionExpired;
impl std::fmt::Display for SessionExpired {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Xiaomi session expired")
    }
}
impl std::error::Error for SessionExpired {}

struct Session {
    user_id: String,
    service_token: String,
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
const COUNTRIES: &[(&str, &str)] = &[
    ("cn", "China"),
    ("ru", "Russia"),
    ("us", "USA"),
    ("i2", "India"),
    ("tw", "Taiwan"),
    ("sg", "Singapore"),
    ("de", "Germany"),
];

pub struct MiCloudProtocol<T: HttpTransport> {
    transport: T,
    session: Option<Session>,
    country: String,
    user_agent: String,
    client_id: String,
    locale: &'static str,
    captcha_handler: Option<Box<dyn Fn(String) + Send + Sync>>,
    captcha_state: AsyncChallengeState<String>,
    two_factor_handler: Option<Box<dyn Fn(String, String) + Send + Sync>>,
    two_factor_state: AsyncChallengeState<String>,
}

#[derive(Serialize, Deserialize)]
struct DeviceListResponse {
    list: Vec<Device>,
}

#[derive(Serialize, Deserialize)]
pub struct Device {
    #[serde(rename = "adminFlag")]
    admin_flag: Number,
    bssid: String,
    desc: String,
    did: String,
    extra: Value,
    family_id: Number,
    #[serde(rename = "isOnline")]
    is_online: bool,
    latitude: String,
    localip: String,
    longitude: String,
    mac: String,
    model: String,
    name: String,
    p2p_id: String,
    parent_id: String,
    parent_model: String,
    password: String,
    pd_id: Number,
    #[serde(rename = "permitLevel")]
    permit_level: Number,
    pid: String,
    reset_flag: Number,
    rssi: Number,
    #[serde(rename = "shareFlag")]
    share_flag: Number,
    show_mode: Number,
    ssid: String,
    token: String,
    uid: Number,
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
            country: "cn".to_string(),
            user_agent: format!(
                "Android-7.1.1-1.0.0-ONEPLUS A3010-136-{} APP/xiaomi.smarthome APPV/62830",
                agent_id
            ),
            client_id,
            locale: "en",
            captcha_handler: None,
            captcha_state: AsyncChallengeState::<String>::new(),
            two_factor_handler: None,
            two_factor_state: AsyncChallengeState::<String>::new(),
        }
    }

    pub fn get_available_countries(&self) -> Vec<Vec<&'static str>> {
        COUNTRIES.iter().map(|&(id, name)| vec![id, name]).collect()
    }

    pub fn is_country_supported(&self, country: &str) -> bool {
        COUNTRIES.iter().any(|&(id, _)| id == country)
    }

    pub fn set_country(&mut self, country: &str) {
        if self.is_country_supported(country) {
            self.country = country.to_string();
        }
    }

    pub async fn get_devices(
        &self,
        device_ids: Option<&[&str]>,
        country: Option<&str>,
    ) -> Result<Vec<Device>> {
        let req = if let Some(ids) = device_ids {
            json!({ "dids": ids })
        } else {
            json!({ "getVirtualModel": false, "getHuamiDevices": 0 })
        };

        let result = self
            .request("/home/device_list", req, country, "Device list")
            .await?;
        let devices: DeviceListResponse =
            serde_json::from_value(result).map_err(|_| anyhow!("Invalid device list response"))?;
        Ok(devices.list)
    }

    pub async fn get_device(&self, device_id: &str, country: Option<&str>) -> Result<Vec<Device>> {
        self.get_devices(Some(&[device_id]), country).await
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
        let data = json!({ "method": method, "params": params });
        self.request(
            &format!("/home/rpc/{device_id}"),
            data,
            country,
            "Device command",
        )
        .await
    }

    pub fn _set_captcha_handler(&mut self, handler: Box<dyn Fn(String) + Send + Sync>) {
        self.captcha_handler = Some(handler);
    }

    pub fn _set_two_factor_handler(&mut self, handler: Box<dyn Fn(String, String) + Send + Sync>) {
        self.two_factor_handler = Some(handler);
    }

    pub async fn captcha_solve(&self, value: &str) {
        self.captcha_state.solve(value.to_string()).await
    }

    pub async fn captcha_cancel(&self) {
        self.captcha_state.cancel().await
    }

    pub async fn two_factor_solve(&self, value: &str) {
        self.two_factor_state.solve(value.to_string()).await
    }

    pub async fn two_factor_cancel(&self) {
        self.two_factor_state.cancel().await
    }

    /// Returns a clone of the captcha challenge state handle.
    /// Since `AsyncChallengeState` uses `Arc` internally, the clone shares
    /// the same underlying state and can be used to resolve challenges
    /// independently of the main protocol object.
    pub fn captcha_state_handle(&self) -> AsyncChallengeState<String> {
        self.captcha_state.clone()
    }

    /// Returns a clone of the two-factor challenge state handle.
    pub fn two_factor_state_handle(&self) -> AsyncChallengeState<String> {
        self.two_factor_state.clone()
    }

    async fn send(&self, req: HttpRequest, stage: &'static str) -> Result<HttpResponse> {
        self.transport
            .execute(req.header("User-Agent", &self.user_agent))
            .await
            .map_err(|err| anyhow!("{stage}: {err}"))
    }

    async fn request(
        &self,
        path: &str,
        data: Value,
        country: Option<&str>,
        stage: &'static str,
    ) -> Result<Value> {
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

        let res = self.send(req, stage).await?;
        let parsed = serde_json::from_slice::<Value>(&res.body);
        // Xiaomi also sends this marker with HTTP 426 and code 0.
        // A generic upgrade response must leave the current session alone.
        if parsed
            .as_ref()
            .is_ok_and(|v| v["message"] == "SERVICETOKEN_EXPIRED")
        {
            return Err(SessionExpired.into());
        }
        let status = res.status;
        if !res.is_success() {
            return Err(anyhow!("{stage}: HTTP {status}"));
        }
        let mut response = parsed.map_err(|_| anyhow!("{stage}: invalid JSON (HTTP {status})"))?;
        if let Some(code) = response["code"]
            .as_i64()
            .filter(|&code| code != 0)
            .or_else(|| response["error"]["code"].as_i64())
        {
            return Err(anyhow!("{stage}: Xiaomi error {code} (HTTP {status})"));
        }
        if matches!(
            response["message"].as_str(),
            Some("INVALID_SIGNATURE" | "invalid signature")
        ) {
            return Err(anyhow!("{stage}: invalid signature (HTTP {status})"));
        }
        if response["result"].is_null() {
            return Err(anyhow!("{stage}: missing result (HTTP {status})"));
        }
        Ok(response["result"].take())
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

#[cfg(test)]
mod tests;
