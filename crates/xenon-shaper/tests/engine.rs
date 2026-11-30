//! The loop itself: the probe, what it drops, changing the shape live, and stopping.

mod common;

use std::time::{Duration, Instant};

use common::*;
use xenon_shaper::{packet, Limits, Shape};

fn probe(v6: bool, nonce: u64) -> Vec<u8> {
    let mut payload = packet::PROBE_MAGIC.to_vec();
    payload.extend_from_slice(&nonce.to_be_bytes());
    let dst = if v6 {
        std::net::SocketAddr::new(packet::PROBE_V6.into(), packet::PROBE_PORT)
    } else {
        std::net::SocketAddr::new(packet::PROBE_V4.into(), packet::PROBE_PORT)
    };
    packet::build_udp(app_addr(v6, 50000), dst, &payload).unwrap()
}

#[test]
fn the_probe_is_recognised_and_never_relayed() {
    let rig = Rig::start(Shape::default(), Limits::default());
    rig.control.expect_probe(0xfeed);
    rig.send_raw(&probe(false, 0xbad));
    assert!(rig.recv_raw(Duration::from_millis(100)).is_empty());
    assert_eq!(rig.control.probes_seen(), 0, "a wrong nonce does not count");
    rig.send_raw(&probe(false, 0xfeed));
    rig.send_raw(&probe(true, 0xfeed));
    assert!(rig.recv_raw(Duration::from_millis(100)).is_empty());
    assert_eq!(rig.control.probes_seen(), 3);
    assert!(
        rig.opened.lock().unwrap().is_empty(),
        "nothing left the phone"
    );
    assert_eq!(rig.fresh_stats()["udp_flows"], 0);
}

#[test]
fn icmp_fragments_and_garbage_are_dropped_and_counted() {
    let rig = Rig::start(Shape::default(), Limits::default());
    // An ICMP echo request to 203.0.113.10.
    let mut icmp = vec![
        0x45, 0, 0, 28, 0, 0, 0, 0, 64, 1, 0, 0, 198, 18, 0, 2, 203, 0, 113, 10,
    ];
    icmp.extend_from_slice(&[8, 0, 0, 0, 0, 1, 0, 1]);
    rig.send_raw(&icmp);
    let mut frag = packet::build_udp(app_addr(false, 1), far(53, false), b"q").unwrap();
    frag[6] = 0x20; // more fragments
    rig.send_raw(&frag);
    rig.send_raw(&[0x60, 0, 0]);
    let mut v6frag = packet::build_udp(app_addr(true, 1), far(53, true), b"q").unwrap();
    v6frag[6] = 44;
    rig.send_raw(&v6frag);
    assert!(
        rig.recv_raw(Duration::from_millis(100)).is_empty(),
        "no fake replies"
    );
    let st = rig.fresh_stats();
    assert_eq!(st["drop_protocol"], 1);
    assert_eq!(st["drop_fragment"], 2);
    assert_eq!(st["drop_malformed"], 1);
    assert!(rig.opened.lock().unwrap().is_empty());
}

fn udp_rtt(rig: &Rig, port: u16) -> Duration {
    let t0 = Instant::now();
    rig.send_raw(&packet::build_udp(app_addr(false, 9300), far(port, false), b"t").unwrap());
    while rig.recv_raw(Duration::from_millis(1)).is_empty() {
        assert!(t0.elapsed() < Duration::from_secs(3));
    }
    t0.elapsed()
}

#[test]
fn a_new_shape_takes_effect_without_a_restart() {
    let port = udp_echo();
    let rig = Rig::start(Shape::default(), Limits::default());
    assert!(udp_rtt(&rig, port) < Duration::from_millis(50));
    rig.control.set_shape(Shape {
        latency_ms: 300,
        ..Shape::default()
    });
    let r = udp_rtt(&rig, port);
    assert!(
        r >= Duration::from_millis(290) && r < Duration::from_millis(360),
        "{r:?}"
    );
    rig.control.set_shape(Shape::default());
    assert!(udp_rtt(&rig, port) < Duration::from_millis(50));
}

#[test]
fn stop_is_prompt_while_idle() {
    let rig = Rig::start(Shape::default(), Limits::default());
    std::thread::sleep(Duration::from_millis(100));
    let t0 = Instant::now();
    rig.stop();
    assert!(
        t0.elapsed() < Duration::from_millis(100),
        "{:?}",
        t0.elapsed()
    );
}
