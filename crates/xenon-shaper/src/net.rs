//! Upstream sockets: every byte the app sends leaves the phone through one of these, protected
//! from the VPN (`VpnService.protect`) so it goes out by the phone's own network.

use std::io;
use std::net::SocketAddr;
use std::os::fd::{AsRawFd, RawFd};

use socket2::{Domain, Protocol, SockAddr, Socket, Type};

#[derive(Debug)]
pub enum OpenError {
    /// `VpnService.protect` said no: the socket would have looped back into the tun.
    Protect,
    Io(io::Error),
}

impl From<io::Error> for OpenError {
    fn from(e: io::Error) -> Self {
        OpenError::Io(e)
    }
}

/// Opens the upstream side of a relayed connection or flow.
pub trait Upstream {
    /// A non-blocking TCP socket whose connect to `dst` has started.
    fn tcp(&mut self, dst: SocketAddr) -> Result<Socket, OpenError>;
    /// A non-blocking UDP socket connected to `dst`.
    fn udp(&mut self, dst: SocketAddr) -> Result<Socket, OpenError>;
}

/// The real thing: a socket, protected by `protect`, connected to the destination as given.
pub struct Protected<P: FnMut(RawFd) -> bool> {
    protect: P,
}

impl<P: FnMut(RawFd) -> bool> Protected<P> {
    pub fn new(protect: P) -> Self {
        Protected { protect }
    }

    fn socket(&mut self, dst: SocketAddr, ty: Type, proto: Protocol) -> Result<Socket, OpenError> {
        let s = Socket::new(Domain::for_address(dst), ty, Some(proto))?;
        s.set_nonblocking(true)?;
        s.set_cloexec(true)?;
        if !(self.protect)(s.as_raw_fd()) {
            return Err(OpenError::Protect);
        }
        Ok(s)
    }
}

/// Starts a non-blocking connect; "in progress" is success.
pub fn start_connect(s: &Socket, dst: SocketAddr) -> io::Result<()> {
    match s.connect(&SockAddr::from(dst)) {
        Ok(()) => Ok(()),
        Err(e)
            if e.kind() == io::ErrorKind::WouldBlock
                || e.raw_os_error() == Some(libc::EINPROGRESS) =>
        {
            Ok(())
        }
        Err(e) => Err(e),
    }
}

impl<P: FnMut(RawFd) -> bool> Upstream for Protected<P> {
    fn tcp(&mut self, dst: SocketAddr) -> Result<Socket, OpenError> {
        let s = self.socket(dst, Type::STREAM, Protocol::TCP)?;
        s.set_tcp_nodelay(true)?;
        start_connect(&s, dst)?;
        Ok(s)
    }

    fn udp(&mut self, dst: SocketAddr) -> Result<Socket, OpenError> {
        let s = self.socket(dst, Type::DGRAM, Protocol::UDP)?;
        s.connect(&SockAddr::from(dst))?;
        Ok(s)
    }
}

/// The calling thread's last OS error, as `read`/`write` on raw fds leave it.
pub fn would_block(e: &io::Error) -> bool {
    e.kind() == io::ErrorKind::WouldBlock || e.raw_os_error() == Some(libc::EAGAIN)
}
