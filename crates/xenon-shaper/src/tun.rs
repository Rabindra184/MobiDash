//! The tun fd, as the engine reads it and as smoltcp's device. Packets are read by the engine
//! (which must see SYNs, UDP and the probe before smoltcp does) and only TCP is queued for
//! smoltcp in `rx`. On the host, tests hand over one end of a datagram socketpair instead: the
//! same read/write calls, packet boundaries kept.

use std::collections::VecDeque;
use std::io;
use std::os::fd::RawFd;

use smoltcp::phy::{Device, DeviceCapabilities, Medium, RxToken, TxToken};
use smoltcp::time::Instant;

pub const MTU: usize = 1500;

pub struct Tun {
    pub fd: RawFd,
    pub rx: VecDeque<Vec<u8>>,
    pub tx_packets: u64,
    /// Writes refused because the tun's queue was full; TCP retransmits, a UDP reply is lost.
    pub tx_eagain: u64,
}

impl Tun {
    /// Takes the fd as it is and makes it non-blocking. The engine closes it at the end.
    pub fn new(fd: RawFd) -> io::Result<Tun> {
        // SAFETY: fcntl on an fd we were handed; no memory is involved.
        let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
        if flags < 0 || unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Tun {
            fd,
            rx: VecDeque::new(),
            tx_packets: 0,
            tx_eagain: 0,
        })
    }

    /// One packet, or `None` when nothing is waiting (or the fd failed).
    pub fn read(&self, buf: &mut [u8]) -> Option<usize> {
        // SAFETY: buf is valid for its length; the fd is the tun.
        let n = unsafe { libc::read(self.fd, buf.as_mut_ptr().cast(), buf.len()) };
        (n > 0).then_some(n as usize)
    }

    pub fn write(&mut self, p: &[u8]) -> bool {
        // SAFETY: p is valid for its length; the fd is the tun.
        let n = unsafe { libc::write(self.fd, p.as_ptr().cast(), p.len()) };
        if n < 0 {
            self.tx_eagain += 1;
            false
        } else {
            self.tx_packets += 1;
            true
        }
    }
}

pub struct Rx(Vec<u8>);
pub struct Tx<'a>(&'a mut Tun);

impl RxToken for Rx {
    fn consume<R, F: FnOnce(&[u8]) -> R>(self, f: F) -> R {
        f(&self.0)
    }
}

impl TxToken for Tx<'_> {
    fn consume<R, F: FnOnce(&mut [u8]) -> R>(self, len: usize, f: F) -> R {
        let mut buf = vec![0u8; len];
        let r = f(&mut buf);
        self.0.write(&buf);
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
