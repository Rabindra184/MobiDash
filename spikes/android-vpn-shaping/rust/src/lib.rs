//! Spike S8b (XEN-133): terminate the app's TCP connections on the phone with smoltcp and relay
//! each one over a protected socket to its real destination, with optional shaping.
//!
//! Kotlin hands over the tun fd (detached) and blocks in `run` on its own thread, so the JNIEnv
//! stays valid for the `VpnService.protect(int)` callback. IPv4 TCP only; anything else read from
//! the tun is dropped (the spike routes only the target's /32 into the tun).

use std::collections::{HashMap, VecDeque};
use std::net::Ipv4Addr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant as StdInstant;

use jni_sys::{jboolean, jint, jobject, jstring, jvalue, JNIEnv, JNI_FALSE};
use smoltcp::iface::{Config, Interface, SocketHandle, SocketSet};
use smoltcp::phy::{Device, DeviceCapabilities, Medium, RxToken, TxToken};
use smoltcp::socket::tcp;
use smoltcp::time::Instant;
use smoltcp::wire::{HardwareAddress, IpCidr, IpEndpoint, IpListenEndpoint};

static STOP: AtomicBool = AtomicBool::new(false);

const MTU: usize = 1500;
const SOCK_BUF: usize = 512 * 1024;
/// Bytes a connection may hold in each direction's shaping queue before reading stops.
const QUEUE_LIMIT: usize = 1024 * 1024;
const CHUNK: usize = 16 * 1024;
/// The smoltcp side of the tun; the app's own tun address is 10.111.0.2.
/// A held SYN whose upstream connect has not finished by then is answered with RST.
const CONNECT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);
const IFACE_ADDR: Ipv4Addr = Ipv4Addr::new(10, 111, 0, 1);

#[derive(Default)]
struct Stats {
    tun_rx: u64,
    syn_dup: u64,
    opened: u64,
    refused: u64,
    protect_failed: u64,
    bytes_up: u64,
    bytes_down: u64,
    max_conns: usize,
    upstream_errors: u64,
    loops: u64,
    zero_waits: u64,
}

/// The tun as a smoltcp device. Packets are read by the main loop (which needs to see SYNs
/// before smoltcp does) and queued in `rx`.
struct Tun {
    fd: i32,
    rx: VecDeque<Vec<u8>>,
    tx: u64,
    eagain: u64,
}

struct Rx(Vec<u8>);
struct Tx<'a>(&'a mut Tun);

impl RxToken for Rx {
    fn consume<R, F: FnOnce(&[u8]) -> R>(self, f: F) -> R {
        f(&self.0)
    }
}

impl TxToken for Tx<'_> {
    fn consume<R, F: FnOnce(&mut [u8]) -> R>(self, len: usize, f: F) -> R {
        let mut buf = vec![0u8; len];
        let r = f(&mut buf);
        // SAFETY: fd is the tun, owned by this loop; buf is valid for len bytes.
        let n = unsafe { libc::write(self.0.fd, buf.as_ptr().cast(), len) };
        if n < 0 {
            // A full tun queue drops the segment; the app's TCP retransmits it.
            self.0.eagain += 1;
        } else {
            self.0.tx += 1;
        }
        r
    }
}

impl Device for Tun {
    type RxToken<'a> = Rx;
    type TxToken<'a> = Tx<'a>;

    fn receive(&mut self, _: Instant) -> Option<(Rx, Tx<'_>)> {
        let p = self.rx.pop_front()?;
        Some((Rx(p), Tx(self)))
    }

    fn transmit(&mut self, _: Instant) -> Option<Tx<'_>> {
        Some(Tx(self))
    }

    fn capabilities(&self) -> DeviceCapabilities {
        let mut c = DeviceCapabilities::default();
        c.medium = Medium::Ip;
        c.max_transmission_unit = MTU;
        c
    }
}

/// Delay and rate for one direction, shared by every connection (the rate is the link's).
struct Shaper {
    delay: std::time::Duration,
    bytes_per_s: u64,
    next_free: StdInstant,
}

impl Shaper {
    fn new(delay_ms: i32, rate_kbps: i32) -> Self {
        Shaper {
            delay: std::time::Duration::from_millis(delay_ms.max(0) as u64),
            bytes_per_s: rate_kbps.max(0) as u64 * 1000 / 8,
            next_free: StdInstant::now(),
        }
    }

    /// How many bytes of a chunk queued at `queued` may go now, or when to look again.
    /// Returns unused bytes of a grant (a short or refused write), so the link keeps its rate.
    fn refund(&mut self, n: usize) {
        if self.bytes_per_s > 0 && n > 0 {
            self.next_free -=
                std::time::Duration::from_nanos(n as u64 * 1_000_000_000 / self.bytes_per_s);
        }
    }

    fn allow(
        &mut self,
        queued: StdInstant,
        len: usize,
        now: StdInstant,
    ) -> Result<usize, StdInstant> {
        let due = queued + self.delay;
        if due > now {
            return Err(due);
        }
        if self.bytes_per_s == 0 {
            return Ok(len);
        }
        if self.next_free > now {
            return Err(self.next_free);
        }
        // Grants of 10 ms of the rate (at least one segment): smooth enough, and far fewer
        // wake-ups than one per segment (measured: 0.34 ms of CPU per wake-up at 5000 kbps).
        let n = len.min((self.bytes_per_s as usize / 100).max(1460));
        let start = self.next_free.max(
            now.checked_sub(std::time::Duration::from_millis(5))
                .unwrap_or(now),
        );
        self.next_free =
            start + std::time::Duration::from_nanos(n as u64 * 1_000_000_000 / self.bytes_per_s);
        Ok(n)
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
struct Key {
    src: Ipv4Addr,
    sport: u16,
    dst: Ipv4Addr,
    dport: u16,
}

/// A SYN held until the upstream connect finishes, so the app's connect time includes the real
/// one and a refused upstream becomes a RST.
struct Pending {
    syn: Vec<u8>,
    fd: i32,
    since: StdInstant,
    connected_at: Option<StdInstant>,
    ok: bool,
}

struct Conn {
    handle: SocketHandle,
    fd: i32,
    up: VecDeque<(StdInstant, Vec<u8>)>,
    up_bytes: usize,
    down: VecDeque<(StdInstant, Vec<u8>)>,
    down_bytes: usize,
    app_fin: bool,
    shut_wr: bool,
    up_eof: bool,
    closing: bool,
    dead: bool,
    /// The last upstream write hit EAGAIN: wait for POLLOUT.
    up_blocked: bool,
}

fn parse_syn(p: &[u8]) -> Option<(Key, bool)> {
    if p.len() < 40 || p[0] >> 4 != 4 || p[9] != 6 {
        return None;
    }
    let ihl = (p[0] & 0x0f) as usize * 4;
    if p.len() < ihl + 20 {
        return None;
    }
    let t = &p[ihl..];
    let key = Key {
        src: Ipv4Addr::new(p[12], p[13], p[14], p[15]),
        dst: Ipv4Addr::new(p[16], p[17], p[18], p[19]),
        sport: u16::from_be_bytes([t[0], t[1]]),
        dport: u16::from_be_bytes([t[2], t[3]]),
    };
    let flags = t[13];
    Some((key, flags & 0x02 != 0 && flags & 0x10 == 0))
}

/// A non-blocking TCP socket, protected from the VPN, connecting to `dst`.
unsafe fn open_upstream(
    env: *mut JNIEnv,
    vpn: jobject,
    dst: Ipv4Addr,
    port: u16,
) -> Result<i32, &'static str> {
    let fd = libc::socket(
        libc::AF_INET,
        libc::SOCK_STREAM | libc::SOCK_NONBLOCK | libc::SOCK_CLOEXEC,
        0,
    );
    if fd < 0 {
        return Err("socket");
    }
    if !protect(env, vpn, fd) {
        libc::close(fd);
        return Err("protect");
    }
    let one: libc::c_int = 1;
    libc::setsockopt(
        fd,
        libc::IPPROTO_TCP,
        libc::TCP_NODELAY,
        (&one as *const libc::c_int).cast(),
        4,
    );
    let sa = libc::sockaddr_in {
        sin_family: libc::AF_INET as libc::sa_family_t,
        sin_port: port.to_be(),
        sin_addr: libc::in_addr {
            s_addr: u32::from(dst).to_be(),
        },
        sin_zero: [0; 8],
    };
    let r = libc::connect(
        fd,
        (&sa as *const libc::sockaddr_in).cast(),
        std::mem::size_of::<libc::sockaddr_in>() as u32,
    );
    if r < 0 && *libc::__errno() != libc::EINPROGRESS {
        libc::close(fd);
        return Err("connect");
    }
    Ok(fd)
}

/// `VpnService.protect(int)` on the calling thread's JNIEnv.
unsafe fn protect(env: *mut JNIEnv, vpn: jobject, fd: i32) -> bool {
    let f = **env;
    let cls = (f.GetObjectClass.unwrap())(env, vpn);
    let mid = (f.GetMethodID.unwrap())(env, cls, c"protect".as_ptr(), c"(I)Z".as_ptr());
    (f.DeleteLocalRef.unwrap())(env, cls);
    if mid.is_null() {
        (f.ExceptionClear.unwrap())(env);
        return false;
    }
    let args = [jvalue { i: fd }];
    let ok = (f.CallBooleanMethodA.unwrap())(env, vpn, mid, args.as_ptr());
    if (f.ExceptionCheck.unwrap())(env) != JNI_FALSE {
        (f.ExceptionClear.unwrap())(env);
        return false;
    }
    ok != JNI_FALSE
}

fn so_error(fd: i32) -> i32 {
    let mut err: libc::c_int = 0;
    let mut len = 4 as libc::socklen_t;
    // SAFETY: valid fd and out-pointers.
    unsafe {
        libc::getsockopt(
            fd,
            libc::SOL_SOCKET,
            libc::SO_ERROR,
            (&mut err as *mut libc::c_int).cast(),
            &mut len,
        )
    };
    err
}

/// CPU time of the calling thread (the relay loop alone), user plus system.
fn thread_cpu_ms() -> i64 {
    // SAFETY: rusage is plain data filled in by the kernel.
    let mut ru: libc::rusage = unsafe { std::mem::zeroed() };
    unsafe {
        libc::getrusage(1 /* RUSAGE_THREAD */, &mut ru)
    };
    let ms = |t: libc::timeval| t.tv_sec * 1000 + t.tv_usec / 1000;
    ms(ru.ru_utime) + ms(ru.ru_stime)
}

fn cpu_us() -> i64 {
    // SAFETY: timespec is plain data.
    let mut ts: libc::timespec = unsafe { std::mem::zeroed() };
    unsafe { libc::clock_gettime(libc::CLOCK_THREAD_CPUTIME_ID, &mut ts) };
    ts.tv_sec * 1_000_000 + ts.tv_nsec / 1000
}

fn errno() -> i32 {
    // SAFETY: errno is thread-local.
    unsafe { *libc::__errno() }
}

fn new_socket(dst: IpEndpoint) -> tcp::Socket<'static> {
    let mut s = tcp::Socket::new(
        tcp::SocketBuffer::new(vec![0; SOCK_BUF]),
        tcp::SocketBuffer::new(vec![0; SOCK_BUF]),
    );
    s.set_nagle_enabled(false);
    s.listen(IpListenEndpoint {
        addr: Some(dst.addr),
        port: dst.port,
    })
    .expect("listen");
    s
}

struct Loop {
    tun: Tun,
    iface: Interface,
    sockets: SocketSet<'static>,
    pending: HashMap<Key, Pending>,
    conns: HashMap<Key, Conn>,
    up: Shaper,
    down: Shaper,
    stats: Stats,
    start: StdInstant,
    // The syn-ack is held for a round trip of added delay.
    handshake_delay: std::time::Duration,
}

impl Loop {
    fn now(&self) -> Instant {
        Instant::from_micros(self.start.elapsed().as_micros() as i64)
    }

    fn read_tun(&mut self, env: *mut JNIEnv, vpn: jobject) {
        let mut buf = [0u8; 65536];
        for _ in 0..512 {
            // SAFETY: the tun fd is non-blocking and owned by this loop.
            let n = unsafe { libc::read(self.tun.fd, buf.as_mut_ptr().cast(), buf.len()) };
            if n <= 0 {
                return;
            }
            self.stats.tun_rx += 1;
            let p = buf[..n as usize].to_vec();
            match parse_syn(&p) {
                None => {} // not IPv4 TCP: dropped
                Some((key, true)) if !self.conns.contains_key(&key) => {
                    if self.pending.contains_key(&key) {
                        self.stats.syn_dup += 1;
                        continue;
                    }
                    // SAFETY: env and vpn are valid for the duration of `run`.
                    match unsafe { open_upstream(env, vpn, key.dst, key.dport) } {
                        Ok(fd) => {
                            self.pending.insert(
                                key,
                                Pending {
                                    syn: p,
                                    fd,
                                    since: StdInstant::now(),
                                    connected_at: None,
                                    ok: false,
                                },
                            );
                        }
                        Err(e) => {
                            if e == "protect" {
                                self.stats.protect_failed += 1;
                            }
                            self.stats.refused += 1;
                            self.tun.rx.push_back(p); // no listener: smoltcp answers RST
                        }
                    }
                }
                Some(_) => self.tun.rx.push_back(p),
            }
        }
    }

    /// Finishes upstream connects and releases held SYNs.
    fn pending(&mut self, now: StdInstant) -> Option<StdInstant> {
        let mut wake: Option<StdInstant> = None;
        let mut done = Vec::new();
        for (key, p) in self.pending.iter_mut() {
            if p.connected_at.is_none() {
                let mut pfd = libc::pollfd {
                    fd: p.fd,
                    events: libc::POLLOUT,
                    revents: 0,
                };
                // SAFETY: one valid pollfd.
                if unsafe { libc::poll(&mut pfd, 1, 0) } > 0 {
                    p.ok = so_error(p.fd) == 0;
                    p.connected_at = Some(now);
                } else if now >= p.since + CONNECT_TIMEOUT {
                    // A silent upstream: give up, and the released SYN finds no listener (RST).
                    p.ok = false;
                    p.connected_at = Some(now);
                } else {
                    let due = p.since + CONNECT_TIMEOUT;
                    wake = Some(wake.map_or(due, |w| w.min(due)));
                }
            }
            if let Some(at) = p.connected_at {
                let due = at
                    + if p.ok {
                        self.handshake_delay
                    } else {
                        std::time::Duration::ZERO
                    };
                // Listeners on one endpoint take SYNs in slot order, not ours: release a SYN only
                // while no other socket listens on its endpoint, so each lands on its own socket.
                let busy = p.ok
                    && self.conns.iter().any(|(k, c)| {
                        k.dst == key.dst
                            && k.dport == key.dport
                            && self.sockets.get::<tcp::Socket>(c.handle).state()
                                == tcp::State::Listen
                    });
                if due <= now && !busy {
                    done.push(*key);
                } else {
                    wake = Some(wake.map_or(due, |w| w.min(due)));
                }
            }
        }
        let mut released: Vec<(Ipv4Addr, u16)> = Vec::new();
        for key in done {
            if self.pending[&key].ok {
                if released.contains(&(key.dst, key.dport)) {
                    continue; // next pass, once this round's listener has its SYN
                }
                released.push((key.dst, key.dport));
            }
            let p = self.pending.remove(&key).unwrap();
            if p.ok {
                let h = self
                    .sockets
                    .add(new_socket(IpEndpoint::new(key.dst.into(), key.dport)));
                self.conns.insert(
                    key,
                    Conn {
                        handle: h,
                        fd: p.fd,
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
                    },
                );
                self.stats.opened += 1;
                self.stats.max_conns = self.stats.max_conns.max(self.conns.len());
            } else {
                self.stats.refused += 1;
                // SAFETY: fd owned by the pending entry.
                unsafe { libc::close(p.fd) };
            }
            self.tun.rx.push_back(p.syn);
        }
        wake
    }

    /// Moves bytes between each smoltcp socket and its upstream socket.
    fn pump(&mut self, now: StdInstant) -> Option<StdInstant> {
        let mut wake: Option<StdInstant> = None;
        let mut buf = vec![0u8; CHUNK];
        for c in self.conns.values_mut() {
            let s = self.sockets.get_mut::<tcp::Socket>(c.handle);
            // App to upstream.
            while c.up_bytes < QUEUE_LIMIT && s.can_recv() {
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
                match self.up.allow(*t, data.len(), now) {
                    Err(w) => {
                        wake = Some(wake.map_or(w, |x| x.min(w)));
                        break;
                    }
                    Ok(n) => {
                        // SAFETY: upstream fd owned by the connection.
                        let w = unsafe { libc::write(c.fd, data.as_ptr().cast(), n) };
                        c.up_blocked = w < 0 && errno() == libc::EAGAIN;
                        self.up.refund(n - w.max(0) as usize);
                        if w < 0 {
                            if !c.up_blocked {
                                c.dead = true;
                            }
                            break;
                        }
                        let w = w as usize;
                        self.stats.bytes_up += w as u64;
                        c.up_bytes -= w;
                        if w == data.len() {
                            c.up.pop_front();
                        } else {
                            data.drain(..w);
                        }
                    }
                }
            }
            if c.app_fin && c.up.is_empty() && !c.shut_wr {
                // SAFETY: as above.
                unsafe { libc::shutdown(c.fd, libc::SHUT_WR) };
                c.shut_wr = true;
            }
            // Upstream to app.
            while !c.up_eof && c.down_bytes < QUEUE_LIMIT {
                // SAFETY: as above.
                let n = unsafe { libc::read(c.fd, buf.as_mut_ptr().cast(), CHUNK) };
                if n == 0 {
                    c.up_eof = true;
                } else if n < 0 {
                    if errno() != libc::EAGAIN {
                        c.dead = true;
                    }
                    break;
                } else {
                    c.down.push_back((now, buf[..n as usize].to_vec()));
                    c.down_bytes += n as usize;
                }
            }
            while let Some((t, data)) = c.down.front_mut() {
                if !s.can_send() {
                    break;
                }
                match self
                    .down
                    .allow(*t, data.len().min(s.send_capacity() - s.send_queue()), now)
                {
                    Err(w) => {
                        wake = Some(wake.map_or(w, |x| x.min(w)));
                        break;
                    }
                    Ok(n) => {
                        let w = s.send_slice(&data[..n]).unwrap_or(0);
                        self.down.refund(n - w);
                        self.stats.bytes_down += w as u64;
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
                self.stats.upstream_errors += 1;
                s.abort();
                c.closing = true;
            }
        }
        // Drop connections smoltcp is finished with.
        let gone: Vec<Key> = self
            .conns
            .iter()
            .filter(|(_, c)| {
                let st = self.sockets.get::<tcp::Socket>(c.handle).state();
                // TimeWait stays, so a retransmitted FIN is re-ACKed rather than reset.
                st == tcp::State::Closed
            })
            .map(|(k, _)| *k)
            .collect();
        for k in gone {
            let c = self.conns.remove(&k).unwrap();
            self.sockets.remove(c.handle);
            // SAFETY: fd owned by the connection, closed once.
            unsafe { libc::close(c.fd) };
        }
        wake
    }

    fn poll_fds(&self) -> Vec<libc::pollfd> {
        let mut v = vec![libc::pollfd {
            fd: self.tun.fd,
            events: libc::POLLIN,
            revents: 0,
        }];
        for p in self.pending.values().filter(|p| p.connected_at.is_none()) {
            v.push(libc::pollfd {
                fd: p.fd,
                events: libc::POLLOUT,
                revents: 0,
            });
        }
        for c in self.conns.values() {
            let mut ev = 0;
            if !c.up_eof && c.down_bytes < QUEUE_LIMIT {
                ev |= libc::POLLIN;
            }
            if c.up_blocked {
                ev |= libc::POLLOUT;
            }
            // With nothing to wait for, leave the fd out: POLLHUP after the upstream's EOF
            // would otherwise wake the loop at once while shaped bytes drain.
            v.push(libc::pollfd {
                fd: if ev == 0 { -1 } else { c.fd },
                events: ev,
                revents: 0,
            });
        }
        v
    }
}

fn run_loop(env: *mut JNIEnv, vpn: jobject, fd: i32, delay_ms: i32, rate_kbps: i32) -> String {
    // SAFETY: the fd was detached by Kotlin and is ours.
    unsafe {
        libc::fcntl(
            fd,
            libc::F_SETFL,
            libc::fcntl(fd, libc::F_GETFL) | libc::O_NONBLOCK,
        )
    };
    let mut tun = Tun {
        fd,
        rx: VecDeque::new(),
        tx: 0,
        eagain: 0,
    };
    let start = StdInstant::now();
    let mut cfg = Config::new(HardwareAddress::Ip);
    cfg.random_seed = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(1);
    let mut iface = Interface::new(cfg, &mut tun, Instant::from_micros(0));
    iface.update_ip_addrs(|a| a.push(IpCidr::new(IFACE_ADDR.into(), 24)).unwrap());
    iface
        .routes_mut()
        .add_default_ipv4_route(IFACE_ADDR)
        .unwrap();
    iface.set_any_ip(true);
    let mut l = Loop {
        tun,
        iface,
        sockets: SocketSet::new(vec![]),
        pending: HashMap::new(),
        conns: HashMap::new(),
        up: Shaper::new(delay_ms, rate_kbps),
        down: Shaper::new(delay_ms, rate_kbps),
        stats: Stats::default(),
        start,
        handshake_delay: std::time::Duration::from_millis(2 * delay_ms.max(0) as u64),
    };
    // Thread CPU per phase (µs): read tun, held SYNs, smoltcp, pump, smoltcp, sleep.
    let mut prof = [0i64; 6];
    while !STOP.load(Ordering::Relaxed) {
        let mut c0 = cpu_us();
        let mut lap = |i: usize| {
            let c = cpu_us();
            prof[i] += c - c0;
            c0 = c;
        };
        l.read_tun(env, vpn);
        lap(0);
        let now = StdInstant::now();
        let w1 = l.pending(now);
        lap(1);
        let t = l.now();
        l.iface.poll(t, &mut l.tun, &mut l.sockets);
        lap(2);
        let w2 = l.pump(now);
        lap(3);
        let t = l.now();
        l.iface.poll(t, &mut l.tun, &mut l.sockets);
        lap(4);
        // Sleep until the tun or a socket is ready, smoltcp has a timer due, or shaping releases.
        let mut timeout = std::time::Duration::from_millis(50);
        if let Some(d) = l.iface.poll_delay(l.now(), &l.sockets) {
            timeout = timeout.min(std::time::Duration::from_micros(d.total_micros()));
        }
        for w in [w1, w2].into_iter().flatten() {
            timeout = timeout.min(w.saturating_duration_since(StdInstant::now()));
        }
        if !l.tun.rx.is_empty() {
            timeout = std::time::Duration::ZERO;
        }
        let mut fds = l.poll_fds();
        let ms = timeout.as_micros().div_ceil(1000) as i32;
        l.stats.loops += 1;
        if ms == 0 {
            l.stats.zero_waits += 1;
        }
        // SAFETY: fds is a valid array of pollfds.
        unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, ms) };
        lap(5);
    }
    for c in l.conns.values() {
        // SAFETY: fds owned by connections.
        unsafe { libc::close(c.fd) };
    }
    for p in l.pending.values() {
        // SAFETY: as above.
        unsafe { libc::close(p.fd) };
    }
    // SAFETY: the tun fd is ours to close.
    unsafe { libc::close(fd) };
    let s = &l.stats;
    format!(
        "tun_rx={} tun_tx={} tun_tx_eagain={} syn_dup={} opened={} refused={} protect_failed={} upstream_errors={} bytes_up={} bytes_down={} max_conns={} open_at_stop={} loops={} zero_waits={} thread_cpu_ms={} prof_us={:?}",
        s.tun_rx, l.tun.tx, l.tun.eagain, s.syn_dup, s.opened, s.refused, s.protect_failed, s.upstream_errors, s.bytes_up, s.bytes_down, s.max_conns, l.conns.len(), s.loops, s.zero_waits, thread_cpu_ms(), prof
    )
}

/// `SmolTerm.run(vpn, fd, delayMs, rateKbps)`: blocks until `stop()`, returns counters.
///
/// # Safety
/// Called by the JVM with a valid env on the calling thread.
#[no_mangle]
pub unsafe extern "C" fn Java_dev_xenon_spike_vpnshaping_SmolTerm_run(
    env: *mut JNIEnv,
    _cls: jobject,
    vpn: jobject,
    fd: jint,
    delay_ms: jint,
    rate_kbps: jint,
) -> jstring {
    let out = run_loop(env, vpn, fd, delay_ms, rate_kbps);
    let c = std::ffi::CString::new(out).unwrap_or_default();
    ((**env).NewStringUTF.unwrap())(env, c.as_ptr())
}

/// Clears the stop flag; called before the loop's thread starts, so an early `stop()` is kept.
///
/// # Safety
/// Called by the JVM.
#[no_mangle]
pub unsafe extern "C" fn Java_dev_xenon_spike_vpnshaping_SmolTerm_reset(
    _env: *mut JNIEnv,
    _cls: jobject,
) -> jboolean {
    STOP.store(false, Ordering::Relaxed);
    1
}

/// # Safety
/// Called by the JVM.
#[no_mangle]
pub unsafe extern "C" fn Java_dev_xenon_spike_vpnshaping_SmolTerm_stop(
    _env: *mut JNIEnv,
    _cls: jobject,
) -> jboolean {
    STOP.store(true, Ordering::Relaxed);
    1
}
