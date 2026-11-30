//! Seeded random and truncated packets through the parser and through a running engine: no
//! panic, and the engine still answers afterwards. `cargo fuzz` is a follow-up.

mod common;

use std::time::Duration;

use common::*;
use xenon_shaper::shape::Rng;
use xenon_shaper::{packet, Limits, Shape};

/// A packet that is plausible enough to get past the first checks: an IPv4 or IPv6 header with
/// TCP, UDP or something else, random flags, lengths and payload, sometimes truncated.
fn plausible(r: &mut Rng) -> Vec<u8> {
    let v6 = r.next_u64().is_multiple_of(2);
    let proto = [6u8, 17, 1, 58, 44, 0][(r.next_u64() % 6) as usize];
    let body_len = (r.next_u64() % 120) as usize;
    let mut body: Vec<u8> = (0..body_len).map(|_| r.next_u64() as u8).collect();
    if proto == 6 && body.len() >= 14 && r.next_u64().is_multiple_of(2) {
        body[13] = 0x02; // a SYN now and then
        body[2] = 0x1f; // to some port >= 7936
    }
    let mut p = if v6 {
        let mut h = vec![0x60, 0, 0, 0];
        h.extend_from_slice(&(body.len() as u16).to_be_bytes());
        h.extend_from_slice(&[proto, 64]);
        h.extend_from_slice(&common::APP_V6.octets());
        h.extend_from_slice(&common::FAR_V6.octets());
        h
    } else {
        let total = 20 + body.len();
        let frag = if r.next_u64().is_multiple_of(8) {
            0x2000
        } else {
            0x4000
        };
        let mut h = vec![0x45, 0, (total >> 8) as u8, total as u8, 0, 0];
        h.extend_from_slice(&(frag as u16).to_be_bytes());
        h.extend_from_slice(&[64, proto, 0, 0]);
        h.extend_from_slice(&common::APP_V4.octets());
        h.extend_from_slice(&common::FAR_V4.octets());
        h
    };
    p.extend_from_slice(&body);
    if r.next_u64().is_multiple_of(4) {
        let cut = (r.next_u64() as usize) % (p.len() + 1);
        p.truncate(cut);
    }
    if r.next_u64().is_multiple_of(16) {
        let at = (r.next_u64() as usize) % p.len().max(1);
        if let Some(b) = p.get_mut(at) {
            *b = r.next_u64() as u8;
        }
    }
    p
}

#[test]
fn the_parser_survives_a_hundred_thousand_random_packets() {
    let mut r = Rng::new(0x1234_5678);
    for i in 0..100_000 {
        let p = if i % 3 == 0 {
            (0..(r.next_u64() % 80) as usize)
                .map(|_| r.next_u64() as u8)
                .collect()
        } else {
            plausible(&mut r)
        };
        if let Ok(ip) = packet::parse(&p) {
            let _ = packet::tcp_syn(&ip);
            if let Some((_, d, payload)) = packet::udp(&ip) {
                let _ = packet::probe_nonce(std::net::SocketAddr::new(ip.dst, d), payload);
            }
        }
    }
}

#[test]
fn a_running_engine_survives_them_too() {
    let limits = Limits {
        connect_timeout: Duration::from_millis(200),
        ..Limits::default()
    };
    let rig = Rig::start(Shape::default(), limits);
    let mut r = Rng::new(0xdead_beef);
    for i in 0..100_000 {
        let p = plausible(&mut r);
        if p.is_empty() {
            continue;
        }
        while rig.app.send(&p).is_err() {
            std::thread::sleep(Duration::from_millis(1));
        }
        if i % 2000 == 0 {
            rig.recv_raw(Duration::from_millis(1));
        }
    }
    rig.recv_raw(Duration::from_millis(300));
    let st = rig.fresh_stats();
    assert!(st["tun_rx"] > 90_000, "{st:?}");
    // Still answering: a UDP echo works after all that.
    let port = udp_echo();
    rig.recv_raw(Duration::from_millis(300));
    rig.send_raw(&packet::build_udp(app_addr(false, 1234), far(port, false), b"alive").unwrap());
    let got = rig.recv_raw(Duration::from_millis(500));
    assert!(got
        .iter()
        .any(|p| udp_reply(p).map(|r| r.2 == b"alive").unwrap_or(false)));
    rig.stop();
}
