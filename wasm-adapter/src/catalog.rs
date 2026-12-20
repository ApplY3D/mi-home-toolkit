use miio::miot::{Slot, Store};
use wasm_bindgen::prelude::*;

#[wasm_bindgen(module = "/src/catalog.js")]
extern "C" {
    #[wasm_bindgen(catch)]
    async fn readShard(number: usize) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(catch)]
    async fn readRecord(key: u8, limit: usize) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(catch)]
    async fn replaceRecord(
        key: u8,
        limit: usize,
        previous: Option<String>,
        value: String,
    ) -> Result<(), JsValue>;
    #[wasm_bindgen(catch)]
    async fn measureRecords() -> Result<JsValue, JsValue>;
    #[wasm_bindgen(catch)]
    async fn clearRecords() -> Result<JsValue, JsValue>;
}

pub struct IndexedDb;

impl Store for IndexedDb {
    async fn shard(&self, number: usize) -> Option<Vec<u8>> {
        Some(js_sys::Uint8Array::new(&readShard(number).await.ok()?).to_vec())
    }

    async fn read(&self, slot: Slot) -> Option<String> {
        readRecord(slot.number(), slot.limit())
            .await
            .ok()?
            .as_string()
    }

    async fn replace(&self, slot: Slot, previous: Option<String>, value: String) {
        let _ = replaceRecord(slot.number(), slot.limit(), previous, value).await;
    }

    async fn size(&self) -> Option<u64> {
        Some(measureRecords().await.ok()?.as_f64()? as u64)
    }

    async fn clear(&self) -> bool {
        clearRecords().await.is_ok_and(|cleared| cleared == true)
    }
}
