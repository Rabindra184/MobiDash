//! Parsing what the app writes into the tun, before smoltcp sees any of it, and building the UDP
//! replies the relay writes back. Everything here must survive arbitrary bytes
//! (`tests/parse_fuzz.rs`): the tun carries whatever the app under test sends.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};

use smoltcp::phy::ChecksumCapabilities;
use smoltcp::wire::{
    IpAddress, IpProtocol, Ipv4Packet, Ipv4Repr, Ipv6Packet, Ipv6Repr, UdpPacket, UdpRepr,
};

pub const TCP: u8 = 6;
pub const UDP: u8 = 17;
const IPV6_FRAGMENT: u8 = 44;

/// Where the agent's probe datagram goes: inside the tun's own benchmarking range, never routed
/// anywhere, so seeing it proves the agent's uid (and the app's, installed with it) is routed in.
pub const PROBE_V4: Ipv4Addr = Ipv4Addr::new(198, 18, 0, 1);
pub const PROBE_V6: Ipv6Addr = Ipv6Addr::new(0xfd00, 0x7865, 0x6e6f, 0, 0, 0, 0, 1);
pub const PROBE_PORT: u16 = 9;
/// The probe's payload: this prefix and an 8-byte nonce, big-endian.
pub const PROBE_MAGIC: &[u8] = b"XENON-PROBE:";

/// Why a packet read from the tun is not relayed. Each is counted.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Drop {
    /// Too short, a bad version, or lengths that do not add up.
    Malformed,
    /// An IPv4 fragment, or an IPv6 fragment header. Not reassembled.
    Fragment,
    /// ICMP and every other protocol, IPv6 extension headers included.
    Protocol,
}

/// The IP layer of one packet from the tun.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Ip<'a> {
    pub src: IpAddr,
    pub dst: IpAddr,
    /// TCP or UDP only; anything else is `Drop::Protocol`.
    pub proto: u8,
    /// The transport header and payload, cut at the IP length.
    pub transport: &'a [u8],
}

/// Parses an IPv4 or IPv6 packet carrying TCP or UDP.
pub fn parse(p: &[u8]) -> Result<Ip<'_>, Drop> {
    match p.first().map(|b| b >> 4) {
        Some(4) => parse_v4(p),
        Some(6) => parse_v6(p),
        _ => Err(Drop::Malformed),
    }
}

fn parse_v4(p: &[u8]) -> Result<Ip<'_>, Drop> {
    if p.len() < 20 {
        return Err(Drop::Malformed);
    }
    let ihl = (p[0] & 0x0f) as usize * 4;
    let total = u16::from_be_bytes([p[2], p[3]]) as usize;
    if ihl < 20 || total < ihl || total > p.len() {
        return Err(Drop::Malformed);
    }
    let frag = u16::from_be_bytes([p[6], p[7]]);
    // More-fragments set, or a non-zero offset.
    if frag & 0x2000 != 0 || frag & 0x1fff != 0 {
        return Err(Drop::Fragment);
    }
    let proto = p[9];
    if proto != TCP && proto != UDP {
        return Err(Drop::Protocol);
    }
    Ok(Ip {
        src: IpAddr::V4(Ipv4Addr::new(p[12], p[13], p[14], p[15])),
        dst: IpAddr::V4(Ipv4Addr::new(p[16], p[17], p[18], p[19])),
        proto,
        transport: &p[ihl..total],
    })
}

fn parse_v6(p: &[u8]) -> Result<Ip<'_>, Drop> {
    if p.len() < 40 {
        return Err(Drop::Malformed);
    }
    let payload = u16::from_be_bytes([p[4], p[5]]) as usize;
    if 40 + payload > p.len() {
        return Err(Drop::Malformed);
    }
    let next = p[6];
    if next == IPV6_FRAGMENT {
        return Err(Drop::Fragment);
    }
    // Extension headers are not walked: the app's TCP and UDP never carry them.
    if next != TCP && next != UDP {
        return Err(Drop::Protocol);
    }
    let addr = |at: usize| {
        let mut a = [0u8; 16];
        a.copy_from_slice(&p[at..at + 16]);
        IpAddr::V6(Ipv6Addr::from(a))
    };
    Ok(Ip {
        src: addr(8),
        dst: addr(24),
        proto: next,
        transport: &p[40..40 + payload],
    })
}

/// A TCP segment's ports and whether it is a bare SYN (SYN without ACK: a new connection).
pub fn tcp_syn(ip: &Ip<'_>) -> Option<(u16, u16, bool)> {
    let t = ip.transport;
    if ip.proto != TCP || t.len() < 20 {
        return None;
    }
    let flags = t[13];
    Some((
        u16::from_be_bytes([t[0], t[1]]),
        u16::from_be_bytes([t[2], t[3]]),
        flags & 0x02 != 0 && flags & 0x10 == 0 && flags & 0x04 == 0,
    ))
}

/// A UDP datagram's ports and payload, with its length checked against the IP layer's.
pub fn udp<'a>(ip: &Ip<'a>) -> Option<(u16, u16, &'a [u8])> {
    let t = ip.transport;
    if ip.proto != UDP || t.len() < 8 {
        return None;
    }
    let len = u16::from_be_bytes([t[4], t[5]]) as usize;
    if len < 8 || len > t.len() {
        return None;
    }
    Some((
        u16::from_be_bytes([t[0], t[1]]),
        u16::from_be_bytes([t[2], t[3]]),
        &t[8..len],
    ))
}

/// The nonce of the agent's probe, if this datagram is one.
pub fn probe_nonce(dst: SocketAddr, payload: &[u8]) -> Option<u64> {
    let to_probe = match dst.ip() {
        IpAddr::V4(a) => a == PROBE_V4,
        IpAddr::V6(a) => a == PROBE_V6,
    };
    if !to_probe || dst.port() != PROBE_PORT || payload.len() != PROBE_MAGIC.len() + 8 {
        return None;
    }
    let (magic, nonce) = payload.split_at(PROBE_MAGIC.len());
    if magic != PROBE_MAGIC {
        return None;
    }
    let mut n = [0u8; 8];
    n.copy_from_slice(nonce);
    Some(u64::from_be_bytes(n))
}

/// An IPv4 or IPv6 UDP packet from `src` to `dst`, checksums filled. `None` when the families
/// differ or the payload does not fit one packet.
pub fn build_udp(src: SocketAddr, dst: SocketAddr, payload: &[u8]) -> Option<Vec<u8>> {
    let caps = ChecksumCapabilities::default();
    let udp = UdpRepr {
        src_port: src.port(),
        dst_port: dst.port(),
    };
    let udp_len = 8 + payload.len();
    if udp_len > u16::MAX as usize - 40 {
        return None;
    }
    let (hdr, sa, da) = match (src.ip(), dst.ip()) {
        (IpAddr::V4(s), IpAddr::V4(d)) => (20, IpAddress::Ipv4(s), IpAddress::Ipv4(d)),
        (IpAddr::V6(s), IpAddr::V6(d)) => (40, IpAddress::Ipv6(s), IpAddress::Ipv6(d)),
        _ => return None,
    };
    let mut buf = vec![0u8; hdr + udp_len];
    match (sa, da) {
        (IpAddress::Ipv4(s), IpAddress::Ipv4(d)) => {
            let repr = Ipv4Repr {
                src_addr: s,
                dst_addr: d,
                next_header: IpProtocol::Udp,
                payload_len: udp_len,
                hop_limit: 64,
            };
            repr.emit(&mut Ipv4Packet::new_unchecked(&mut buf[..]), &caps);
        }
        (IpAddress::Ipv6(s), IpAddress::Ipv6(d)) => {
            let repr = Ipv6Repr {
                src_addr: s,
                dst_addr: d,
                next_header: IpProtocol::Udp,
                payload_len: udp_len,
                hop_limit: 64,
            };
            repr.emit(&mut Ipv6Packet::new_unchecked(&mut buf[..]));
        }
        _ => return None,
    }
    udp.emit(
        &mut UdpPacket::new_unchecked(&mut buf[hdr..]),
        &sa,
        &da,
        payload.len(),
        |b| b.copy_from_slice(payload),
        &caps,
    );
    Some(buf)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn v4(proto: u8, frag: u16, transport: &[u8]) -> Vec<u8> {
        let total = 20 + transport.len();
        let mut p = vec![0x45, 0, (total >> 8) as u8, total as u8, 0, 0];
        p.extend_from_slice(&frag.to_be_bytes());
        p.extend_from_slice(&[64, proto, 0, 0, 10, 0, 0, 2, 93, 184, 216, 34]);
        p.extend_from_slice(transport);
        p
    }

    #[test]
    fn reads_tcp_and_udp_and_drops_the_rest() {
        let mut syn = vec![0u8; 20];
        syn[0..2].copy_from_slice(&40000u16.to_be_bytes());
        syn[2..4].copy_from_slice(&443u16.to_be_bytes());
        syn[12] = 0x50;
        syn[13] = 0x02;
        let p = v4(TCP, 0x4000, &syn);
        let ip = parse(&p).unwrap();
        assert_eq!(tcp_syn(&ip), Some((40000, 443, true)));
        syn[13] = 0x12; // SYN-ACK is not a new connection
        let p = v4(TCP, 0, &syn);
        assert_eq!(tcp_syn(&parse(&p).unwrap()), Some((40000, 443, false)));
        assert_eq!(parse(&v4(1, 0, &[8, 0, 0, 0])), Err(Drop::Protocol));
        assert_eq!(parse(&v4(UDP, 0x2000, &[0; 8])), Err(Drop::Fragment));
        assert_eq!(parse(&v4(UDP, 0x0010, &[0; 8])), Err(Drop::Fragment));
        assert_eq!(parse(&[0x45, 0, 0]), Err(Drop::Malformed));
        assert_eq!(parse(&[]), Err(Drop::Malformed));
    }

    #[test]
    fn builds_udp_that_parses_back_with_valid_checksums() {
        for (s, d) in [
            ("93.184.216.34:53", "198.18.0.2:40000"),
            ("[2001:db8::1]:443", "[fd00:7865:6e6f::2]:5000"),
        ] {
            let (s, d): (SocketAddr, SocketAddr) = (s.parse().unwrap(), d.parse().unwrap());
            let p = build_udp(s, d, b"hello").unwrap();
            let ip = parse(&p).unwrap();
            assert_eq!((ip.src, ip.dst), (s.ip(), d.ip()));
            assert_eq!(udp(&ip), Some((s.port(), d.port(), &b"hello"[..])));
            let caps = ChecksumCapabilities::default();
            match (s.ip(), d.ip()) {
                (IpAddr::V4(a), IpAddr::V4(b)) => {
                    let pk = Ipv4Packet::new_checked(&p[..]).unwrap();
                    assert!(pk.verify_checksum());
                    let u = UdpPacket::new_checked(pk.payload()).unwrap();
                    assert!(u.verify_checksum(&a.into(), &b.into()));
                    assert!(Ipv4Repr::parse(&pk, &caps).is_ok());
                }
                (IpAddr::V6(a), IpAddr::V6(b)) => {
                    let pk = Ipv6Packet::new_checked(&p[..]).unwrap();
                    let u = UdpPacket::new_checked(pk.payload()).unwrap();
                    assert!(u.verify_checksum(&a.into(), &b.into()));
                }
                _ => unreachable!(),
            }
        }
        assert!(build_udp(
            "1.2.3.4:1".parse().unwrap(),
            "[::1]:1".parse().unwrap(),
            b""
        )
        .is_none());
    }

    #[test]
    fn knows_the_probe_only_at_its_address_port_and_magic() {
        let mut payload = PROBE_MAGIC.to_vec();
        payload.extend_from_slice(&42u64.to_be_bytes());
        let at = |s: &str| s.parse::<SocketAddr>().unwrap();
        assert_eq!(probe_nonce(at("198.18.0.1:9"), &payload), Some(42));
        assert_eq!(probe_nonce(at("[fd00:7865:6e6f::1]:9"), &payload), Some(42));
        assert_eq!(probe_nonce(at("198.18.0.1:10"), &payload), None);
        assert_eq!(probe_nonce(at("8.8.8.8:9"), &payload), None);
        assert_eq!(probe_nonce(at("198.18.0.1:9"), &payload[1..]), None);
    }
}
