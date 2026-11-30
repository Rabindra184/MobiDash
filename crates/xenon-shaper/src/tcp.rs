//! The TCP terminator (ADR-0049 S8b, ported and generalised to IPv4 and IPv6): smoltcp ends each
//! of the app's connections on the phone, and the engine relays its bytes over a protected
//! socket to the real destination, shaping on the relay's queues.

use std::collections::{HashMap, VecDeque};
use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, Shutdown, SocketAddr};
use std::os::fd::AsRawFd;
use std::time::{Duration, Instant};

use smoltcp::iface::{Config, Interface, SocketHandle, SocketSet};
use smoltcp::socket::tcp;
use smoltcp::time::Instant as SmolInstant;
use smoltcp::wire::{HardwareAddress, IpCidr, IpEndpoint, IpListenEndpoint};
use socket2::Socket;

use crate::engine::Stats;
use crate::limits::Limits;
use crate::net::{would_block, OpenError, Upstream};
use crate::shape::{Shape, Shaper};
use crate::tun::Tun;

/// smoltcp's own addresses on the tun. The app's side is .2 (`VpnService.Builder.addAddress`);
/// any_ip makes smoltcp answer for every destination the app connects to.
pub const IFACE_V4: Ipv4Addr = Ipv4Addr::new(198, 18, 0, 1);
pub const IFACE_V6: Ipv6Addr = Ipv6Addr::new(0xfd00, 0x7865, 0x6e6f, 0, 0, 0, 0, 1);
const CHUNK: usize = 16 * 1024;
/// How long an aborted socket may wait for its RST to reach the tun before it is dropped anyway.
const RST_GRACE: Duration = Duration::from_secs(1);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct Key {
    pub app: SocketAddr,
    pub dst: SocketAddr,
}

/// A SYN held until the upstream connect finishes, so the app's connect takes the real connect
/// time plus the added round trip, and a refused upstream becomes a RST.
struct Pending {
    syn: Vec<u8>,
    sock: Socket,
    since: Instant,
    connected_at: Option<Instant>,
    ok: bool,
}

struct Conn {
    handle: SocketHandle,
    /// The upstream; None once both sides have closed and smoltcp waits in TimeWait, so churn
    /// keeps no fds and TimeWait does not count against `max_conns`.
    sock: Option<Socket>,
    up: VecDeque<(Instant, Vec<u8>)>,
    up_bytes: usize,
    down: VecDeque<(Instant, Vec<u8>)>,
    down_bytes: usize,
    app_fin: bool,
    shut_wr: bool,
    up_eof: bool,
    closing: bool,
    dead: bool,
    /// The last upstream write would block: wait for POLLOUT.
    up_blocked: bool,
    /// When its SYN went to smoltcp, and whether smoltcp has since left Listen for it. A RST
    /// in SynReceived puts smoltcp back in Listen (RFC 793), where it would wait for a SYN that
    /// never comes and, being a listener on the endpoint, hold back every later one (`busy`).
    released_at: Instant,
    answered: bool,
    time_wait_since: Option<Instant>,
    /// When smoltcp was first seen Closed with an RST still to send (see the removal below).
    closed_since: Option<Instant>,
}

pub struct TcpRelay {
    pub iface: Interface,
    pub sockets: SocketSet<'static>,
    pending: HashMap<Key, Pending>,
    conns: HashMap<Key, Conn>,
    start: Instant,
    limits: Limits,
}

impl TcpRelay {
    pub fn new(tun: &mut Tun, limits: Limits, seed: u64) -> TcpRelay {
        let start = Instant::now();
        let mut cfg = Config::new(HardwareAddress::Ip);
        cfg.random_seed = seed;
        let mut iface = Interface::new(cfg, tun, SmolInstant::from_micros(0));
        iface.update_ip_addrs(|a| {
            let _ = a.push(IpCidr::new(IFACE_V4.into(), 24));
            let _ = a.push(IpCidr::new(IFACE_V6.into(), 64));
        });
        let _ = iface.routes_mut().add_default_ipv4_route(IFACE_V4);
        let _ = iface.routes_mut().add_default_ipv6_route(IFACE_V6);
        iface.set_any_ip(true);
        TcpRelay {
            iface,
            sockets: SocketSet::new(vec![]),
            pending: HashMap::new(),
            conns: HashMap::new(),
            start,
            limits,
        }
    }

    pub fn now(&self) -> SmolInstant {
        SmolInstant::from_micros(self.start.elapsed().as_micros() as i64)
    }

    /// Connections with an upstream: TimeWait ones are not counted.
    pub fn open(&self) -> usize {
        self.conns.values().filter(|c| c.sock.is_some()).count()
    }

    /// Connections smoltcp keeps in TimeWait (their upstream already closed).
    pub fn time_wait(&self) -> usize {
        self.conns
            .values()
            .filter(|c| {
                c.sock.is_none()
                    && self.sockets.get::<tcp::Socket>(c.handle).state() == tcp::State::TimeWait
            })
            .count()
    }

    pub fn held(&self) -> usize {
        self.pending.len()
    }

    #[allow(clippy::too_many_arguments)]
    /// A TCP segment from the app. A new SYN is held while its upstream connects; everything
    /// else goes to smoltcp, which answers a SYN nobody listens for with RST.
    pub fn from_app(
        &mut self,
        tun: &mut Tun,
        p: Vec<u8>,
        key: Key,
        syn: bool,
        upstream: &mut dyn Upstream,
        stats: &mut Stats,
        now: Instant,
    ) {
        if !syn || self.conns.contains_key(&key) {
            tun.rx.push_back(p);
            return;
        }
        if self.pending.contains_key(&key) {
            stats.syn_dup += 1;
            return;
        }
        if key.dst.port() == 0 || key.app.port() == 0 {
            stats.tcp_refused += 1;
            tun.rx.push_back(p);
            return;
        }
        if self.pending.len() >= self.limits.max_held_syns
            || self.pending.len() + self.open() >= self.limits.max_conns
        {
            stats.tcp_capped += 1;
            tun.rx.push_back(p);
            return;
        }
        match upstream.tcp(key.dst) {
            Ok(sock) => {
                self.pending.insert(
                    key,
                    Pending {
                        syn: p,
                        sock,
                        since: now,
                        connected_at: None,
                        ok: false,
                    },
                );
            }
            Err(e) => {
                if matches!(e, OpenError::Protect) {
                    stats.protect_failed += 1;
                }
                stats.tcp_refused += 1;
                tun.rx.push_back(p);
            }
        }
    }

    /// Finishes upstream connects and releases held SYNs; returns when to look again.
    pub fn release(
        &mut self,
        tun: &mut Tun,
        shape: &Shape,
        stats: &mut Stats,
        now: Instant,
    ) -> Option<Instant> {
        let mut wake: Option<Instant> = None;
        let mut done = Vec::new();
        let mut expired = Vec::new();
        let mut soonest = |w: Instant| wake = Some(wake.map_or(w, |x: Instant| x.min(w)));
        for (key, p) in self.pending.iter_mut() {
            if p.connected_at.is_none() {
                if writable(&p.sock) {
                    p.ok = matches!(p.sock.take_error(), Ok(None)) && p.sock.peer_addr().is_ok();
                    p.connected_at = Some(now);
                } else if now >= p.since + self.limits.connect_timeout {
                    // A silent upstream: give up; the released SYN finds no listener (RST).
                    p.ok = false;
                    p.connected_at = Some(now);
                    stats.tcp_timeouts += 1;
                } else {
                    soonest(p.since + self.limits.connect_timeout);
                }
            }
            if let Some(at) = p.connected_at {
                // The answer, either way, crosses the shaped link: one added round trip.
                let due = at + shape.handshake();
                // Listeners on one endpoint take SYNs in slot order, not ours: release a SYN
                // only while no other socket listens on its endpoint, so each lands on its own.
                let busy = p.ok
                    && self.conns.iter().any(|(k, c)| {
                        k.dst == key.dst
                            && self.sockets.get::<tcp::Socket>(c.handle).state()
                                == tcp::State::Listen
                    });
                if due <= now && !busy {
                    done.push(*key);
                } else if busy && now >= due + self.limits.connect_timeout {
                    // Held back by another listener that never got its SYN: give up on this
                    // one rather than hold a slot (and an upstream) indefinitely. The app's
                    // retransmitted SYN starts afresh.
                    expired.push(*key);
                } else {
                    soonest(due.max(now + Duration::from_millis(1)));
                }
            }
        }
        for key in expired {
            self.pending.remove(&key);
            stats.tcp_timeouts += 1;
        }
        let mut released: Vec<SocketAddr> = Vec::new();
        for key in done {
            if self.pending[&key].ok {
                if released.contains(&key.dst) {
                    continue; // next pass, once this round's listener has its SYN
                }
                released.push(key.dst);
            }
            let p = self.pending.remove(&key).expect("pending key");
            if p.ok {
                let h = self.sockets.add(listener(key.dst, self.limits.tcp_buffer));
                self.conns.insert(
                    key,
                    Conn {
                        handle: h,
                        sock: Some(p.sock),
                        up: VecDeque::new(),
                        up_bytes: 0,
                        down: VecDeque::new(),
                        down_bytes: 0,
                        app_fin: false,
                        shut_wr: false,
                        up_eof: false,
                        closing: false,
                        dead: false,
                        up_blocked: false,
                        released_at: now,
                        answered: false,
                        time_wait_since: None,
                        closed_since: None,
                    },
                );
                stats.tcp_opened += 1;
                stats.tcp_max_open = stats.tcp_max_open.max(self.conns.len() as u64);
            } else {
                stats.tcp_refused += 1;
            }
            tun.rx.push_back(p.syn);
        }
        wake
    }

    /// Moves bytes between each smoltcp socket and its upstream; returns when to look again.
    pub fn pump(
        &mut self,
        up: &mut Shaper,
        down: &mut Shaper,
        stats: &mut Stats,
        now: Instant,
    ) -> Option<Instant> {
        let mut wake: Option<Instant> = None;
        let mut soonest = |w: Instant| wake = Some(wake.map_or(w, |x: Instant| x.min(w)));
        let mut buf = vec![0u8; CHUNK];
        let limit = self.limits.tcp_queue;
        let handshake_deadline = self.limits.connect_timeout;
        for c in self.conns.values_mut() {
            let s = self.sockets.get_mut::<tcp::Socket>(c.handle);
            // The loop polls smoltcp between releasing a SYN and pumping, so a listener still
            // in Listen here was reset by the app (or its SYN never landed): end it, with its
            // upstream, so the endpoint takes the next SYN.
            let stale = match s.state() {
                tcp::State::Listen => c.answered || now >= c.released_at + handshake_deadline,
                tcp::State::SynReceived => {
                    c.answered = true;
                    now >= c.released_at + handshake_deadline
                }
                _ => {
                    c.answered = true;
                    false
                }
            };
            if stale {
                s.abort();
                c.closing = true;
                stats.tcp_abandoned += 1;
                continue;
            }
            if matches!(s.state(), tcp::State::Listen | tcp::State::SynReceived) {
                soonest(c.released_at + handshake_deadline);
            }
            if s.state() == tcp::State::TimeWait && c.time_wait_since.is_none() {
                c.time_wait_since = Some(now);
            }
            if s.state() == tcp::State::TimeWait && c.up.is_empty() && c.down.is_empty() {
                // Both sides are done: the upstream goes; smoltcp keeps TimeWait alone.
                c.sock = None;
            }
            let Some(sock) = c.sock.as_ref() else {
                continue;
            };
            // App to upstream.
            while c.up_bytes < limit && s.can_recv() {
                let n = s.recv_slice(&mut buf).unwrap_or(0);
                if n == 0 {
                    break;
                }
                c.up.push_back((now, buf[..n].to_vec()));
                c.up_bytes += n;
            }
            if !c.app_fin
                && !s.may_recv()
                && s.state() != tcp::State::Listen
                && s.state() != tcp::State::SynReceived
            {
                c.app_fin = true;
            }
            while let Some((t, data)) = c.up.front_mut() {
                match up.allow(*t, data.len(), now) {
                    Err(w) => {
                        soonest(w);
                        break;
                    }
                    Ok(n) => {
                        let w = match (&*sock).write(&data[..n]) {
                            Ok(w) => w,
                            Err(e) => {
                                up.refund(n);
                                if would_block(&e) {
                                    c.up_blocked = true;
                                } else {
                                    c.dead = true;
                                }
                                break;
                            }
                        };
                        c.up_blocked = w < n;
                        up.refund(n - w);
                        stats.tcp_bytes_up += w as u64;
                        c.up_bytes -= w;
                        if w == data.len() {
                            c.up.pop_front();
                        } else {
                            data.drain(..w);
                        }
                        if w < n {
                            break;
                        }
                    }
                }
            }
            if c.app_fin && c.up.is_empty() && !c.shut_wr {
                let _ = sock.shutdown(Shutdown::Write);
                c.shut_wr = true;
            }
            // Upstream to app.
            while !c.up_eof && c.down_bytes < limit {
                match (&*sock).read(&mut buf) {
                    Ok(0) => c.up_eof = true,
                    Ok(n) => {
                        c.down.push_back((now, buf[..n].to_vec()));
                        c.down_bytes += n;
                    }
                    Err(e) => {
                        if !would_block(&e) {
                            c.dead = true;
                        }
                        break;
                    }
                }
            }
            while let Some((t, data)) = c.down.front_mut() {
                if !s.can_send() {
                    break;
                }
                let room = s.send_capacity() - s.send_queue();
                match down.allow(*t, data.len().min(room), now) {
                    Err(w) => {
                        soonest(w);
                        break;
                    }
                    Ok(n) => {
                        let w = s.send_slice(&data[..n]).unwrap_or(0);
                        down.refund(n - w);
                        stats.tcp_bytes_down += w as u64;
                        c.down_bytes -= w;
                        if w == data.len() {
                            c.down.pop_front();
                        } else {
                            data.drain(..w);
                        }
                        if w < n {
                            break;
                        }
                    }
                }
            }
            if c.up_eof && c.down.is_empty() && !c.closing {
                s.close();
                c.closing = true;
            }
            if c.dead && !c.closing {
                stats.upstream_errors += 1;
                s.abort();
                c.closing = true;
            }
            // The app reset the connection: drop the upstream too.
            if s.state() == tcp::State::Closed && !c.closing {
                c.closing = true;
            }
        }
        // TimeWait keeps both smoltcp buffers for 10 s; past the bound the oldest are ended now
        // (their upstream is already gone), so churn cannot grow memory without limit.
        let mut waiting: Vec<(Instant, SocketHandle)> = self
            .conns
            .values()
            // Only those still in TimeWait: one ended here waits Closed for its RST to go.
            .filter(|c| self.sockets.get::<tcp::Socket>(c.handle).state() == tcp::State::TimeWait)
            .filter_map(|c| c.time_wait_since.map(|t| (t, c.handle)))
            .collect();
        if waiting.len() > self.limits.max_time_wait {
            waiting.sort_by_key(|(t, _)| *t);
            let over = waiting.len() - self.limits.max_time_wait;
            for (_, h) in waiting.into_iter().take(over) {
                self.sockets.get_mut::<tcp::Socket>(h).abort();
                stats.tcp_time_wait_dropped += 1;
            }
        }
        // Drop connections smoltcp is finished with. TimeWait stays, so a retransmitted FIN is
        // re-ACKed rather than reset.
        //
        // An aborted socket is Closed at once but sends its RST only at the interface's next
        // poll, and forgets its endpoint once it has. Removing it before then would leave the
        // app's side open with nothing to answer it, so a Closed socket stays until its
        // endpoint is gone, or for RST_GRACE if the tun cannot take the packet.
        let mut gone: Vec<Key> = Vec::new();
        for (k, c) in self.conns.iter_mut() {
            let s = self.sockets.get::<tcp::Socket>(c.handle);
            if s.state() != tcp::State::Closed {
                continue;
            }
            if s.remote_endpoint().is_none()
                || now >= *c.closed_since.get_or_insert(now) + RST_GRACE
            {
                gone.push(*k);
            } else {
                soonest(now + Duration::from_millis(1));
            }
        }
        for k in gone {
            let c = self.conns.remove(&k).expect("conn key");
            self.sockets.remove(c.handle);
            // Dropping the socket closes it; an app RST becomes a close upstream.
        }
        wake
    }

    /// The fds the loop waits on: pending connects (writable) and connections (readable while
    /// their queue has room, writable while blocked).
    pub fn poll_fds(&self, out: &mut Vec<libc::pollfd>) {
        for p in self.pending.values().filter(|p| p.connected_at.is_none()) {
            out.push(pollfd(p.sock.as_raw_fd(), libc::POLLOUT));
        }
        for c in self.conns.values() {
            let Some(sock) = c.sock.as_ref() else {
                continue;
            };
            let mut ev = 0;
            if !c.up_eof && c.down_bytes < self.limits.tcp_queue {
                ev |= libc::POLLIN;
            }
            if c.up_blocked {
                ev |= libc::POLLOUT;
            }
            // With nothing to wait for, leave the fd out: POLLHUP after the upstream's EOF
            // would otherwise wake the loop at once while shaped bytes drain.
            if ev != 0 {
                out.push(pollfd(sock.as_raw_fd(), ev));
            }
        }
    }
}

pub fn pollfd(fd: i32, events: i16) -> libc::pollfd {
    libc::pollfd {
        fd,
        events,
        revents: 0,
    }
}

fn writable(s: &Socket) -> bool {
    let mut p = pollfd(s.as_raw_fd(), libc::POLLOUT);
    // SAFETY: one valid pollfd.
    let n = unsafe { libc::poll(&mut p, 1, 0) };
    n > 0 && p.revents & (libc::POLLOUT | libc::POLLERR | libc::POLLHUP) != 0
}

fn listener(dst: SocketAddr, buffer: usize) -> tcp::Socket<'static> {
    let mut s = tcp::Socket::new(
        tcp::SocketBuffer::new(vec![0; buffer]),
        tcp::SocketBuffer::new(vec![0; buffer]),
    );
    s.set_nagle_enabled(false);
    let ep = IpEndpoint::new(
        match dst.ip() {
            IpAddr::V4(a) => a.into(),
            IpAddr::V6(a) => a.into(),
        },
        dst.port(),
    );
    // Port 0 never gets here (`from_app` refuses it), the only way listen() fails.
    let _ = s.listen(IpListenEndpoint {
        addr: Some(ep.addr),
        port: ep.port,
    });
    s
}
