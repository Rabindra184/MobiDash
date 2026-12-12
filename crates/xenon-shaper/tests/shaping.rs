//! Delay, rate and loss, end to end through the engine.

mod common;

use std::io::{Read, Write};
use std::net::TcpStream;
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

use common::*;
use smoltcp::socket::tcp::State;
use xenon_shaper::{packet, Limits, Shape};

const W: Duration = Duration::from_secs(20);

fn shape(up: u64, down: u64, latency: u64) -> Shape {
    Shape {
        up_kbps: up,
        down_kbps: down,
        latency_ms: latency,
        loss_ppm: 0,
    }
}

/// A shared CI runner can stall the test's own threads, which only ever makes a round trip
/// longer or a transfer slower. So the side the shaper controls (never less delay, never more
/// rate) stays tight, and the other side allows for a loaded machine.
const STALL: Duration = Duration::from_millis(150);

/// Every test here times real delays and rates, and each runs an engine thread, a 300 µs poll
/// loop and server threads. Run side by side on a runner with few cores (macOS CI has three),
/// they starve one another: the engine wakes late, and the shaper forgives only 5 ms of
/// lateness, so it really does deliver less. So they take turns, and a test measures the
/// shaper rather than its neighbours.
fn alone() -> MutexGuard<'static, ()> {
    static TURN: Mutex<()> = Mutex::new(());
    // A failed test poisons the lock; the next must still run.
    TURN.lock().unwrap_or_else(|e| e.into_inner())
}

fn at_least(got: Duration, want: Duration, slack: Duration) -> bool {
    got + slack >= want && got <= want + STALL
}

/// Every sample carries the whole added delay: the shaper's side, never less. A stall only
/// lengthens a sample, so how much the shaper added is judged on the median: one stalled
/// sample (seen on CI: 411 ms among 208-246 ms) does not decide.
fn latency_added(what: &str, samples: &[Duration], want: Duration, slack: Duration) {
    for r in samples {
        assert!(
            *r + slack >= want,
            "{what}: less than the latency: {samples:?}"
        );
    }
    let mut sorted = samples.to_vec();
    sorted.sort();
    assert!(
        at_least(sorted[sorted.len() / 2], want, slack),
        "{what}: median: {samples:?}"
    );
}

/// A rate in bytes a second, measured by `attempt` up to three times, each on a fresh engine.
/// Every attempt must stay within `over` of `want`: the shaper's side, since load never makes a
/// transfer faster. One attempt must come within 15% below it: the shaper forgives only 5 ms of
/// lateness, so a stalled runner really does deliver less now and then (seen on CI: 83% of the
/// rate), while a shaper set too slow is too slow every time.
fn rate_holds(what: &str, want: f64, over: f64, mut attempt: impl FnMut() -> (f64, String)) {
    let mut slow = Vec::new();
    for _ in 0..3 {
        let (got, seen) = attempt();
        assert!(
            got <= want * (1.0 + over),
            "{what}: faster than {want} B/s: {seen}"
        );
        if got >= want * 0.85 {
            return;
        }
        // Kept in the test's output (`--show-output`), so a shaper that is slow one time in
        // three leaves a trace even when a later attempt passes.
        eprintln!("{what}: slow attempt, retrying: {seen}");
        slow.push(seen);
    }
    panic!("{what}: slower than {want} B/s every time: {slow:?}");
}

#[test]
fn latency_is_added_round_trip_half_each_way() {
    let _alone = alone();
    let port = udp_echo();
    let rig = Rig::start(shape(0, 0, 200), Limits::default());
    let mut rtts = Vec::new();
    for i in 0..5u8 {
        let t0 = Instant::now();
        rig.send_raw(&packet::build_udp(app_addr(false, 9000), far(port, false), &[i]).unwrap());
        loop {
            let got = rig.recv_raw(Duration::from_millis(2));
            if !got.is_empty() {
                break;
            }
            assert!(t0.elapsed() < Duration::from_secs(2));
        }
        rtts.push(t0.elapsed());
    }
    latency_added(
        "round trip",
        &rtts,
        Duration::from_millis(200),
        Duration::from_millis(30),
    );
}

#[test]
fn tcp_connect_and_each_round_trip_grow_by_the_latency() {
    let _alone = alone();
    let port = tcp_server(echo);
    let rig = Rig::start(shape(0, 0, 200), Limits::default());
    let mut app = App::new(&rig);
    let (want, slack) = (Duration::from_millis(200), Duration::from_millis(40));
    let mut connects = Vec::new();
    let mut h = None;
    for _ in 0..3 {
        let t0 = Instant::now();
        let c = app.connect(far(port, false), 8192);
        assert!(app.until(W, |a| a.state(c) == State::Established));
        connects.push(t0.elapsed());
        h = Some(c);
    }
    latency_added("connect", &connects, want, slack);
    let h = h.unwrap();
    let mut rtts = Vec::new();
    for _ in 0..5 {
        let t1 = Instant::now();
        app.sock(h).send_slice(b"ping").unwrap();
        assert!(app.until(W, |a| a.sock(h).recv_queue() == 4));
        rtts.push(t1.elapsed());
        app.sock(h).recv_slice(&mut [0u8; 4]).unwrap();
    }
    latency_added("round trip", &rtts, want, slack);
}

/// Bytes per second over the transfer, from its first byte to its last.
fn download_rate(rig: &Rig, n: usize) -> f64 {
    let port = tcp_server(move |mut s: TcpStream| {
        let _ = s.write_all(&vec![3u8; n]);
        let _ = s.read(&mut [0u8; 1]);
    });
    let mut app = App::new(rig);
    let h = app.connect(far(port, false), 256 * 1024);
    let mut got = 0usize;
    let mut first: Option<(Instant, usize)> = None;
    let mut buf = vec![0u8; 65536];
    assert!(app.until(Duration::from_secs(60), |a| {
        let s = a.sock(h);
        while s.can_recv() {
            got += s.recv_slice(&mut buf).unwrap();
        }
        // The clock starts after everything the first poll found: had the test stalled before
        // it, those bytes came in over time the clock never saw, and the rate would read high.
        if first.is_none() && got > 0 {
            first = Some((Instant::now(), got));
        }
        got == n
    }));
    let (t, at) = first.unwrap();
    (n - at) as f64 / t.elapsed().as_secs_f64()
}

fn upload_rate(rig: &Rig, n: usize) -> f64 {
    let (tx, rx) = std::sync::mpsc::channel();
    let port = tcp_server(move |mut s: TcpStream| {
        let mut buf = vec![0u8; 65536];
        let mut got = 0;
        let mut first: Option<(Instant, usize)> = None;
        while got < n {
            match s.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(k) => {
                    got += k;
                    if first.is_none() {
                        // As for downloads: what already waits in the socket came in over time
                        // the clock would not see, so it is read before the clock starts.
                        let _ = s.set_nonblocking(true);
                        while let Ok(k @ 1..) = s.read(&mut buf) {
                            got += k;
                        }
                        let _ = s.set_nonblocking(false);
                        first = Some((Instant::now(), got));
                    }
                }
            }
        }
        let (t, at) = first.unwrap();
        let _ = tx.send((n - at) as f64 / t.elapsed().as_secs_f64());
    });
    let mut app = App::new(rig);
    let h = app.connect(far(port, false), 256 * 1024);
    let data = vec![5u8; n];
    let mut sent = 0;
    let mut rate = None;
    assert!(app.until(Duration::from_secs(60), |a| {
        let s = a.sock(h);
        if s.state() == State::Established && sent < n && s.can_send() {
            sent += s.send_slice(&data[sent..]).unwrap();
        }
        rate = rx.try_recv().ok();
        rate.is_some()
    }));
    rate.unwrap()
}

#[test]
fn the_rate_holds_within_two_percent_each_way() {
    let _alone = alone();
    let link = shape(4000, 8000, 0);
    rate_holds("down", 1_000_000.0, 0.02, || {
        let down = download_rate(&Rig::start(link, Limits::default()), 2_000_000);
        (down, format!("{down:.0} B/s"))
    });
    rate_holds("up", 500_000.0, 0.02, || {
        let up = upload_rate(&Rig::start(link, Limits::default()), 1_000_000);
        (up, format!("{up:.0} B/s"))
    });
}

#[test]
fn delay_and_rate_together() {
    let _alone = alone();
    rate_holds("delayed down", 500_000.0, 0.03, || {
        let down = download_rate(
            &Rig::start(shape(0, 4000, 100), Limits::default()),
            1_000_000,
        );
        (down, format!("{down:.0} B/s"))
    });
}

/// One bucket per direction, shared: TCP and UDP together never pass the link's rate (two
/// buckets would let ~1.5x through), and UDP is not starved by a busy TCP download.
///
/// Bytes are counted as the app reads them, over the time actually measured rather than a
/// nominal window, and UDP's part is a fraction of what was delivered: a stalled runner then
/// delivers less (the loaded side, which `rate_holds` allows for) without moving UDP's share.
/// The exact split of one bucket between two takers is checked on a virtual clock in
/// `shape.rs`; here the engine's own scheduling decides who asks first, so the floor is loose.
#[test]
fn tcp_and_udp_share_one_link_rate() {
    let _alone = alone();
    rate_holds("one link", 500_000.0, 0.05, || {
        let tcp_port = tcp_server(|mut s: TcpStream| {
            let _ = s.write_all(&vec![1u8; 4_000_000]);
            let _ = s.read(&mut [0u8; 1]);
        });
        let udp_port = udp_echo();
        let rig = Rig::start(shape(0, 4000, 0), Limits::default());
        let mut app = App::new(&rig);
        let h = app.connect(far(tcp_port, false), 128 * 1024);
        assert!(app.until(W, |a| a.state(h) == State::Established));
        let start = Instant::now();
        let window = Duration::from_millis(2000);
        let (mut tcp_bytes, mut udp_bytes) = (0usize, 0usize);
        let mut measured = Duration::ZERO;
        let mut buf = vec![0u8; 65536];
        let mut next_send = Instant::now();
        app.until(window + Duration::from_millis(50), |a| {
            if Instant::now() >= next_send {
                // 1000 bytes every 4 ms each way: 250 kB/s of UDP, half the link.
                let p =
                    packet::build_udp(app_addr(false, 9100), far(udp_port, false), &[9u8; 1000])
                        .unwrap();
                let _ = rig.app.send(&p);
                next_send += Duration::from_millis(4);
            }
            let elapsed = start.elapsed();
            if elapsed >= window {
                return false;
            }
            measured = elapsed;
            let s = a.sock(h);
            while s.can_recv() {
                tcp_bytes += s.recv_slice(&mut buf).unwrap();
            }
            while let Some(p) = a.dev.udp_in.pop_front() {
                udp_bytes += udp_reply(&p).map(|r| r.2.len()).unwrap_or(0);
            }
            false
        });
        let st = rig.fresh_stats();
        let delivered = tcp_bytes + udp_bytes;
        let rate = delivered as f64 / measured.as_secs_f64();
        let udp_share = udp_bytes as f64 / delivered as f64;
        let seen = format!(
            "tcp {tcp_bytes} + udp {udp_bytes} in {measured:?} ({rate:.0} B/s, UDP {:.1}%); \
             engine tcp_bytes_down={} udp_bytes_down={} udp_dropped={}",
            udp_share * 100.0,
            st["tcp_bytes_down"],
            st["udp_bytes_down"],
            st["udp_dropped"],
        );
        // Taking turns at a shared bucket, each UDP grant is one 1000-byte datagram and each TCP
        // grant 10 ms of the rate (5000 bytes): about 1/6 for UDP when they alternate fairly.
        assert!(udp_share >= 0.10, "UDP got a real share: {seen}");
        (rate, seen)
    });
}

#[test]
fn udp_loss_lands_at_its_figure_with_a_fixed_seed() {
    let _alone = alone();
    let port = udp_echo();
    let rig = Rig::start(
        Shape {
            loss_ppm: 50_000,
            ..Shape::default()
        },
        Limits::default(),
    );
    let mut replies = 0;
    for burst in 0..40 {
        for i in 0..100u16 {
            let n = (burst * 100 + i).to_be_bytes();
            rig.send_raw(&packet::build_udp(app_addr(false, 9200), far(port, false), &n).unwrap());
        }
        replies += rig.recv_raw(Duration::from_millis(15)).len();
    }
    replies += rig.recv_raw(Duration::from_millis(200)).len();
    let st = rig.stop();
    let lost = st["udp_lost"] as f64;
    // Each datagram is decided going up; each that reached the echo is decided again coming back.
    let decisions = 4000.0 + st["udp_bytes_up"] as f64 / 2.0;
    let rate = lost / decisions;
    assert!((0.04..=0.06).contains(&rate), "loss {rate}, {st:?}");
    // About 0.95² of round trips survive.
    assert!((3450..=3800).contains(&replies), "{replies}");
}
