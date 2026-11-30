//! Bounds on everything the engine holds (constitution §13). The fd budget comes from
//! `RLIMIT_NOFILE`: every TCP connection holds one upstream fd, every UDP flow one.

use std::time::Duration;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    pub max_conns: usize,
    pub max_held_syns: usize,
    pub connect_timeout: Duration,
    pub max_udp_flows: usize,
    pub udp_idle: Duration,
    pub dns_idle: Duration,
    /// Datagrams queued per direction; the newest are dropped (counted) beyond it.
    pub udp_queue: usize,
    /// Bytes queued per TCP connection per direction before reading that side stops.
    pub tcp_queue: usize,
    /// smoltcp's buffers per connection, each way. The app's side of the tun is local, so a
    /// window of this size keeps up with Wi-Fi (S8b measured 512 KiB; see ADR-0049).
    pub tcp_buffer: usize,
    /// Connections kept in TimeWait. Each still holds its two smoltcp buffers for smoltcp's
    /// 10 s, so beyond this the oldest is ended early (its upstream is already closed).
    pub max_time_wait: usize,
}

impl Limits {
    /// From the process's open-file limit: TCP connections at most min(512, (rlimit - 64) / 2),
    /// leaving the rest for UDP flows and the app's own fds.
    pub fn from_rlimit(nofile: u64) -> Limits {
        let budget = nofile.saturating_sub(64) / 2;
        Limits {
            max_conns: (budget as usize).clamp(8, 512),
            max_udp_flows: ((budget / 2) as usize).clamp(8, 256),
            ..Limits::default()
        }
    }

    pub fn of_process() -> Limits {
        let mut r = libc::rlimit {
            rlim_cur: 0,
            rlim_max: 0,
        };
        // SAFETY: r is a valid out-pointer.
        let ok = unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut r) } == 0;
        // rlim_t is u64 on the 64-bit targets built, u32 on 32-bit ones.
        #[allow(clippy::unnecessary_cast)]
        let cur = r.rlim_cur as u64;
        Limits::from_rlimit(if ok { cur } else { 1024 })
    }
}

impl Default for Limits {
    fn default() -> Self {
        Limits {
            max_conns: 512,
            max_held_syns: 64,
            connect_timeout: Duration::from_secs(10),
            max_udp_flows: 256,
            udp_idle: Duration::from_secs(30),
            dns_idle: Duration::from_secs(10),
            udp_queue: 256,
            tcp_queue: 1024 * 1024,
            tcp_buffer: 256 * 1024,
            max_time_wait: 32,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scales_with_the_open_file_limit() {
        assert_eq!(Limits::from_rlimit(32768).max_conns, 512);
        assert_eq!(Limits::from_rlimit(1024).max_conns, 480);
        assert_eq!(Limits::from_rlimit(1024).max_udp_flows, 240);
        assert_eq!(Limits::from_rlimit(10).max_conns, 8);
    }
}
