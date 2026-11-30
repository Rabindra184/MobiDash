//! The UDP relay (ADR-0049 S8, ported from the spike's Kotlin): one protected, connected socket
//! per flow; replies are rebuilt as IP/UDP packets and written into the tun. Delay and rate come
//! from the link's shapers, loss from a seeded generator, and each direction has a bounded queue
//! that drops the newest datagram when full, as a real link would.

use std::collections::{HashMap, VecDeque};
use std::io::Read;
use std::os::fd::AsRawFd;
use std::time::Instant;

use socket2::Socket;

use crate::engine::Stats;
use crate::limits::Limits;
use crate::net::{would_block, OpenError, Upstream};
use crate::packet::build_udp;
use crate::shape::{Rng, Shaper};
use crate::tcp::{pollfd, Key};
use crate::tun::Tun;

/// Datagrams read from one flow per loop, so a flood on one flow cannot starve the rest.
const READS_PER_FLOW: usize = 64;
const MAX_DATAGRAM: usize = 65535;

struct Flow {
    sock: Socket,
    last: Instant,
}

pub struct UdpRelay {
    flows: HashMap<Key, Flow>,
    up: VecDeque<(Instant, Key, Vec<u8>)>,
    down: VecDeque<(Instant, Key, Vec<u8>)>,
    rng: Rng,
    limits: Limits,
}

impl UdpRelay {
    pub fn new(limits: Limits, seed: u64) -> UdpRelay {
        UdpRelay {
            flows: HashMap::new(),
            up: VecDeque::new(),
            down: VecDeque::new(),
            rng: Rng::new(seed),
            limits,
        }
    }

    pub fn flows(&self) -> usize {
        self.flows.len()
    }

    /// A datagram from the app: lost, dropped at a full queue, or queued for its flow.
    pub fn from_app(
        &mut self,
        key: Key,
        payload: &[u8],
        loss_ppm: u32,
        stats: &mut Stats,
        now: Instant,
    ) {
        if key.dst.port() == 0 {
            stats.udp_dropped += 1;
            return;
        }
        if self.rng.drop(loss_ppm) {
            stats.udp_lost += 1;
            return;
        }
        if self.up.len() >= self.limits.udp_queue {
            stats.udp_dropped += 1;
            return;
        }
        self.up.push_back((now, key, payload.to_vec()));
    }

    /// Sends what the up shaper allows, reads what came back from the flows `ready` names,
    /// writes what the down shaper allows into the tun, and expires idle flows.
    #[allow(clippy::too_many_arguments)]
    pub fn pump(
        &mut self,
        tun: &mut Tun,
        upstream: &mut dyn Upstream,
        up: &mut Shaper,
        down: &mut Shaper,
        loss_ppm: u32,
        ready: &[Key],
        stats: &mut Stats,
        now: Instant,
    ) -> Option<Instant> {
        let mut wake: Option<Instant> = None;
        let mut soonest = |w: Instant| wake = Some(wake.map_or(w, |x: Instant| x.min(w)));
        // App to upstream.
        while let Some((t, key, data)) = self.up.front() {
            if let Err(w) = up.allow_whole(*t, data.len(), now) {
                soonest(w);
                break;
            }
            let (key, len) = (*key, data.len());
            if !self.flows.contains_key(&key) && !self.open(key, upstream, stats, now) {
                self.up.pop_front();
                stats.udp_dropped += 1;
                continue;
            }
            let flow = self.flows.get_mut(&key).expect("flow just opened");
            let (_, _, data) = self.up.pop_front().expect("front");
            match flow.sock.send(&data) {
                Ok(_) => {
                    flow.last = now;
                    stats.udp_bytes_up += len as u64;
                }
                // The socket's buffer is full: a real link would lose it too.
                Err(_) => stats.udp_dropped += 1,
            }
        }
        // Upstream to app.
        let mut buf = vec![0u8; MAX_DATAGRAM];
        let mut answered_dns = Vec::new();
        for key in ready {
            let Some(flow) = self.flows.get_mut(key) else {
                continue;
            };
            for _ in 0..READS_PER_FLOW {
                match (&flow.sock).read(&mut buf) {
                    Ok(n) => {
                        flow.last = now;
                        if key.dst.port() == 53 {
                            answered_dns.push(*key);
                        }
                        if self.rng.drop(loss_ppm) {
                            stats.udp_lost += 1;
                        } else if self.down.len() >= self.limits.udp_queue {
                            stats.udp_dropped += 1;
                        } else {
                            self.down.push_back((now, *key, buf[..n].to_vec()));
                        }
                    }
                    Err(e) => {
                        if !would_block(&e) {
                            // ICMP unreachable and the like: the app sees silence, as it would.
                            stats.udp_errors += 1;
                        }
                        break;
                    }
                }
            }
        }
        // A DNS query is one datagram and one answer: its flow closes at once, so a burst of
        // lookups never evicts a live flow (a QUIC connection) from the table.
        for key in answered_dns {
            if self.flows.remove(&key).is_some() {
                stats.udp_expired += 1;
            }
        }
        while let Some((t, key, data)) = self.down.front() {
            if let Err(w) = down.allow_whole(*t, data.len(), now) {
                soonest(w);
                break;
            }
            // The reply comes from where the app sent to.
            if let Some(p) = build_udp(key.dst, key.app, data) {
                if tun.write(&p) {
                    stats.udp_bytes_down += data.len() as u64;
                }
            }
            self.down.pop_front();
        }
        // Idle flows go; DNS sooner.
        let (idle, dns) = (self.limits.udp_idle, self.limits.dns_idle);
        let before = self.flows.len();
        self.flows.retain(|k, f| {
            let limit = if k.dst.port() == 53 { dns } else { idle };
            now.duration_since(f.last) < limit
        });
        stats.udp_expired += (before - self.flows.len()) as u64;
        if let Some(next) = self
            .flows
            .iter()
            .map(|(k, f)| f.last + if k.dst.port() == 53 { dns } else { idle })
            .min()
        {
            soonest(next);
        }
        wake
    }

    fn open(
        &mut self,
        key: Key,
        upstream: &mut dyn Upstream,
        stats: &mut Stats,
        now: Instant,
    ) -> bool {
        if self.flows.len() >= self.limits.max_udp_flows {
            // The least recently used flow makes room.
            if let Some(old) = self
                .flows
                .iter()
                .min_by_key(|(_, f)| f.last)
                .map(|(k, _)| *k)
            {
                self.flows.remove(&old);
                stats.udp_evicted += 1;
            }
        }
        match upstream.udp(key.dst) {
            Ok(sock) => {
                self.flows.insert(key, Flow { sock, last: now });
                stats.udp_flows += 1;
                true
            }
            Err(e) => {
                if matches!(e, OpenError::Protect) {
                    stats.protect_failed += 1;
                }
                false
            }
        }
    }

    pub fn poll_fds(&self, out: &mut Vec<libc::pollfd>, keys: &mut Vec<Key>) {
        // Reading stops while the down queue is full, so a flood waits in the socket's buffer.
        if self.down.len() >= self.limits.udp_queue {
            return;
        }
        for (k, f) in &self.flows {
            out.push(pollfd(f.sock.as_raw_fd(), libc::POLLIN));
            keys.push(*k);
        }
    }
}
