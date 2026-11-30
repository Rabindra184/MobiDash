//! Its own test binary, so no other test opens fds while this one counts them.

mod common;

use std::time::Duration;

use common::*;
use smoltcp::socket::tcp::State;
use xenon_shaper::{packet, Limits, Shape};

#[test]
fn shutdown_leaves_no_fds_behind() {
    let tcp_port = tcp_server(echo);
    let udp_port = udp_echo();
    std::thread::sleep(Duration::from_millis(50));
    let before = open_fds();
    {
        let rig = Rig::start(Shape::default(), Limits::default());
        let mut app = App::new(&rig);
        let hs: Vec<_> = (0..5)
            .map(|_| app.connect(far(tcp_port, false), 4096))
            .collect();
        assert!(app.until(Duration::from_secs(10), |a| hs
            .iter()
            .all(|h| a.state(*h) == State::Established)));
        for p in 0..5 {
            rig.send_raw(
                &packet::build_udp(app_addr(false, 7000 + p), far(udp_port, false), b"x").unwrap(),
            );
        }
        rig.recv_raw(Duration::from_millis(100));
        let st = rig.fresh_stats();
        assert_eq!((st["tcp_open"], st["udp_open"]), (5, 5));
        drop(app);
        rig.stop();
    }
    // The echo servers' threads may still be closing their ends.
    std::thread::sleep(Duration::from_millis(200));
    assert_eq!(
        open_fds(),
        before,
        "every upstream socket, the tun and the wake pipe closed"
    );
}
