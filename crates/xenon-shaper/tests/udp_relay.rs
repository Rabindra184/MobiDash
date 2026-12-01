//! The UDP relay, with the app writing raw packets into the tun.

mod common;

use std::time::Duration;

use common::*;
use smoltcp::wire::{IpAddress, Ipv4Packet, Ipv6Packet, UdpPacket};
use xenon_shaper::{packet, Limits, Shape};

fn echo_case(v6: bool) {
    let port = udp_echo();
    let rig = Rig::start(Shape::default(), Limits::default());
    let app = app_addr(v6, 5353);
    let dst = far(port, v6);
    for i in 0..5u8 {
        rig.send_raw(&packet::build_udp(app, dst, &[i; 100]).unwrap());
    }
    let got = rig.recv_raw(Duration::from_millis(500));
    assert_eq!(got.len(), 5);
    for p in &got {
        let (src, to, payload) = udp_reply(p).unwrap();
        assert_eq!(src, dst, "the reply comes from where the app sent to");
        assert_eq!(to, app);
        assert_eq!(payload.len(), 100);
        // Checksums the app's kernel will check.
        let (s, d): (IpAddress, IpAddress) = (src.ip().into(), to.ip().into());
        if v6 {
            let ip = Ipv6Packet::new_checked(&p[..]).unwrap();
            assert!(UdpPacket::new_checked(ip.payload())
                .unwrap()
                .verify_checksum(&s, &d));
        } else {
            let ip = Ipv4Packet::new_checked(&p[..]).unwrap();
            assert!(ip.verify_checksum());
            assert!(UdpPacket::new_checked(ip.payload())
                .unwrap()
                .verify_checksum(&s, &d));
        }
    }
    let st = rig.fresh_stats();
    assert_eq!(
        st["udp_flows"], 1,
        "one flow for one app port and destination"
    );
    assert_eq!(st["udp_bytes_up"], 500);
    assert_eq!(st["udp_bytes_down"], 500);
}

#[test]
fn echoes_over_ipv4_with_correct_reply_headers() {
    echo_case(false);
}

#[test]
fn echoes_over_ipv6_with_correct_reply_headers() {
    if !has_ipv6_loopback() {
        eprintln!("no IPv6 loopback here; skipped");
        return;
    }
    echo_case(true);
}

#[test]
fn idle_flows_expire_and_the_least_recently_used_makes_room() {
    // Idle long enough that a slow runner cannot expire a flow before the first stats read.
    let limits = Limits {
        udp_idle: Duration::from_millis(1500),
        max_udp_flows: 3,
        ..Limits::default()
    };
    let rig = Rig::start(Shape::default(), limits);
    let ports: Vec<u16> = (0..4).map(|_| udp_echo()).collect();
    for p in &ports {
        rig.send_raw(&packet::build_udp(app_addr(false, 6000), far(*p, false), b"x").unwrap());
        rig.recv_raw(Duration::from_millis(30));
    }
    let st = rig.fresh_stats();
    assert_eq!(st["udp_flows"], 4);
    assert_eq!(st["udp_evicted"], 1, "four flows, room for three");
    assert_eq!(st["udp_open"], 3);
    std::thread::sleep(Duration::from_millis(2500));
    let st = rig.fresh_stats();
    assert_eq!(st["udp_open"], 0);
    assert_eq!(st["udp_expired"], 3);
}

#[test]
fn a_full_queue_drops_the_newest_datagrams() {
    let port = udp_echo();
    let limits = Limits {
        udp_queue: 8,
        ..Limits::default()
    };
    // 8 kbps up: a 100-byte datagram every 100 ms, so a burst of 50 overflows the queue.
    let shape = Shape {
        up_kbps: 8,
        ..Shape::default()
    };
    let rig = Rig::start(shape, limits);
    for i in 0..50u8 {
        rig.send_raw(
            &packet::build_udp(app_addr(false, 7000), far(port, false), &[i; 100]).unwrap(),
        );
    }
    let st = rig.fresh_stats();
    assert!(st["udp_dropped"] >= 40, "{st:?}");
    let got = rig.recv_raw(Duration::from_millis(500));
    // What was queued is the oldest: the first datagrams of the burst.
    let first = udp_reply(&got[0]).unwrap().2;
    assert_eq!(first[0], 0);
}

#[test]
fn a_dns_flow_closes_with_its_answer() {
    let port = udp_echo();
    DNS_PORT.store(port, std::sync::atomic::Ordering::SeqCst);
    let limits = Limits {
        max_udp_flows: 8,
        ..Limits::default()
    };
    let rig = Rig::start(Shape::default(), limits);
    // A live flow, then 20 lookups in bursts of 5: answered ones close, so none evicts it.
    let live = udp_echo();
    rig.send_raw(&packet::build_udp(app_addr(false, 7100), far(live, false), b"quic").unwrap());
    rig.recv_raw(Duration::from_millis(50));
    let mut answered = 0;
    for burst in 0..4 {
        for p in 0..5 {
            let from = app_addr(false, 8000 + burst * 5 + p);
            rig.send_raw(&packet::build_udp(from, far(53, false), b"q").unwrap());
        }
        answered += rig.recv_raw(Duration::from_millis(150)).len();
    }
    assert_eq!(answered, 20, "every lookup answered");
    let st = rig.fresh_stats();
    assert_eq!(st["udp_evicted"], 0);
    assert_eq!(st["udp_open"], 1, "only the live flow is left");
}
