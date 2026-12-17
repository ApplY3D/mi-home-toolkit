use miio::miot::{Slot, Store};
use wasm_bindgen::prelude::*;

#[wasm_bindgen(module = "/src/catalog.js")]
extern "C" {
    #[wasm_bindgen(catch)]
    async fn readRecord(key: u8, limit: usize) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(catch)]
    async fn replaceRecord(
        key: u8,
        limit: usize,
        previous: Option<String>,
        value: String,
    ) -> Result<(), JsValue>;
}

pub struct IndexedDb;

impl Store for IndexedDb {
    async fn read(&self, slot: Slot) -> Option<String> {
        readRecord(slot.number(), slot.limit())
            .await
            .ok()?
            .as_string()
    }

    async fn replace(&self, slot: Slot, previous: Option<String>, value: String) {
        let _ = replaceRecord(slot.number(), slot.limit(), previous, value).await;
    }
}
