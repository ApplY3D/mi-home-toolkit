//! One connected UDP socket, never discovery. Ask the OS which local source it
//! would use without sending traffic. Verify that source on its directly connected subnet.
use if_addrs::{IfAddr, IfOperStatus, Interface};
use std::{
    future::Future,
    net::{IpAddr, Ipv4Addr, UdpSocket},
    pin::Pin,
};
const PORT: u16 = 54321;

pub trait Network: Send + Sync {
    fn open(&self, ip: Ipv4Addr) -> Option<Box<dyn Datagram>>;
}

pub trait Datagram: Send + Sync {
    fn interface(&self) -> Interface;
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

// Multiple adapters may share one subnet. Only the OS-selected source
// may carry the exchange, and it must identify exactly one interface.
fn selected_interface(
    ip: Ipv4Addr,
    source: Ipv4Addr,
    interfaces: Vec<Interface>,
) -> Option<Interface> {
    let mut selected = None;
    let mut subnet = None;
    for iface in interfaces {
        let IfAddr::V4(a) = &iface.addr else { continue };
        if a.ip == ip || a.broadcast == Some(ip) {
            return None;
        }
        if iface.oper_status != IfOperStatus::Up || !on_link(ip, a.ip, a.netmask) {
            if a.ip == source {
                return None;
            }
            continue;
        }
        // Reject overlapping tunnels, unknown links and conflicting prefixes.
        let mac = iface.mac_addr?;
        if iface.is_p2p
            || iface.index? == 0
            || mac.is_zero()
            || mac.octets()[0] & 1 != 0
            || subnet
                .replace(a.netmask)
                .is_some_and(|mask| mask != a.netmask)
        {
            return None;
        }
        if a.ip == source && selected.replace(iface).is_some() {
            return None;
        }
    }
    selected
}

fn route(ip: Ipv4Addr) -> Option<(UdpSocket, Interface)> {
    let probe = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).ok()?;
    probe.connect((ip, PORT)).ok()?;
    let IpAddr::V4(source) = probe.local_addr().ok()?.ip() else {
        return None;
    };
    let iface = selected_interface(ip, source, if_addrs::get_if_addrs().ok()?)?;
    Some((probe, iface))
}

struct Socket {
    ip: Ipv4Addr,
    interface: Interface,
    send: UdpSocket,
    recv: tokio::net::UdpSocket,
}

impl Network for System {
    fn open(&self, ip: Ipv4Addr) -> Option<Box<dyn Datagram>> {
        let (send, interface) = route(ip)?;
        // Even after a route change no router should forward the datagram.
        send.set_ttl(1).ok()?;
        send.set_nonblocking(true).ok()?;
        let recv = tokio::net::UdpSocket::from_std(send.try_clone().ok()?).ok()?;
        Some(Box::new(Socket {
            ip,
            interface,
            send,
            recv,
        }))
    }
}
impl Datagram for Socket {
    fn interface(&self) -> Interface {
        self.interface.clone()
    }
    fn current(&self) -> bool {
        route(self.ip).is_some_and(|(_, iface)| iface == self.interface)
    }
    fn send(&self, data: &[u8]) -> bool {
        self.send.send(data).is_ok_and(|n| n == data.len())
    }
    fn receive(&self) -> Pin<Box<dyn Future<Output = Option<Vec<u8>>> + Send + '_>> {
        Box::pin(async move {
            // Reserve a byte beyond the 2 KiB ceiling so a truncated reply cannot pass.
            // See [limits](../../../docs/limits.md#lan-reads).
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
pub(super) mod tests {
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

    fn host(last: u8) -> Ipv4Addr {
        Ipv4Addr::new(192, 168, 1, last)
    }

    pub(crate) fn adapter(id: u8) -> Interface {
        Interface {
            name: format!("en{id}"),
            index: Some(id.into()),
            mac_addr: Some(if_addrs::MacAddr([2, 1, 2, 3, 4, id])),
            addr: IfAddr::V4(if_addrs::Ifv4Addr {
                ip: host(id),
                netmask: Ipv4Addr::new(255, 255, 255, 0),
                prefixlen: 24,
                broadcast: Some(host(255)),
            }),
            oper_status: IfOperStatus::Up,
            is_p2p: false,
            #[cfg(windows)]
            adapter_name: format!("adapter{id}"),
        }
    }

    #[test]
    fn same_subnet_follows_the_os_and_binds_the_entire_interface() {
        let select =
            |source| selected_interface(host(20), host(source), vec![adapter(8), adapter(9)]);
        assert!(select(8) == Some(adapter(8)));
        assert!(select(9) == Some(adapter(9)));
        assert!(select(10).is_none());
        let mut changed = adapter(8);
        changed.index = Some(10);
        assert!(selected_interface(host(20), host(8), vec![changed]) != select(8));
    }

    #[test]
    fn ambiguous_or_untrusted_links_never_supply_a_source() {
        let mut vpn = adapter(9);
        vpn.is_p2p = true;
        let mut unknown = adapter(9);
        unknown.mac_addr = None;
        let mut overlap = adapter(9);
        let IfAddr::V4(addr) = &mut overlap.addr else {
            unreachable!()
        };
        addr.netmask = Ipv4Addr::new(255, 255, 0, 0);
        addr.prefixlen = 16;
        for other in [vpn, unknown, overlap] {
            for source in [8, 9] {
                assert!(selected_interface(
                    host(20),
                    host(source),
                    vec![adapter(8), other.clone()]
                )
                .is_none());
            }
        }
        let select = |other| selected_interface(host(20), host(8), vec![adapter(8), other]);
        assert!(select(adapter(8)).is_none());
        assert!(select(adapter(20)).is_none());
        let mut broadcast = adapter(9);
        let IfAddr::V4(addr) = &mut broadcast.addr else {
            unreachable!()
        };
        addr.broadcast = Some(host(20));
        assert!(select(broadcast).is_none());
        let mut down = adapter(8);
        down.oper_status = IfOperStatus::Down;
        assert!(selected_interface(host(20), host(8), vec![down, adapter(9)]).is_none());
        assert!(
            selected_interface(host(20), Ipv4Addr::new(10, 0, 0, 1), vec![adapter(8)]).is_none()
        );
    }
}
