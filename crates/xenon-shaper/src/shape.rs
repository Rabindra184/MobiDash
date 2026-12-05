//! Delay, rate and loss for one direction of the link. Every function takes `now` from the
//! caller, so tests drive them on a virtual clock (a base `Instant` plus offsets).

use std::time::{Duration, Instant};

/// A profile's figures (ADR-0032 `Profile::shape()`), as the agent passes them.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Shape {
    /// 0: no limit.
    pub up_kbps: u64,
    /// 0: no limit.
    pub down_kbps: u64,
    /// Added round-trip time: half each way, so a ping's RTT grows by this much.
    pub latency_ms: u64,
    /// UDP loss in parts per million, each direction. TCP is never dropped (ADR-0049).
    pub loss_ppm: u32,
}

impl Shape {
    pub fn one_way(&self) -> Duration {
        Duration::from_micros(self.latency_ms * 500)
    }

    /// How long a held SYN waits: one added round trip, so connect() grows by the latency.
    pub fn handshake(&self) -> Duration {
        Duration::from_millis(self.latency_ms)
    }

    /// `{"up_kbps":330,"down_kbps":780,"latency_ms":100,"loss_ppm":0}`; absent keys are 0.
    /// A flat object of non-negative integers only: no JSON library for one line.
    pub fn from_json(s: &str) -> Option<Shape> {
        let mut shape = Shape::default();
        let body = s.trim().strip_prefix('{')?.strip_suffix('}')?;
        for pair in body.split(',').filter(|p| !p.trim().is_empty()) {
            let (k, v) = pair.split_once(':')?;
            let k = k.trim().strip_prefix('"')?.strip_suffix('"')?;
            let v: u64 = v.trim().parse().ok()?;
            match k {
                "up_kbps" => shape.up_kbps = v,
                "down_kbps" => shape.down_kbps = v,
                "latency_ms" => shape.latency_ms = v.min(60_000),
                "loss_ppm" => shape.loss_ppm = v.min(1_000_000) as u32,
                _ => {}
            }
        }
        Some(shape)
    }
}

/// One direction: a token bucket for the rate, a fixed delay, shared by TCP and UDP (the link's
/// rate). Counts payload bytes, the goodput the app sees.
#[derive(Debug, Clone)]
pub struct Shaper {
    delay: Duration,
    bytes_per_s: u64,
    next_free: Instant,
}

impl Shaper {
    pub fn new(delay: Duration, kbps: u64, now: Instant) -> Self {
        Shaper {
            delay,
            bytes_per_s: kbps * 1000 / 8,
            next_free: now,
        }
    }

    pub fn set(&mut self, delay: Duration, kbps: u64) {
        self.delay = delay;
        self.bytes_per_s = kbps * 1000 / 8;
    }

    pub fn delay(&self) -> Duration {
        self.delay
    }

    fn cost(&self, n: usize) -> Duration {
        Duration::from_nanos(n as u64 * 1_000_000_000 / self.bytes_per_s)
    }

    /// How many bytes of a chunk queued at `queued` may go now (at most `len`), or when to look
    /// again. Grants are 10 ms of the rate (at least one segment): smooth enough, and far fewer
    /// wake-ups than one per segment (S8b: 0.34 ms of CPU per wake-up at 5000 kbps).
    pub fn allow(&mut self, queued: Instant, len: usize, now: Instant) -> Result<usize, Instant> {
        let due = queued + self.delay;
        if due > now {
            return Err(due);
        }
        if self.bytes_per_s == 0 || len == 0 {
            return Ok(len);
        }
        if self.next_free > now {
            return Err(self.next_free);
        }
        let n = len.min((self.bytes_per_s as usize / 100).max(1460));
        self.charge(n, now);
        Ok(n)
    }

    /// For a datagram, which goes whole or not at all: it may overdraw the bucket by one
    /// datagram, which the next grant pays back.
    pub fn allow_whole(
        &mut self,
        queued: Instant,
        len: usize,
        now: Instant,
    ) -> Result<(), Instant> {
        let due = queued + self.delay;
        if due > now {
            return Err(due);
        }
        if self.bytes_per_s == 0 {
            return Ok(());
        }
        if self.next_free > now {
            return Err(self.next_free);
        }
        self.charge(len, now);
        Ok(())
    }

    fn charge(&mut self, n: usize, now: Instant) {
        // Up to 5 ms of idle credit, so a sender that wakes a little late keeps the rate.
        let start = self
            .next_free
            .max(now.checked_sub(Duration::from_millis(5)).unwrap_or(now));
        self.next_free = start + self.cost(n);
    }

    /// Gives back bytes of a grant that were not written, so the link keeps its rate.
    pub fn refund(&mut self, n: usize) {
        if self.bytes_per_s > 0 && n > 0 {
            let c = self.cost(n);
            self.next_free = self.next_free.checked_sub(c).unwrap_or(self.next_free);
        }
    }
}

/// xorshift64*: loss decisions only, seeded so tests are exact.
#[derive(Debug, Clone)]
pub struct Rng(u64);

impl Rng {
    pub fn new(seed: u64) -> Self {
        Rng(seed.max(1))
    }

    pub fn next_u64(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.0 = x;
        x.wrapping_mul(0x2545_f491_4f6c_dd1d)
    }

    /// True with probability `ppm` / 1,000,000.
    pub fn drop(&mut self, ppm: u32) -> bool {
        ppm > 0 && (self.next_u64() % 1_000_000) < ppm as u64
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_the_agents_shape_json() {
        let s =
            Shape::from_json(r#"{"up_kbps":330,"down_kbps":780,"latency_ms":100,"loss_ppm":0}"#)
                .unwrap();
        assert_eq!((s.up_kbps, s.down_kbps, s.latency_ms), (330, 780, 100));
        assert_eq!(s.one_way(), Duration::from_millis(50));
        assert_eq!(s.handshake(), Duration::from_millis(100));
        assert_eq!(Shape::from_json("{}"), Some(Shape::default()));
        assert_eq!(Shape::from_json(r#"{"up_kbps":-1}"#), None);
        assert_eq!(Shape::from_json("nope"), None);
    }

    #[test]
    fn delays_each_chunk_then_paces_it_and_refunds_what_was_not_written() {
        let t0 = Instant::now();
        let ms = Duration::from_millis;
        // 800 kbps = 100,000 B/s: a 10 ms grant is 1000 bytes, raised to one 1460-byte segment.
        let mut s = Shaper::new(ms(50), 800, t0);
        assert_eq!(
            s.allow(t0, 10_000, t0 + ms(10)),
            Err(t0 + ms(50)),
            "held for the delay"
        );
        assert_eq!(s.allow(t0, 10_000, t0 + ms(50)), Ok(1460));
        // The bucket had been idle: it starts 5 ms back (idle credit), then 14.6 ms for 1460 B.
        let next = t0 + ms(45) + Duration::from_micros(14_600);
        assert_eq!(s.allow(t0, 10_000, t0 + ms(51)), Err(next));
        // 460 of the 1460 bytes were not written: their time comes back.
        s.refund(460);
        assert_eq!(
            s.allow(t0, 10_000, t0 + ms(51)),
            Err(next - ms(4) - Duration::from_micros(600))
        );
        // Over a simulated second the bucket passes the rate within 2 %.
        let mut s = Shaper::new(Duration::ZERO, 8000, t0);
        let (mut now, mut sent) = (t0, 0usize);
        while now < t0 + ms(1000) {
            match s.allow(t0, 1_000_000, now) {
                Ok(n) => sent += n,
                Err(at) => now = at,
            }
        }
        assert!((sent as f64 / 1_000_000.0 - 1.0).abs() < 0.02, "{sent}");
    }

    #[test]
    fn a_datagram_goes_whole_and_the_next_waits_for_it() {
        let t0 = Instant::now();
        let mut s = Shaper::new(Duration::ZERO, 8, t0); // 1000 B/s
        assert_eq!(s.allow_whole(t0, 100, t0), Ok(()));
        assert_eq!(
            s.allow_whole(t0, 100, t0),
            Err(t0 + Duration::from_millis(100))
        );
        let mut unlimited = Shaper::new(Duration::ZERO, 0, t0);
        assert_eq!(unlimited.allow_whole(t0, 100_000, t0), Ok(()));
    }

    /// TCP (10 ms grants) and UDP (one datagram a grant) on one bucket, on a virtual clock: a
    /// second passes the rate once, not once each, and taking turns to ask first gives UDP one
    /// grant in two, 1000 bytes against 5000, so a sixth of the link. Always asking second, it
    /// would get nothing while TCP has data.
    #[test]
    fn tcp_and_udp_taking_turns_share_one_bucket() {
        let t0 = Instant::now();
        let ms = Duration::from_millis;
        let split = |turns: bool| {
            let mut s = Shaper::new(Duration::ZERO, 4000, t0); // 500,000 B/s
            let (mut now, mut tcp, mut udp, mut udp_first) = (t0, 0usize, 0usize, false);
            while now < t0 + ms(1000) {
                let mut wake = None;
                for udp_turn in [udp_first, !udp_first] {
                    let r = if udp_turn {
                        s.allow_whole(t0, 1000, now).map(|()| udp += 1000)
                    } else {
                        s.allow(t0, 1_000_000, now).map(|n| tcp += n)
                    };
                    if let Err(at) = r {
                        wake = Some(wake.map_or(at, |w: Instant| w.min(at)));
                    }
                }
                udp_first = turns && !udp_first;
                now = wake.expect("one of them waits");
            }
            (tcp, udp)
        };
        let (tcp, udp) = split(true);
        let total = (tcp + udp) as f64;
        assert!((total / 500_000.0 - 1.0).abs() < 0.02, "{tcp} + {udp}");
        assert!(
            (udp as f64 / total - 1.0 / 6.0).abs() < 0.01,
            "{tcp} + {udp}"
        );
        assert_eq!(split(false).1, 0, "without turns UDP starves");
    }

    #[test]
    fn loss_is_exact_for_a_seed() {
        let mut r = Rng::new(9);
        let lost = (0..100_000).filter(|_| r.drop(50_000)).count();
        assert!((4_000..=6_000).contains(&lost), "{lost}");
        assert!(!(0..1000).any(|_| r.drop(0)));
    }
}
