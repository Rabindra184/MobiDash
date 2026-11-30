//! The TCP terminator against real loopback servers, the app played by its own smoltcp.

mod common;

use std::io::{Read, Write};
use std::net::{Shutdown, TcpStream};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

use common::*;
use smoltcp::socket::tcp::State;
use xenon_shaper::{Limits, Shape};

const W: Duration = Duration::from_secs(10);

fn pattern(i: usize) -> u8 {
    (i % 251) as u8
}

fn echo_round_trip(v6: bool) {
    let port = tcp_server(echo);
    let rig = Rig::start(Shape::default(), Limits::default());
    let mut app = App::new(&rig);
    let h = app.connect(far(port, v6), 64 * 1024);
    assert!(
        app.until(W, |a| a.state(h) == State::Established),
        "connects"
    );
    let data: Vec<u8> = (0..200_000).map(pattern).collect();
    let mut sent = 0;
    let mut got = Vec::new();
    let mut buf = vec![0u8; 65536];
    assert!(app.until(W, |a| {
        let s = a.sock(h);
        if sent < data.len() && s.can_send() {
            sent += s.send_slice(&data[sent..]).unwrap();
        }
        while s.can_recv() {
            let n = s.recv_slice(&mut buf).unwrap();
            got.extend_from_slice(&buf[..n]);
        }
        got.len() == data.len()
    }));
    assert_eq!(got, data, "every byte back, in order");
    app.sock(h).close();
    // The server sees our FIN and closes too; both sides end.
    assert!(app.until(W, |a| matches!(a.state(h), State::TimeWait | State::Closed)));
    let st = rig.fresh_stats();
    assert_eq!(st["tcp_opened"], 1);
    assert_eq!(st["tcp_bytes_up"], data.len() as u64);
    assert_eq!(st["tcp_bytes_down"], data.len() as u64);
    assert_eq!(st["upstream_errors"], 0);
    let opened = rig.opened.lock().unwrap().clone();
    assert_eq!(
        opened,
        vec![far(port, v6)],
        "the upstream went to where the app dialled"
    );
}

#[test]
fn relays_both_ways_and_closes_over_ipv4() {
    echo_round_trip(false);
}

#[test]
fn relays_both_ways_and_closes_over_ipv6() {
    if !has_ipv6_loopback() {
        eprintln!("no IPv6 loopback here; skipped");
        return;
    }
    echo_round_trip(true);
}

#[test]
fn holds_the_syn_until_upstream_answers_and_refuses_with_rst() {
    let rig = Rig::start(Shape::default(), Limits::default());
    let mut app = App::new(&rig);
    let h = app.connect(far(closed_port(), false), 4096);
    let t0 = Instant::now();
    assert!(
        app.until(W, |a| a.state(h) == State::Closed),
        "RST ends the connect"
    );
    assert!(t0.elapsed() < Duration::from_secs(2));
    let st = rig.fresh_stats();
    assert_eq!(st["tcp_refused"], 1);
    assert_eq!(st["tcp_opened"], 0);
}

#[test]
fn a_silent_upstream_is_reset_after_the_connect_timeout() {
    let limits = Limits {
        connect_timeout: Duration::from_millis(400),
        ..Limits::default()
    };
    let rig = Rig::start(Shape::default(), limits);
    let mut app = App::new(&rig);
    let t0 = Instant::now();
    let h = app.connect(far(SILENT_PORT, false), 4096);
    // Held, not answered: no SYN-ACK before the timeout.
    assert!(!app.until(Duration::from_millis(250), |a| a.state(h) != State::SynSent));
    assert!(app.until(W, |a| a.state(h) == State::Closed));
    let took = t0.elapsed();
    assert!(
        took >= Duration::from_millis(400) && took < Duration::from_secs(3),
        "{took:?}"
    );
    assert_eq!(rig.fresh_stats()["tcp_timeouts"], 1);
}

#[test]
fn an_upload_to_a_slow_upstream_arrives_whole() {
    let (tx, rx) = mpsc::channel();
    let port = tcp_server(move |mut s: TcpStream| {
        let mut buf = [0u8; 8192];
        let mut all = Vec::new();
        loop {
            std::thread::sleep(Duration::from_millis(2));
            match s.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => all.extend_from_slice(&buf[..n]),
            }
        }
        let _ = tx.send(all);
    });
    let rig = Rig::start(Shape::default(), Limits::default());
    let mut app = App::new(&rig);
    let h = app.connect(far(port, false), 128 * 1024);
    let data: Vec<u8> = (0..3_000_000).map(pattern).collect();
    let mut sent = 0;
    assert!(app.until(Duration::from_secs(60), |a| {
        let s = a.sock(h);
        if s.state() == State::Established && sent < data.len() && s.can_send() {
            sent += s.send_slice(&data[sent..]).unwrap();
        }
        if sent == data.len() && s.send_queue() == 0 {
            s.close();
            return true;
        }
        false
    }));
    // Keep the app's stack running until the server has read everything and our FIN.
    let mut all = None;
    assert!(app.until(Duration::from_secs(60), |_| {
        all = rx.try_recv().ok();
        all.is_some()
    }));
    let all = all.unwrap();
    assert_eq!(all.len(), data.len());
    assert!(all == data, "content intact");
}

#[test]
fn a_download_to_a_slow_reader_arrives_whole() {
    const N: usize = 3_000_000;
    let port = tcp_server(|mut s: TcpStream| {
        let data: Vec<u8> = (0..N).map(pattern).collect();
        let _ = s.write_all(&data);
        let _ = s.shutdown(Shutdown::Write);
        let _ = s.read(&mut [0u8; 1]);
    });
    let rig = Rig::start(Shape::default(), Limits::default());
    let mut app = App::new(&rig);
    let h = app.connect(far(port, false), 64 * 1024);
    let mut got = Vec::with_capacity(N);
    let mut buf = vec![0u8; 8192];
    let mut last_read = Instant::now();
    assert!(app.until(Duration::from_secs(60), |a| {
        let s = a.sock(h);
        // A slow reader: one small read every 2 ms.
        if last_read.elapsed() >= Duration::from_millis(2) && s.can_recv() {
            let n = s.recv_slice(&mut buf).unwrap();
            got.extend_from_slice(&buf[..n]);
            last_read = Instant::now();
        }
        s.state() != State::SynSent && !s.may_recv() && !s.can_recv()
    }));
    assert_eq!(got.len(), N);
    assert!(got.iter().enumerate().all(|(i, b)| *b == pattern(i)));
    let st = rig.fresh_stats();
    assert_eq!(st["tcp_bytes_down"], N as u64);
}

#[test]
fn an_app_reset_closes_the_upstream_and_an_upstream_reset_reaches_the_app() {
    let (tx, rx) = mpsc::channel();
    let port = tcp_server(move |mut s: TcpStream| {
        let chunk = [7u8; 16384];
        loop {
            if s.write_all(&chunk).is_err() {
                let _ = tx.send("closed");
                return;
            }
        }
    });
    let rig = Rig::start(Shape::default(), Limits::default());
    let mut app = App::new(&rig);
    let h = app.connect(far(port, false), 64 * 1024);
    assert!(app.until(W, |a| a.sock(h).can_recv()));
    app.sock(h).abort();
    app.poll();
    assert_eq!(rx.recv_timeout(W), Ok("closed"), "the upstream saw the end");
    assert!(app.until(W, |_| rig.stats().get("tcp_open") == Some(&0)));

    // The other way: the server resets mid-transfer.
    let port = tcp_server(|s: TcpStream| {
        let _ = (&s).write_all(&[1u8; 50_000]);
        socket2::SockRef::from(&s)
            .set_linger(Some(Duration::ZERO))
            .unwrap();
        drop(s);
    });
    let h = app.connect(far(port, false), 4096);
    let ok = app.until(W, |a| a.state(h) == State::Closed);
    assert!(
        ok,
        "the app's connection ends: {:?} {:?}",
        app.state(h),
        rig.stats()
    );
}

#[test]
fn sixteen_parallel_connects_to_one_endpoint_each_get_their_own_connection() {
    let port = tcp_server(echo);
    let rig = Rig::start(Shape::default(), Limits::default());
    let mut app = App::new(&rig);
    let hs: Vec<_> = (0..16)
        .map(|_| app.connect(far(port, false), 8192))
        .collect();
    assert!(app.until(W, |a| hs.iter().all(|h| a.state(*h) == State::Established)));
    for (i, h) in hs.iter().enumerate() {
        app.sock(*h)
            .send_slice(format!("conn-{i:02}").as_bytes())
            .unwrap();
    }
    let mut got = vec![Vec::new(); 16];
    assert!(app.until(W, |a| {
        for (i, h) in hs.iter().enumerate() {
            let s = a.sock(*h);
            let mut b = [0u8; 64];
            while s.can_recv() {
                let n = s.recv_slice(&mut b).unwrap();
                got[i].extend_from_slice(&b[..n]);
            }
        }
        got.iter().all(|g| g.len() == 7)
    }));
    for (i, g) in got.iter().enumerate() {
        assert_eq!(
            g,
            format!("conn-{i:02}").as_bytes(),
            "no crossed connections"
        );
    }
    assert_eq!(rig.fresh_stats()["tcp_opened"], 16);
}

#[test]
fn held_syns_and_connections_are_capped_with_rst() {
    let limits = Limits {
        max_held_syns: 2,
        max_conns: 3,
        connect_timeout: Duration::from_secs(30),
        ..Limits::default()
    };
    let rig = Rig::start(Shape::default(), limits);
    let mut app = App::new(&rig);
    let held: Vec<_> = (0..3)
        .map(|_| app.connect(far(SILENT_PORT, false), 4096))
        .collect();
    assert!(
        app.until(W, |a| a.state(held[2]) == State::Closed),
        "the third held SYN is reset"
    );
    assert_eq!(app.state(held[0]), State::SynSent);
    assert_eq!(rig.fresh_stats()["tcp_capped"], 1);
    drop(app);
    drop(rig);

    // Connections: held SYNs count against the cap too.
    let limits = Limits {
        max_held_syns: 8,
        max_conns: 3,
        connect_timeout: Duration::from_secs(30),
        ..Limits::default()
    };
    let rig = Rig::start(Shape::default(), limits);
    let mut app = App::new(&rig);
    let port = tcp_server(echo);
    let a = app.connect(far(port, false), 4096);
    assert!(app.until(W, |x| x.state(a) == State::Established));
    let _held: Vec<_> = (0..2)
        .map(|_| app.connect(far(SILENT_PORT, false), 4096))
        .collect();
    app.until(Duration::from_millis(200), |_| false);
    let b = app.connect(far(port, false), 4096);
    assert!(
        app.until(W, |x| x.state(b) == State::Closed),
        "one over the cap is reset"
    );
    assert_eq!(app.state(a), State::Established);
    assert_eq!(rig.fresh_stats()["tcp_capped"], 1);
}

#[test]
fn a_connection_closed_by_the_server_lingers_in_time_wait_then_is_counted_closed() {
    let served = Arc::new(AtomicUsize::new(0));
    let s2 = served.clone();
    let port = tcp_server(move |mut s: TcpStream| {
        let _ = s.write_all(b"bye");
        s2.fetch_add(1, Ordering::SeqCst);
        // Server closes first: the relay's smoltcp side closes first towards the app.
    });
    let rig = Rig::start(Shape::default(), Limits::default());
    let mut app = App::new(&rig);
    let h = app.connect(far(port, false), 4096);
    let mut got = Vec::new();
    assert!(app.until(W, |a| {
        let s = a.sock(h);
        let mut b = [0u8; 16];
        while s.can_recv() {
            let n = s.recv_slice(&mut b).unwrap();
            got.extend_from_slice(&b[..n]);
        }
        s.state() != State::SynSent && !s.may_recv()
    }));
    assert_eq!(got, b"bye");
    app.sock(h).close();
    assert!(app.until(W, |a| a.state(h) == State::Closed));
    // The relay's side did the active close and waits in TimeWait, its upstream already gone.
    let st = rig.fresh_stats();
    assert_eq!(
        (st["tcp_open"], st["tcp_time_wait"]),
        (0, 1),
        "TimeWait kept, upstream closed"
    );
    assert_eq!(st["upstream_errors"], 0);
    assert_eq!(served.load(Ordering::SeqCst), 1);
}

#[test]
fn connections_in_time_wait_hold_no_upstream_and_do_not_count_against_the_cap() {
    let port = tcp_server(|mut s: TcpStream| {
        let _ = s.write_all(b"bye");
    });
    let limits = Limits {
        max_conns: 2,
        ..Limits::default()
    };
    let rig = Rig::start(Shape::default(), limits);
    let mut app = App::new(&rig);
    for round in 0..5 {
        let h = app.connect(far(port, false), 4096);
        assert!(
            app.until(W, |a| {
                let s = a.sock(h);
                let mut b = [0u8; 16];
                while s.can_recv() {
                    let _ = s.recv_slice(&mut b);
                }
                if s.state() == State::CloseWait {
                    s.close();
                }
                s.state() == State::Closed
            }),
            "round {round} connects and closes, not capped"
        );
    }
    let st = rig.fresh_stats();
    assert_eq!(st["tcp_capped"], 0);
    assert_eq!(st["tcp_opened"], 5);
    assert_eq!(st["tcp_open"], 0);
}

#[test]
fn a_connect_the_app_cancels_mid_handshake_does_not_block_the_next_one_to_that_endpoint() {
    let port = tcp_server(echo);
    // A round trip long enough that the app gives up before the SYN-ACK arrives.
    let shape = Shape {
        latency_ms: 300,
        ..Shape::default()
    };
    let rig = Rig::start(shape, Limits::default());
    let mut app = App::new(&rig);
    let first = app.connect(far(port, false), 4096);
    app.poll();
    // The app cancels its connect: the SYN-ACK finds no socket and the app's stack answers RST,
    // which smoltcp takes back to Listen.
    app.sock(first).abort();
    app.until(Duration::from_millis(1200), |_| false);
    let t0 = Instant::now();
    let second = app.connect(far(port, false), 4096);
    assert!(
        app.until(W, |a| a.state(second) == State::Established),
        "the next connect to the same host and port goes through"
    );
    assert!(t0.elapsed() < Duration::from_secs(3), "{:?}", t0.elapsed());
    // The cancelled one's upstream is closed and its listener gone.
    assert!(app.until(W, |_| rig.stats().get("tcp_open") == Some(&1)));
    assert_eq!(rig.fresh_stats()["tcp_abandoned"], 1);
}

#[test]
fn time_wait_connections_are_bounded() {
    let port = tcp_server(|mut s: TcpStream| {
        let _ = s.write_all(b"bye");
    });
    let limits = Limits {
        max_time_wait: 2,
        ..Limits::default()
    };
    let rig = Rig::start(Shape::default(), limits);
    let mut app = App::new(&rig);
    for round in 0..5 {
        let h = app.connect(far(port, false), 4096);
        assert!(
            app.until(W, |a| {
                let s = a.sock(h);
                let mut b = [0u8; 16];
                while s.can_recv() {
                    let _ = s.recv_slice(&mut b);
                }
                if s.state() == State::CloseWait {
                    s.close();
                }
                s.state() == State::Closed
            }),
            "round {round} connects and closes"
        );
    }
    // The server closed first each time, so the relay's side is the one in TimeWait (10 s):
    // only the newest two are kept, the rest ended early.
    let st = rig.fresh_stats();
    assert_eq!(st["tcp_opened"], 5);
    assert_eq!(st["tcp_time_wait"], 2);
    assert_eq!(st["tcp_time_wait_dropped"], 3);
}
