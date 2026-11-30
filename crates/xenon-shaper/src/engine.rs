//! The one loop that owns the tun: it reads every packet, holds TCP SYNs while their upstream
//! connects, hands TCP to smoltcp, relays UDP itself, recognises the agent's probe, drops
//! everything else (counted), and sleeps in `poll` until a socket, a timer or the wake pipe
//! needs it. `poll`, not epoll, so the same code runs in the host tests on macOS.

use std::fmt::Write as _;
use std::io;
use std::net::SocketAddr;
use std::os::fd::RawFd;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use crate::limits::Limits;
use crate::net::Upstream;
use crate::packet::{self, Drop};
use crate::shape::{Shape, Shaper};
use crate::tcp::{pollfd, Key, TcpRelay};
use crate::tun::Tun;
use crate::udp::UdpRelay;

/// Packets read from the tun per loop before the rest of the loop gets a turn.
const READS_PER_LOOP: usize = 512;
const IDLE_WAIT: Duration = Duration::from_millis(250);
const STATS_EVERY: Duration = Duration::from_millis(200);

/// Counters only: never an address, a port or a host name (ADR-0049).
#[derive(Debug, Default, Clone)]
pub struct Stats {
    pub tun_rx: u64,
    pub tcp_opened: u64,
    pub tcp_refused: u64,
    pub tcp_timeouts: u64,
    pub tcp_capped: u64,
    pub tcp_max_open: u64,
    /// Listeners ended because the app reset (or never finished) their handshake.
    pub tcp_abandoned: u64,
    /// TimeWait connections ended early beyond `Limits::max_time_wait`.
    pub tcp_time_wait_dropped: u64,
    pub syn_dup: u64,
    pub protect_failed: u64,
    pub upstream_errors: u64,
    pub tcp_bytes_up: u64,
    pub tcp_bytes_down: u64,
    pub udp_flows: u64,
    pub udp_evicted: u64,
    pub udp_expired: u64,
    pub udp_bytes_up: u64,
    pub udp_bytes_down: u64,
    pub udp_dropped: u64,
    pub udp_lost: u64,
    pub udp_errors: u64,
    pub drop_malformed: u64,
    pub drop_fragment: u64,
    pub drop_protocol: u64,
    pub probes: u64,
}

/// What other threads (the agent's JNI calls, the tests) share with a running loop.
pub struct Control {
    stop: AtomicBool,
    shape: Mutex<Option<Shape>>,
    probe_nonce: AtomicU64,
    /// Bit 0: the IPv4 probe with the expected nonce was seen; bit 1: the IPv6 one.
    probes_seen: AtomicU32,
    stats: Mutex<String>,
    refresh: AtomicBool,
    wake_r: RawFd,
    wake_w: RawFd,
}

impl Control {
    pub fn new() -> io::Result<Control> {
        let mut fds = [0 as libc::c_int; 2];
        // SAFETY: fds is a valid out-array of two ints.
        if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
            return Err(io::Error::last_os_error());
        }
        for fd in fds {
            // SAFETY: fcntl on fds we own.
            unsafe {
                libc::fcntl(
                    fd,
                    libc::F_SETFL,
                    libc::fcntl(fd, libc::F_GETFL) | libc::O_NONBLOCK,
                );
                libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC);
            }
        }
        Ok(Control {
            stop: AtomicBool::new(false),
            shape: Mutex::new(None),
            probe_nonce: AtomicU64::new(0),
            probes_seen: AtomicU32::new(0),
            stats: Mutex::new(String::new()),
            refresh: AtomicBool::new(false),
            wake_r: fds[0],
            wake_w: fds[1],
        })
    }

    fn wake(&self) {
        // SAFETY: one byte from a valid buffer; a full pipe already means "wake up".
        unsafe { libc::write(self.wake_w, [1u8].as_ptr().cast(), 1) };
    }

    /// Ends the loop at once: the wake pipe interrupts its `poll`.
    pub fn stop(&self) {
        self.stop.store(true, Ordering::SeqCst);
        self.wake();
    }

    pub fn stopping(&self) -> bool {
        self.stop.load(Ordering::SeqCst)
    }

    /// New figures for the running loop, without re-establishing anything.
    pub fn set_shape(&self, shape: Shape) {
        *self.shape.lock().unwrap_or_else(|e| e.into_inner()) = Some(shape);
        self.wake();
    }

    pub fn expect_probe(&self, nonce: u64) {
        self.probes_seen.store(0, Ordering::SeqCst);
        self.probe_nonce.store(nonce, Ordering::SeqCst);
    }

    pub fn probes_seen(&self) -> u32 {
        self.probes_seen.load(Ordering::SeqCst)
    }

    /// The loop's counters as `key=value` pairs separated by spaces, refreshed every 200 ms and
    /// at once after [`Control::refresh`].
    pub fn stats(&self) -> String {
        self.stats.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// Asks the loop to refresh its counters now (it wakes for it); read them a moment later.
    pub fn refresh(&self) {
        self.refresh.store(true, Ordering::SeqCst);
        self.wake();
    }

    fn drain_wake(&self) {
        let mut b = [0u8; 64];
        // SAFETY: reads into a valid buffer from our own non-blocking pipe.
        while unsafe { libc::read(self.wake_r, b.as_mut_ptr().cast(), b.len()) } > 0 {}
    }
}

impl std::ops::Drop for Control {
    fn drop(&mut self) {
        // SAFETY: the pipe's fds are ours and closed once.
        unsafe {
            libc::close(self.wake_r);
            libc::close(self.wake_w);
        }
    }
}

pub struct Config {
    pub shape: Shape,
    pub limits: Limits,
    pub seed: u64,
}

fn render(s: &Stats, tun: &Tun, tcp: &TcpRelay, udp: &UdpRelay) -> String {
    let mut o = String::new();
    let _ = write!(
        o,
        "tun_rx={} tun_tx={} tun_tx_eagain={} tcp_open={} tcp_time_wait={} tcp_held={} tcp_opened={} \
         tcp_refused={} tcp_timeouts={} tcp_capped={} tcp_max_open={} tcp_abandoned={} tcp_time_wait_dropped={} syn_dup={} protect_failed={} \
         upstream_errors={} tcp_bytes_up={} tcp_bytes_down={} udp_open={} udp_flows={} \
         udp_evicted={} udp_expired={} udp_bytes_up={} udp_bytes_down={} udp_dropped={} \
         udp_lost={} udp_errors={} drop_malformed={} drop_fragment={} drop_protocol={} probes={}",
        s.tun_rx,
        tun.tx_packets,
        tun.tx_eagain,
        tcp.open(),
        tcp.time_wait(),
        tcp.held(),
        s.tcp_opened,
        s.tcp_refused,
        s.tcp_timeouts,
        s.tcp_capped,
        s.tcp_max_open,
        s.tcp_abandoned,
        s.tcp_time_wait_dropped,
        s.syn_dup,
        s.protect_failed,
        s.upstream_errors,
        s.tcp_bytes_up,
        s.tcp_bytes_down,
        udp.flows(),
        s.udp_flows,
        s.udp_evicted,
        s.udp_expired,
        s.udp_bytes_up,
        s.udp_bytes_down,
        s.udp_dropped,
        s.udp_lost,
        s.udp_errors,
        s.drop_malformed,
        s.drop_fragment,
        s.drop_protocol,
        s.probes,
    );
    o
}

/// Runs until `control.stop()`. Takes the tun fd and closes it before returning, with every
/// upstream socket; returns the final counters.
pub fn run(
    tun_fd: RawFd,
    config: Config,
    upstream: &mut dyn Upstream,
    control: &Control,
) -> io::Result<String> {
    let mut tun = match Tun::new(tun_fd) {
        Ok(t) => t,
        Err(e) => {
            // Ours to close even when it is unusable.
            // SAFETY: the fd was handed to us and is closed once.
            unsafe { libc::close(tun_fd) };
            return Err(e);
        }
    };
    let mut shape = config.shape;
    let start = Instant::now();
    let mut up = Shaper::new(shape.one_way(), shape.up_kbps, start);
    let mut down = Shaper::new(shape.one_way(), shape.down_kbps, start);
    let mut tcp = TcpRelay::new(&mut tun, config.limits, config.seed);
    let mut udp = UdpRelay::new(config.limits, config.seed ^ 0x5eed);
    let mut stats = Stats::default();
    let mut buf = vec![0u8; 65536];
    let mut fds: Vec<libc::pollfd> = Vec::new();
    let mut udp_keys: Vec<Key> = Vec::new();
    let mut ready: Vec<Key> = Vec::new();
    let mut last_stats = start - STATS_EVERY;
    let mut turn = false;
    while !control.stopping() {
        if let Some(s) = control
            .shape
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        {
            shape = s;
            up.set(shape.one_way(), shape.up_kbps);
            down.set(shape.one_way(), shape.down_kbps);
        }
        let now = Instant::now();
        for _ in 0..READS_PER_LOOP {
            let Some(n) = tun.read(&mut buf) else { break };
            stats.tun_rx += 1;
            dispatch(
                &buf[..n],
                &mut tun,
                &mut tcp,
                &mut udp,
                upstream,
                &shape,
                control,
                &mut stats,
                now,
            );
        }
        let w1 = tcp.release(&mut tun, &shape, &mut stats, now);
        let t = tcp.now();
        tcp.iface.poll(t, &mut tun, &mut tcp.sockets);
        // TCP and UDP share each direction's bucket; whichever pumps first takes a free grant,
        // so they take turns going first, or a busy TCP download would starve UDP.
        let (w2, w3);
        turn = !turn;
        if turn {
            w2 = tcp.pump(&mut up, &mut down, &mut stats, now);
            w3 = udp.pump(
                &mut tun,
                upstream,
                &mut up,
                &mut down,
                shape.loss_ppm,
                &ready,
                &mut stats,
                now,
            );
        } else {
            w3 = udp.pump(
                &mut tun,
                upstream,
                &mut up,
                &mut down,
                shape.loss_ppm,
                &ready,
                &mut stats,
                now,
            );
            w2 = tcp.pump(&mut up, &mut down, &mut stats, now);
        }
        let t = tcp.now();
        tcp.iface.poll(t, &mut tun, &mut tcp.sockets);

        if control.refresh.swap(false, Ordering::SeqCst)
            || now.duration_since(last_stats) >= STATS_EVERY
        {
            *control.stats.lock().unwrap_or_else(|e| e.into_inner()) =
                render(&stats, &tun, &tcp, &udp);
            last_stats = now;
        }

        let mut timeout = IDLE_WAIT;
        if let Some(d) = tcp.iface.poll_delay(tcp.now(), &tcp.sockets) {
            timeout = timeout.min(Duration::from_micros(d.total_micros()));
        }
        let after = Instant::now();
        for w in [w1, w2, w3].into_iter().flatten() {
            timeout = timeout.min(w.saturating_duration_since(after));
        }
        if !tun.rx.is_empty() {
            timeout = Duration::ZERO;
        }
        fds.clear();
        udp_keys.clear();
        fds.push(pollfd(tun.fd, libc::POLLIN));
        fds.push(pollfd(control.wake_r, libc::POLLIN));
        tcp.poll_fds(&mut fds);
        let udp_from = fds.len();
        udp.poll_fds(&mut fds, &mut udp_keys);
        let ms = timeout.as_micros().div_ceil(1000) as i32;
        // SAFETY: fds is a valid array of pollfds for its length.
        unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, ms) };
        if fds[1].revents != 0 {
            control.drain_wake();
        }
        // The tun is gone (closed or broken): nothing more will come, so the loop ends rather
        // than spin on a fd that is always "ready".
        if fds[0].revents & (libc::POLLERR | libc::POLLHUP | libc::POLLNVAL) != 0 {
            break;
        }
        ready.clear();
        for (i, k) in udp_keys.iter().enumerate() {
            if fds[udp_from + i].revents != 0 {
                ready.push(*k);
            }
        }
    }
    let out = render(&stats, &tun, &tcp, &udp);
    *control.stats.lock().unwrap_or_else(|e| e.into_inner()) = out.clone();
    // Upstream sockets close as the relays drop; the tun goes last.
    drop(tcp);
    drop(udp);
    // SAFETY: the tun fd was handed to us and is closed once.
    unsafe { libc::close(tun.fd) };
    Ok(out)
}

#[allow(clippy::too_many_arguments)]
fn dispatch(
    p: &[u8],
    tun: &mut Tun,
    tcp: &mut TcpRelay,
    udp: &mut UdpRelay,
    upstream: &mut dyn Upstream,
    shape: &Shape,
    control: &Control,
    stats: &mut Stats,
    now: Instant,
) {
    let ip = match packet::parse(p) {
        Ok(ip) => ip,
        Err(Drop::Malformed) => return stats.drop_malformed += 1,
        Err(Drop::Fragment) => return stats.drop_fragment += 1,
        Err(Drop::Protocol) => return stats.drop_protocol += 1,
    };
    if let Some((sport, dport, syn)) = packet::tcp_syn(&ip) {
        let key = Key {
            app: SocketAddr::new(ip.src, sport),
            dst: SocketAddr::new(ip.dst, dport),
        };
        tcp.from_app(tun, p.to_vec(), key, syn, upstream, stats, now);
    } else if let Some((sport, dport, payload)) = packet::udp(&ip) {
        let key = Key {
            app: SocketAddr::new(ip.src, sport),
            dst: SocketAddr::new(ip.dst, dport),
        };
        // The probe is never relayed, whatever its nonce.
        if packet::probe_nonce(key.dst, payload).is_some()
            || key.dst.ip() == std::net::IpAddr::V4(packet::PROBE_V4)
            || key.dst.ip() == std::net::IpAddr::V6(packet::PROBE_V6)
        {
            if let Some(n) = packet::probe_nonce(key.dst, payload) {
                if n != 0 && n == control.probe_nonce.load(Ordering::SeqCst) {
                    let bit = if key.dst.is_ipv4() { 1 } else { 2 };
                    control.probes_seen.fetch_or(bit, Ordering::SeqCst);
                    stats.probes += 1;
                }
            }
            return;
        }
        udp.from_app(key, payload, shape.loss_ppm, stats, now);
    } else {
        stats.drop_malformed += 1;
    }
}
