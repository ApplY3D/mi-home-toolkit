//! Scripted, in-process datagrams. Exercise the same framing and validation as
//! the system transport without opening a socket.
use super::{
    net::{Datagram, Network},
    packet::{Codec, HELLO},
    PROPS,
};
use serde_json::{json, Value};
use std::{
    future::Future,
    net::Ipv4Addr,
    pin::Pin,
    sync::{Arc, Mutex},
};

pub struct Offline;
impl Network for Offline {
    fn open(&self, _: Ipv4Addr) -> Option<Box<dyn Datagram>> {
        panic!("no local exchange expected")
    }
}
const DID: u32 = 100000001;
#[derive(Default, Clone, Copy, PartialEq)]
pub enum Behavior {
    #[default]
    Normal,
    LoseReply,
    Silent,
    Reject,
    LoseCheck,
    OtherDevice,
    WrongToken,
    RouteChanged,
    MoveAfterRead,
}

#[derive(Default)]
pub struct Bulb {
    pub props: [String; 5],
    pub changes: Vec<String>,
    pub calls: Vec<(String, Value)>,
    pub miot: bool,
    pub replies: std::collections::VecDeque<Value>,
    pub behavior: Behavior,
}
#[derive(Default)]
pub struct Home {
    pub reachable: Mutex<bool>,
    pub interface: Mutex<u8>,
    pub connects: Mutex<Vec<Ipv4Addr>>,
    pub bulb: Arc<Mutex<Bulb>>,
}
impl Home {
    pub fn new() -> Arc<Self> {
        let home = Self::default();
        *home.reachable.lock().unwrap() = true;
        home.bulb.lock().unwrap().props = ["on", "64", "4000", "65280", "2"].map(String::from);
        Arc::new(home)
    }
    pub fn connects(&self) -> usize {
        self.connects.lock().unwrap().len()
    }
}
struct Endpoint {
    bulb: Arc<Mutex<Bulb>>,
    response: Mutex<Option<Vec<u8>>>,
    initial_changes: usize,
    interface: u8,
}
impl Network for Home {
    fn open(&self, ip: Ipv4Addr) -> Option<Box<dyn Datagram>> {
        self.connects.lock().unwrap().push(ip);
        if !*self.reachable.lock().unwrap() {
            return None;
        }
        Some(Box::new(Endpoint {
            bulb: self.bulb.clone(),
            response: Mutex::default(),
            interface: *self.interface.lock().unwrap(),
            initial_changes: self.bulb.lock().unwrap().changes.len(),
        }))
    }
}
impl Datagram for Endpoint {
    fn interface(&self) -> if_addrs::Interface {
        super::net::tests::adapter(self.interface + 8)
    }
    fn current(&self) -> bool {
        self.bulb.lock().unwrap().behavior != Behavior::RouteChanged
    }
    fn send(&self, data: &[u8]) -> bool {
        use Behavior::*;
        let mut b = self.bulb.lock().unwrap();
        let mut out = self.response.lock().unwrap();
        if data == HELLO {
            let mut h = HELLO;
            let did = if b.behavior == OtherDevice {
                DID + 1
            } else {
                DID
            };
            // Classic bulbs can leave the reserved word at ff.
            if b.miot {
                h[4..8].fill(0);
            }
            h[8..12].copy_from_slice(&did.to_be_bytes());
            h[12..16].copy_from_slice(&100_u32.to_be_bytes());
            *out = Some(h.to_vec());
            return true;
        }
        let codec = Codec::new(DID, [0x11; 16]);
        let Some(bytes) = codec.payload(data, 100) else {
            return true;
        };
        let request: Value = serde_json::from_slice(&bytes).unwrap();
        let id = &request["id"];
        let params = &request["params"];
        let method = request["method"].as_str().unwrap();
        let response = if matches!(method, "get_properties" | "set_properties") {
            b.calls.push((method.to_owned(), params.clone()));
            let result = b.replies.pop_front().expect("unexpected MIoT request");
            if result.is_null() {
                return true;
            }
            json!({"id":id,"result":result})
        } else if method == "get_prop" && params == &json!(["lan_ctrl"]) {
            b.calls.push((method.to_owned(), params.clone()));
            json!({"id":id,"result":["1"]})
        } else if method == "custom" {
            b.calls.push((method.to_owned(), params.clone()));
            json!({"id":id,"result":params})
        } else if method == "get_prop" {
            assert_eq!(params, &json!(PROPS));
            match b.behavior {
                WrongToken => {
                    *out = Some(
                        Codec::new(DID, [0x22; 16]).encode(100, &json!({"id":id,"result":b.props})),
                    );
                    return true;
                }
                MoveAfterRead => b.behavior = RouteChanged,
                RouteChanged => unreachable!(),
                LoseCheck if b.changes.len() > self.initial_changes => return true,
                _ => {}
            }
            json!({"id":id,"result":b.props})
        } else {
            let v = params[0]
                .as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| params[0].to_string());
            b.changes.push(format!("{method} {v}"));
            if b.behavior == Reject {
                json!({"id":id,"error":{"code":-1}})
            } else {
                match method {
                    "set_power" => b.props[0] = v,
                    "set_bright" => b.props[1] = v,
                    "set_ct_abx" => {
                        b.props[2] = v;
                        b.props[4] = "2".into()
                    }
                    "set_rgb" => {
                        b.props[3] = v;
                        b.props[4] = "1".into()
                    }
                    _ => panic!("unexpected method"),
                }
                if matches!(b.behavior, LoseReply | Silent) {
                    return true;
                }
                json!({"id":id,"result":["ok"]})
            }
        };
        *out = Some(codec.encode(100, &response));
        true
    }
    fn receive(&self) -> Pin<Box<dyn Future<Output = Option<Vec<u8>>> + Send + '_>> {
        Box::pin(async move {
            tokio::task::yield_now().await;
            let data = self.response.lock().unwrap().take();
            if data.is_none() && self.bulb.lock().unwrap().behavior == Behavior::Silent {
                std::future::pending::<()>().await
            }
            data
        })
    }
}
