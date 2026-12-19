//! One connected UDP socket, never discovery. Ask the OS which local source it
//! would use without sending traffic. Only a unique on-link unicast may proceed.
use if_addrs::{IfAddr, IfOperStatus};
use std::{
    future::Future,
    net::{Ipv4Addr, UdpSocket},
    pin::Pin,
};
const PORT: u16 = 54321;

pub trait Network: Send + Sync {
    fn open(&self, ip: Ipv4Addr) -> Option<Box<dyn Datagram>>;
}

pub trait Datagram: Send + Sync {
    fn current(&self) -> bool;
    fn send(&self, data: &[u8]) -> bool;
    fn receive(&self) -> Pin<Box<dyn Future<Output = Option<Vec<u8>>> + Send + '_>>;
}

pub struct System;

fn on_link(ip: Ipv4Addr, local: Ipv4Addr, mask: Ipv4Addr) -> bool {
    let mask = u32::from(mask);
    let target = u32::from(ip);
    let net = u32::from(local) & mask;
    ip.is_private()
        && local.is_private()
        && ip != local
        && mask.leading_ones() == mask.count_ones()
        && (8..=30).contains(&mask.leading_ones())
        && target & mask == net
        && target != net
        && target != (net | !mask)
}

fn route(ip: Ipv4Addr) -> Option<(UdpSocket, Ipv4Addr)> {
    let probe = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).ok()?;
    probe.connect((ip, PORT)).ok()?;
    let mut source = None;
    for iface in if_addrs::get_if_addrs().ok()? {
        let IfAddr::V4(a) = iface.addr else { continue };
        if a.ip == ip || a.broadcast == Some(ip) {
            return None;
        }
        if iface.oper_status != IfOperStatus::Up || !on_link(ip, a.ip, a.netmask) {
            continue;
        }
        if iface.is_p2p || source.replace(a.ip).is_some() {
            return None;
        }
    }
    let source = source?;
    (probe.local_addr().ok()?.ip() == source).then_some((probe, source))
}

struct Socket {
    ip: Ipv4Addr,
    source: Ipv4Addr,
    send: UdpSocket,
    recv: tokio::net::UdpSocket,
}

impl Network for System {
    fn open(&self, ip: Ipv4Addr) -> Option<Box<dyn Datagram>> {
        let (send, source) = route(ip)?;
        // Even after a route change no router should forward the datagram.
        send.set_ttl(1).ok()?;
        send.set_nonblocking(true).ok()?;
        let recv = tokio::net::UdpSocket::from_std(send.try_clone().ok()?).ok()?;
        Some(Box::new(Socket {
            ip,
            source,
            send,
            recv,
        }))
    }
}
impl Datagram for Socket {
    fn current(&self) -> bool {
        route(self.ip).is_some_and(|(_, src)| src == self.source)
    }
    fn send(&self, data: &[u8]) -> bool {
        self.send.send(data).is_ok_and(|n| n == data.len())
    }
    fn receive(&self) -> Pin<Box<dyn Future<Output = Option<Vec<u8>>> + Send + '_>> {
        Box::pin(async move {
            let mut buf = vec![0; 2049];
            let n = self.recv.recv(&mut buf).await.ok()?;
            if n == buf.len() {
                return None;
            }
            buf.truncate(n);
            Some(buf)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_direct_private_hosts() {
        let allowed = |s: &str| {
            on_link(
                s.parse().unwrap(),
                Ipv4Addr::new(192, 168, 1, 8),
                Ipv4Addr::new(255, 255, 255, 0),
            )
        };
        assert!(allowed("192.168.1.9"));
        for ip in [
            "192.168.1.8",
            "192.168.1.0",
            "192.168.1.255",
            "192.168.2.1",
            "127.0.0.1",
            "224.0.0.1",
            "8.8.8.8",
        ] {
            assert!(!allowed(ip))
        }
    }
}
