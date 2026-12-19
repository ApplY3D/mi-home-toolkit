//! Xiaomi miIO datagrams. Only verified replies reach the JSON decoder.
//! The token, packets and untrusted payloads must never be logged.
use aes::{
    cipher::{block_padding::Pkcs7, BlockDecryptMut, BlockEncryptMut, KeyIvInit},
    Aes128,
};
use md5::{Digest, Md5};
use serde::Deserialize;
use serde_json::{json, Value};
use subtle::ConstantTimeEq;
pub const HELLO: [u8; 32] = {
    let mut h = [255; 32];
    h[0] = 0x21;
    h[1] = 0x31;
    h[2] = 0;
    h[3] = 32;
    h
};
pub fn header(bytes: &[u8], did: u32) -> Option<u32> {
    if bytes.len() < 32
        || bytes[..2] != HELLO[..2]
        || bytes[2..4] != (bytes.len() as u16).to_be_bytes()
        || bytes[8..12] != did.to_be_bytes()
    {
        return None;
    }
    Some(u32::from_be_bytes(bytes[12..16].try_into().ok()?))
}
pub fn token(text: &str) -> Option<[u8; 16]> {
    if text.len() != 32 || !text.bytes().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    let mut out = [0; 16];
    for (i, v) in out.iter_mut().enumerate() {
        *v = u8::from_str_radix(&text[2 * i..2 * i + 2], 16).ok()?;
    }
    (out != [0; 16] && out != [255; 16]).then_some(out)
}
pub struct Codec {
    did: u32,
    token: [u8; 16],
    key: [u8; 16],
    iv: [u8; 16],
}
#[derive(Deserialize)]
struct Response<T> {
    #[serde(flatten)]
    _extra: serde::de::IgnoredAny,
    #[serde(default)]
    code: Value,
    #[serde(default)]
    message: Value,
    id: u32,
    result: Option<T>,
    error: Option<Value>,
}
pub enum Reply<T> {
    Ok(T),
    Rejected,
}
impl Codec {
    pub fn new(did: u32, token: [u8; 16]) -> Self {
        let key = Md5::digest(token).into();
        let iv = Md5::new()
            .chain_update(key)
            .chain_update(token)
            .finalize()
            .into();
        Self {
            did,
            token,
            key,
            iv,
        }
    }
    fn checksum(&self, b: &[u8]) -> [u8; 16] {
        Md5::new()
            .chain_update(&b[..16])
            .chain_update(self.token)
            .chain_update(&b[32..])
            .finalize()
            .into()
    }
    pub fn request(&self, id: u32, stamp: u32, method: &str, params: &Value) -> Vec<u8> {
        self.encode(stamp, &json!({"id":id,"method":method,"params":params}))
    }
    pub(super) fn encode(&self, stamp: u32, v: &Value) -> Vec<u8> {
        let data = cbc::Encryptor::<Aes128>::new((&self.key).into(), (&self.iv).into())
            .encrypt_padded_vec_mut::<Pkcs7>(v.to_string().as_bytes());
        let mut b = vec![0; 32];
        b[..2].copy_from_slice(&HELLO[..2]);
        b[2..4].copy_from_slice(&((32 + data.len()) as u16).to_be_bytes());
        b[8..12].copy_from_slice(&self.did.to_be_bytes());
        b[12..16].copy_from_slice(&stamp.to_be_bytes());
        b.extend(data);
        let sum = self.checksum(&b);
        b[16..32].copy_from_slice(&sum);
        b
    }
    pub(super) fn payload(&self, b: &[u8], stamp: u32) -> Option<Vec<u8>> {
        let time = header(b, self.did)?;
        if time.abs_diff(stamp) > 5
            || b.len() <= 32
            || !bool::from(self.checksum(b).ct_eq(&b[16..32]))
        {
            return None;
        }
        let data = cbc::Decryptor::<Aes128>::new((&self.key).into(), (&self.iv).into())
            .decrypt_padded_vec_mut::<Pkcs7>(&b[32..])
            .ok()?;
        Some(data)
    }
    pub fn decode<T: serde::de::DeserializeOwned>(
        &self,
        b: &[u8],
        id: u32,
        stamp: u32,
    ) -> Option<Reply<T>> {
        let data = self.payload(b, stamp)?;
        let resp: Response<T> =
            serde_json::from_slice(data.strip_suffix(&[0]).unwrap_or(&data)).ok()?;
        if resp.id != id
            || !(resp.message.is_null()
                || matches!(resp.message.as_str(), Some("" | "ok" | "OK" | "success")))
            || !(resp.code.is_null() || resp.code.as_i64() == Some(0))
        {
            return None;
        }
        match (resp.result, resp.error) {
            (Some(v), None) => Some(Reply::Ok(v)),
            (None, Some(e)) if e["code"].is_i64() => Some(Reply::Rejected),
            _ => None,
        }
    }
}
