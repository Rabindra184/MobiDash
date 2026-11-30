//! A tun without a phone: the engine gets one end of a datagram socketpair, and the test plays
//! the app on the other end, either with its own smoltcp interface (TCP) or with raw packets
//! (UDP). Upstream sockets are real, to servers on the loopback; the app addresses documentation
//! ranges, which the test's `Upstream` maps to them.
#![allow(dead_code)]

use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{self, Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpListener, TcpStream, UdpSocket};
use std::os::fd::{AsRawFd, IntoRawFd, OwnedFd, RawFd};
use std::os::unix::net::UnixDatagram;
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use smoltcp::iface::{Config as IfConfig, Interface, SocketHandle, SocketSet};
use smoltcp::phy::{Device, DeviceCapabilities, Medium, RxToken, TxToken};
use smoltcp::socket::tcp;
use smoltcp::time::Instant as SmolInstant;
use smoltcp::wire::{HardwareAddress, IpAddress, IpCidr};
use socket2::{SockRef, Socket};
use xenon_shaper::net::{start_connect, OpenError, Protected, Upstream};
use xenon_shaper::{packet, Config, Control, Limits, Shape};

pub const APP_V4: Ipv4Addr = Ipv4Addr::new(198, 18, 0, 2);
pub const APP_V6: Ipv6Addr = Ipv6Addr::new(0xfd00, 0x7865, 0x6e6f, 0, 0, 0, 0, 2);
/// What the app dials; `TestNet` maps it to the loopback of the same family.
pub const FAR_V4: Ipv4Addr = Ipv4Addr::new(203, 0, 113, 10);
pub const FAR_V6: Ipv6Addr = Ipv6Addr::new(0x2001, 0xdb8, 0, 0, 0, 0, 0, 0x10);
/// Dialled, this never answers: `TestNet` hands the engine a socket that never connects.
pub const SILENT_PORT: u16 = 1;

pub fn far(port: u16, v6: bool) -> SocketAddr {
    if v6 {
        SocketAddr::new(IpAddr::V6(FAR_V6), port)
    } else {
        SocketAddr::new(IpAddr::V4(FAR_V4), port)
    }
}

pub struct TestNet {
    pub opened: Arc<Mutex<Vec<SocketAddr>>>,
}

/// Where the app's port 53 goes on the loopback (a test's own echo; 53 itself needs root).
pub static DNS_PORT: std::sync::atomic::AtomicU16 = std::sync::atomic::AtomicU16::new(53);

fn local(dst: SocketAddr) -> SocketAddr {
    let port = if dst.port() == 53 {
        DNS_PORT.load(std::sync::atomic::Ordering::SeqCst)
    } else {
        dst.port()
    };
    match dst.ip() {
        IpAddr::V4(_) => SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port),
        IpAddr::V6(_) => SocketAddr::new(IpAddr::V6(Ipv6Addr::LOCALHOST), port),
    }
}

impl Upstream for TestNet {
    fn tcp(&mut self, dst: SocketAddr) -> Result<Socket, OpenError> {
        self.opened.lock().unwrap().push(dst);
        if dst.port() == SILENT_PORT {
            // The read end of a pipe is never writable: a connect that never finishes. The
            // write end stays open (leaked), or the read end would report a hang-up.
            let mut fds = [0; 2];
            assert_eq!(unsafe { libc::pipe(fds.as_mut_ptr()) }, 0);
            let fd: OwnedFd = unsafe { std::os::fd::FromRawFd::from_raw_fd(fds[0]) };
            return Ok(Socket::from(fd));
        }
        let mut p = Protected::new(|_| true);
        let s = p.tcp(local(dst))?;
        let _ = start_connect;
        Ok(s)
    }

    fn udp(&mut self, dst: SocketAddr) -> Result<Socket, OpenError> {
        self.opened.lock().unwrap().push(dst);
        Protected::new(|_| true).udp(local(dst))
    }
}

/// The engine on its own thread, and the app's end of the tun.
pub struct Rig {
    pub control: Arc<Control>,
    pub app: UnixDatagram,
    pub opened: Arc<Mutex<Vec<SocketAddr>>>,
    thread: Option<JoinHandle<String>>,
}

impl Rig {
    pub fn start(shape: Shape, limits: Limits) -> Rig {
        let (engine_end, app) = UnixDatagram::pair().unwrap();
        for s in [&engine_end, &app] {
            let r = SockRef::from(s);
            let _ = r.set_send_buffer_size(1 << 20);
            let _ = r.set_recv_buffer_size(1 << 20);
        }
        app.set_nonblocking(true).unwrap();
        let control = Arc::new(Control::new().unwrap());
        let opened = Arc::new(Mutex::new(Vec::new()));
        let c = control.clone();
        let o = opened.clone();
        let fd: RawFd = engine_end.into_raw_fd();
        let thread = std::thread::spawn(move || {
            let mut net = TestNet { opened: o };
            let config = Config {
                shape,
                limits,
                seed: 7,
            };
            xenon_shaper::run(fd, config, &mut net, &c).unwrap()
        });
        Rig {
            control,
            app,
            opened,
            thread: Some(thread),
        }
    }

    pub fn stats(&self) -> HashMap<String, u64> {
        parse_stats(&self.control.stats())
    }

    /// Waits for the engine's next stats refresh.
    pub fn fresh_stats(&self) -> HashMap<String, u64> {
        // Let anything in flight land, then have the loop render its counters now.
        std::thread::sleep(Duration::from_millis(100));
        self.control.refresh();
        std::thread::sleep(Duration::from_millis(30));
        self.stats()
    }

    pub fn stop(mut self) -> HashMap<String, u64> {
        self.control.stop();
        let out = self.thread.take().unwrap().join().unwrap();
        parse_stats(&out)
    }

    pub fn send_raw(&self, p: &[u8]) {
        self.app.send(p).unwrap();
    }

    /// Packets the engine wrote into the tun within `wait`.
    pub fn recv_raw(&self, wait: Duration) -> Vec<Vec<u8>> {
        let until = Instant::now() + wait;
        let mut out = Vec::new();
        let mut buf = vec![0u8; 70000];
        while Instant::now() < until {
            match self.app.recv(&mut buf) {
                Ok(n) => out.push(buf[..n].to_vec()),
                Err(_) => std::thread::sleep(Duration::from_millis(1)),
            }
        }
        out
    }
}

impl Drop for Rig {
    fn drop(&mut self) {
        self.control.stop();
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

pub fn parse_stats(s: &str) -> HashMap<String, u64> {
    s.split_whitespace()
        .filter_map(|kv| kv.split_once('='))
        .filter_map(|(k, v)| Some((k.to_string(), v.parse().ok()?)))
        .collect()
}

// --- the app's side: its own smoltcp over the socketpair --------------------------------------

pub struct AppTun {
    sock: UnixDatagram,
    /// UDP the engine wrote back; the app's smoltcp has no UDP sockets.
    pub udp_in: VecDeque<Vec<u8>>,
}

pub struct ARx(Vec<u8>);
pub struct ATx<'a>(&'a UnixDatagram);

impl RxToken for ARx {
    fn consume<R, F: FnOnce(&[u8]) -> R>(self, f: F) -> R {
        f(&self.0)
    }
}

impl TxToken for ATx<'_> {
    fn consume<R, F: FnOnce(&mut [u8]) -> R>(self, len: usize, f: F) -> R {
        let mut buf = vec![0u8; len];
        let r = f(&mut buf);
        let _ = self.0.send(&buf);
        r
    }
}

impl Device for AppTun {
    type RxToken<'a> = ARx;
    type TxToken<'a> = ATx<'a>;

    fn receive(&mut self, _: SmolInstant) -> Option<(ARx, ATx<'_>)> {
        let mut buf = vec![0u8; 70000];
        loop {
            let n = self.sock.recv(&mut buf).ok()?;
            let p = buf[..n].to_vec();
            if matches!(packet::parse(&p), Ok(ip) if ip.proto == packet::UDP) {
                self.udp_in.push_back(p);
                continue;
            }
            return Some((ARx(p), ATx(&self.sock)));
        }
    }

    fn transmit(&mut self, _: SmolInstant) -> Option<ATx<'_>> {
        Some(ATx(&self.sock))
    }

    fn capabilities(&self) -> DeviceCapabilities {
        let mut c = DeviceCapabilities::default();
        c.medium = Medium::Ip;
        c.max_transmission_unit = 1500;
        c
    }
}

pub struct App {
    pub dev: AppTun,
    pub iface: Interface,
    pub sockets: SocketSet<'static>,
    start: Instant,
    next_port: u16,
}

impl App {
    pub fn new(rig: &Rig) -> App {
        let sock = rig.app.try_clone().unwrap();
        sock.set_nonblocking(true).unwrap();
        let mut dev = AppTun {
            sock,
            udp_in: VecDeque::new(),
        };
        let mut cfg = IfConfig::new(HardwareAddress::Ip);
        cfg.random_seed = 11;
        let mut iface = Interface::new(cfg, &mut dev, SmolInstant::from_micros(0));
        iface.update_ip_addrs(|a| {
            a.push(IpCidr::new(IpAddress::Ipv4(APP_V4), 24)).unwrap();
            a.push(IpCidr::new(IpAddress::Ipv6(APP_V6), 64)).unwrap();
        });
        iface
            .routes_mut()
            .add_default_ipv4_route(Ipv4Addr::new(198, 18, 0, 1))
            .unwrap();
        iface
            .routes_mut()
            .add_default_ipv6_route(Ipv6Addr::new(0xfd00, 0x7865, 0x6e6f, 0, 0, 0, 0, 1))
            .unwrap();
        App {
            dev,
            iface,
            sockets: SocketSet::new(vec![]),
            start: Instant::now(),
            next_port: 40000,
        }
    }

    pub fn now(&self) -> SmolInstant {
        SmolInstant::from_micros(self.start.elapsed().as_micros() as i64)
    }

    pub fn poll(&mut self) {
        let t = self.now();
        self.iface.poll(t, &mut self.dev, &mut self.sockets);
    }

    pub fn connect(&mut self, dst: SocketAddr, buffer: usize) -> SocketHandle {
        let mut s = tcp::Socket::new(
            tcp::SocketBuffer::new(vec![0; buffer]),
            tcp::SocketBuffer::new(vec![0; buffer]),
        );
        s.set_nagle_enabled(false);
        self.next_port += 1;
        let remote = match dst.ip() {
            IpAddr::V4(a) => IpAddress::Ipv4(a),
            IpAddr::V6(a) => IpAddress::Ipv6(a),
        };
        s.connect(self.iface.context(), (remote, dst.port()), self.next_port)
            .unwrap();
        self.sockets.add(s)
    }

    pub fn sock(&mut self, h: SocketHandle) -> &mut tcp::Socket<'static> {
        self.sockets.get_mut::<tcp::Socket>(h)
    }

    /// Polls until `done` or `wait` passes; true if `done`.
    pub fn until(&mut self, wait: Duration, mut done: impl FnMut(&mut App) -> bool) -> bool {
        let end = Instant::now() + wait;
        while Instant::now() < end {
            self.poll();
            if done(self) {
                return true;
            }
            std::thread::sleep(Duration::from_micros(300));
        }
        false
    }

    pub fn state(&mut self, h: SocketHandle) -> tcp::State {
        self.sock(h).state()
    }
}

// --- upstream servers on the loopback ---------------------------------------------------------

/// A TCP server on 127.0.0.1 and [::1] with the same port; each connection runs `serve`.
pub fn tcp_server<F>(serve: F) -> u16
where
    F: Fn(TcpStream) + Send + Sync + 'static,
{
    let v4 = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = v4.local_addr().unwrap().port();
    let serve = Arc::new(serve);
    let mut listeners = vec![v4];
    if let Ok(v6) = TcpListener::bind(SocketAddr::new(IpAddr::V6(Ipv6Addr::LOCALHOST), port)) {
        listeners.push(v6);
    }
    for l in listeners {
        let serve = serve.clone();
        std::thread::spawn(move || {
            for s in l.incoming().flatten() {
                let serve = serve.clone();
                std::thread::spawn(move || serve(s));
            }
        });
    }
    port
}

pub fn echo(mut s: TcpStream) {
    let mut buf = [0u8; 65536];
    loop {
        match s.read(&mut buf) {
            Ok(0) | Err(_) => return,
            Ok(n) => {
                if s.write_all(&buf[..n]).is_err() {
                    return;
                }
            }
        }
    }
}

/// A free port nobody listens on, on both loopbacks (refused).
pub fn closed_port() -> u16 {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let p = l.local_addr().unwrap().port();
    drop(l);
    p
}

/// A UDP echo on 127.0.0.1 and [::1] with the same port.
pub fn udp_echo() -> u16 {
    let v4 = UdpSocket::bind("127.0.0.1:0").unwrap();
    let port = v4.local_addr().unwrap().port();
    let mut socks = vec![v4];
    if let Ok(v6) = UdpSocket::bind(SocketAddr::new(IpAddr::V6(Ipv6Addr::LOCALHOST), port)) {
        socks.push(v6);
    }
    for s in socks {
        std::thread::spawn(move || {
            let mut buf = [0u8; 65536];
            while let Ok((n, from)) = s.recv_from(&mut buf) {
                let _ = s.send_to(&buf[..n], from);
            }
        });
    }
    port
}

pub fn has_ipv6_loopback() -> bool {
    UdpSocket::bind(SocketAddr::new(IpAddr::V6(Ipv6Addr::LOCALHOST), 0)).is_ok()
}

/// Open fds of this process.
pub fn open_fds() -> usize {
    std::fs::read_dir("/dev/fd").map(|d| d.count()).unwrap_or(0)
}

pub fn app_addr(v6: bool, port: u16) -> SocketAddr {
    if v6 {
        SocketAddr::new(IpAddr::V6(APP_V6), port)
    } else {
        SocketAddr::new(IpAddr::V4(APP_V4), port)
    }
}

pub fn udp_reply(p: &[u8]) -> Option<(SocketAddr, SocketAddr, Vec<u8>)> {
    let ip = packet::parse(p).ok()?;
    let (sp, dp, payload) = packet::udp(&ip)?;
    Some((
        SocketAddr::new(ip.src, sp),
        SocketAddr::new(ip.dst, dp),
        payload.to_vec(),
    ))
}

pub fn unique<T: std::hash::Hash + Eq + Clone>(v: &[T]) -> usize {
    v.iter().cloned().collect::<HashSet<_>>().len()
}

pub fn raw_fd_of(s: &UnixDatagram) -> RawFd {
    s.as_raw_fd()
}

pub fn ignore<T>(_: io::Result<T>) {}
