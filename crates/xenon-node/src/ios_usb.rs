//! An iPhone's screen capture re-enumerates it on usbmuxd (docs/adr/0006). Opening the capture
//! device switches the phone's USB configuration, so macOS drops it and lists it again under a new
//! usbmuxd device id; when the capture ends it does so twice more, seconds later. Every connection
//! to the old id is cut and new ones to it are refused ("no such device"), so whatever talks to
//! the phone in that gap fails: WebDriverAgent's xcodebuild, sysmontap, `installation_proxy`, the
//! crash report service.
//!
//! Only the phone's first capture to open and last to close do this. Whoever opens the first (a
//! recording, a viewer stream, the lease's held capture, `ios_hold.rs`) holds this module's gate
//! from the moment it launches the capture until the phone has come back and stayed put, and
//! whoever closes the last holds it until both later re-enumerations are over. Session starts, app
//! commands, configure, cleanup and the crash report read wait for it first. It is only ever held
//! for a real iPhone, so a wait for any other device returns at once.
//!
//! Measured on an iPhone18,2 (iOS 27.2.1, macOS, 2026-12-04, five recorded sessions): one id
//! change about a second before the capture's first frame; after it ends, two more, the first
//! 0.3 to 4.5 s and the second 5 to 9.5 s after the source was dropped.

use futures_util::future::BoxFuture;
use std::collections::HashMap;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;
use tokio::sync::watch;
use tokio::time::{sleep, timeout, Instant};

/// How long a device operation waits for the gate before going ahead anyway. Each hold ends by
/// itself (a capture's start, at most about 80 s with the helper's own timeouts, then
/// [`AFTER_START`]; a stop, [`AFTER_STOP`]); this only bounds a waiter if one never did.
pub const WAIT_LIMIT: Duration = Duration::from_secs(40);

/// How often [`settle`] asks usbmuxd: cheap, a local socket.
const POLL: Duration = Duration::from_millis(250);

/// What [`settle`] waits for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Expect {
    /// Id changes expected since the id read before the transition.
    pub changes: usize,
    /// How long the id must then stay the same.
    pub quiet: Duration,
    /// When to stop waiting regardless.
    pub limit: Duration,
}

/// After the capture's first frame: its one change has usually happened already.
pub const AFTER_START: Expect = Expect {
    changes: 1,
    quiet: Duration::from_millis(1500),
    limit: Duration::from_secs(10),
};

/// After the capture's source is dropped: two changes, the last up to 9.5 s later.
pub const AFTER_STOP: Expect = Expect {
    changes: 2,
    quiet: Duration::from_millis(1500),
    limit: Duration::from_secs(15),
};

/// After a capture that never came up: it may not have touched the device at all, so only that
/// the phone is listed, stays put and answers.
pub const AFTER_FAILED_START: Expect = Expect {
    changes: 0,
    quiet: Duration::from_millis(1500),
    limit: Duration::from_secs(10),
};

/// What usbmuxd says about a phone, so tests can stand in for it.
pub trait UsbProbe: Send + Sync {
    /// The phone's usbmuxd device id over USB, or `None` while it is not listed.
    fn device_id<'a>(&'a self, udid: &'a str) -> BoxFuture<'a, Option<u32>>;
    /// Whether lockdown answers on the phone now: listed is not enough, a connect to an id that
    /// is about to go is refused.
    fn answers<'a>(&'a self, udid: &'a str) -> BoxFuture<'a, bool>;
}

/// The real usbmuxd.
pub struct Usbmuxd;

impl UsbProbe for Usbmuxd {
    fn device_id<'a>(&'a self, udid: &'a str) -> BoxFuture<'a, Option<u32>> {
        Box::pin(async move {
            use idevice::usbmuxd::{Connection, UsbmuxdConnection};
            let list = async {
                let mut mux = UsbmuxdConnection::default().await.ok()?;
                mux.get_devices().await.ok()
            };
            timeout(Duration::from_secs(2), list)
                .await
                .ok()
                .flatten()?
                .into_iter()
                // A phone also synced over Wi-Fi is listed twice; only the cable re-enumerates.
                .find(|d| d.udid == udid && matches!(d.connection_type, Connection::Usb))
                .map(|d| d.device_id)
        })
    }

    fn answers<'a>(&'a self, udid: &'a str) -> BoxFuture<'a, bool> {
        Box::pin(async move {
            matches!(
                timeout(Duration::from_secs(3), crate::ios_device::lockdown(udid)).await,
                Ok(Ok(_))
            )
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Settled {
    /// The expected changes happened, the id stayed put and lockdown answered.
    Settled { changes: usize, waited: Duration },
    /// The limit passed first.
    TimedOut { changes: usize },
}

/// Wait until the phone has changed usbmuxd id `expect.changes` times since `before` (the id
/// before the transition, if it could be read), then kept its id for `expect.quiet` and answers
/// lockdown; or until `expect.limit`. Without `before`, no change is required.
pub async fn settle(
    probe: &dyn UsbProbe,
    udid: &str,
    before: Option<u32>,
    expect: Expect,
) -> Settled {
    settle_every(probe, udid, before, expect, POLL).await
}

async fn settle_every(
    probe: &dyn UsbProbe,
    udid: &str,
    before: Option<u32>,
    expect: Expect,
    poll: Duration,
) -> Settled {
    let started = Instant::now();
    // Without the id from before, a change that came before the first poll cannot be seen: the
    // first id seen is taken as the new one, and only listed, steady and answering is asked.
    let needed = if before.is_some() { expect.changes } else { 0 };
    let mut last = before;
    let mut changes = 0;
    let mut stable_since: Option<Instant> = None;
    loop {
        match probe.device_id(udid).await {
            Some(id) => {
                if last.is_some_and(|last| last != id) {
                    changes += 1;
                    stable_since = None;
                }
                last = Some(id);
                let since = *stable_since.get_or_insert_with(Instant::now);
                if changes >= needed && since.elapsed() >= expect.quiet {
                    if probe.answers(udid).await {
                        return Settled::Settled {
                            changes,
                            waited: started.elapsed(),
                        };
                    }
                    stable_since = None;
                }
            }
            // Gone for now: it comes back under a new id, which counts as the change.
            None => stable_since = None,
        }
        if started.elapsed() >= expect.limit {
            return Settled::TimedOut { changes };
        }
        sleep(poll).await;
    }
}

/// Per-device count of holds; device operations wait for it to be zero.
#[derive(Default)]
pub struct UsbGate {
    holds: Mutex<HashMap<String, watch::Sender<usize>>>,
}

/// The Node's one gate: the re-enumeration belongs to the host's USB, not to any one module.
pub static GATE: LazyLock<Arc<UsbGate>> = LazyLock::new(Arc::default);

/// Held only while a re-enumeration is under way, unlike [`GATE`], which a capture also takes
/// before it opens: whoever already holds that one can still wait out the previous re-enumeration.
pub static SETTLING: LazyLock<Arc<UsbGate>> = LazyLock::new(Arc::default);

/// While alive, waits on the device are held up. Taken without waiting, so it is in place before
/// the caller answers anything.
pub struct Hold {
    gate: Arc<UsbGate>,
    udid: String,
}

impl Drop for Hold {
    fn drop(&mut self) {
        let mut holds = self.gate.holds.lock().unwrap();
        if let Some(count) = holds.get(&self.udid) {
            count.send_modify(|n| *n = n.saturating_sub(1));
        }
        prune(&mut holds, &self.udid);
    }
}

/// Forget a device nothing holds or waits on; under the map's lock, so no hold or wait can be
/// starting on the entry meanwhile.
fn prune(holds: &mut HashMap<String, watch::Sender<usize>>, udid: &str) {
    if holds
        .get(udid)
        .is_some_and(|count| *count.borrow() == 0 && count.receiver_count() == 0)
    {
        holds.remove(udid);
    }
}

impl UsbGate {
    pub fn hold(self: &Arc<Self>, udid: &str) -> Hold {
        self.holds
            .lock()
            .unwrap()
            .entry(udid.to_string())
            .or_insert_with(|| watch::channel(0).0)
            .send_modify(|n| *n += 1);
        Hold {
            gate: self.clone(),
            udid: udid.to_string(),
        }
    }

    /// Whether anything holds the device now: a re-enumeration is expected or under way.
    pub fn held(&self, udid: &str) -> bool {
        self.holds
            .lock()
            .unwrap()
            .get(udid)
            .is_some_and(|count| *count.borrow() > 0)
    }

    /// Wait until nothing holds the device, at most `limit`. False if it was still held then.
    pub async fn wait(&self, udid: &str, limit: Duration) -> bool {
        let mut count = match self.holds.lock().unwrap().get(udid) {
            Some(count) => count.subscribe(),
            None => return true,
        };
        let free = timeout(limit, count.wait_for(|n| *n == 0))
            .await
            .is_ok_and(|seen| seen.is_ok());
        drop(count);
        prune(&mut self.holds.lock().unwrap(), udid);
        free
    }

    #[cfg(test)]
    fn tracked(&self, udid: &str) -> bool {
        self.holds.lock().unwrap().contains_key(udid)
    }
}

/// Keep `hold` until the phone has come back from the re-enumeration `expect` describes, on a
/// task of its own, logging how it went.
pub fn settle_then_release(
    probe: Arc<dyn UsbProbe>,
    udid: &str,
    before: Option<u32>,
    expect: Expect,
    hold: Hold,
) {
    let settling = SETTLING.hold(udid);
    let udid = udid.to_string();
    tokio::spawn(async move {
        match settle(&*probe, &udid, before, expect).await {
            Settled::Settled { changes, waited } => tracing::info!(
                device = udid,
                changes,
                ms = waited.as_millis() as u64,
                "iPhone settled after its screen capture changed"
            ),
            Settled::TimedOut { changes } => tracing::warn!(
                device = udid,
                changes,
                expected = expect.changes,
                "iPhone did not settle after its screen capture changed; going ahead"
            ),
        }
        drop(hold);
        drop(settling);
    });
}

/// The phone's last capture has just been dropped: hold the gate through the two
/// re-enumerations that follow. Called from a drop, so it takes the hold at once and reads the
/// id on a task; the first change comes 0.3 s or more after the helper's connection closes.
pub fn guard_after_last_capture(udid: &str) {
    let hold = GATE.hold(udid);
    if tokio::runtime::Handle::try_current().is_err() {
        return;
    }
    // Marked at once: the re-enumeration is coming, whenever the task below first runs.
    let settling = SETTLING.hold(udid);
    let udid = udid.to_string();
    tokio::spawn(async move {
        let probe: Arc<dyn UsbProbe> = Arc::new(Usbmuxd);
        let before = probe.device_id(&udid).await;
        settle_then_release(probe, &udid, before, AFTER_STOP, hold);
        drop(settling);
    });
}

/// Wait for [`GATE`] on the device before touching it; logs and goes ahead if it is still held.
pub async fn wait_settled(udid: &str) {
    if !GATE.wait(udid, WAIT_LIMIT).await {
        tracing::warn!(
            device = udid,
            "the iPhone is still being re-enumerated after a screen capture; going ahead"
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Tests run the measured timings on a clock 25 times faster: one "second" is 40 ms.
    const SECOND_MS: f64 = 40.0;

    fn secs(s: f64) -> Duration {
        Duration::from_secs_f64(s * SECOND_MS / 1000.0)
    }

    fn scaled(expect: Expect) -> Expect {
        let scale = |d: Duration| secs(d.as_secs_f64());
        Expect {
            changes: expect.changes,
            quiet: scale(expect.quiet),
            limit: scale(expect.limit),
        }
    }

    /// A phone whose id follows `script` over "seconds", counted in polls of a quarter each, so
    /// what it answers never depends on how promptly a loaded machine runs the polls. The tests
    /// that use it run on tokio's paused clock: `settle` measures its quiet spell and limit in
    /// time, and on a real clock a slow machine stretched the polls until a quiet spell passed
    /// before the scripted change came (seen once on a macOS runner). Paused, each poll takes
    /// exactly a quarter "second", so time and the script cannot drift apart.
    struct Scripted {
        polls: std::sync::atomic::AtomicUsize,
        script: fn(f64) -> Option<u32>,
        answers: fn(f64) -> bool,
    }

    impl Scripted {
        fn new(script: fn(f64) -> Option<u32>) -> Self {
            Scripted {
                polls: Default::default(),
                script,
                answers: |_| true,
            }
        }
        fn now(&self) -> f64 {
            self.polls.load(std::sync::atomic::Ordering::SeqCst) as f64 * 0.25
        }
    }

    impl UsbProbe for Scripted {
        fn device_id<'a>(&'a self, _: &'a str) -> BoxFuture<'a, Option<u32>> {
            Box::pin(async move {
                let id = (self.script)(self.now());
                self.polls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                id
            })
        }
        fn answers<'a>(&'a self, _: &'a str) -> BoxFuture<'a, bool> {
            Box::pin(async move { (self.answers)(self.now()) })
        }
    }

    async fn run(probe: &Scripted, before: Option<u32>, expect: Expect) -> Settled {
        // A poll of a quarter "second", as the real one.
        settle_every(probe, "phone", before, scaled(expect), secs(0.25)).await
    }

    #[tokio::test(start_paused = true)]
    async fn a_stop_waits_for_both_re_enumerations_and_a_quiet_spell() {
        // As measured: 297 while capturing, gone at 4 s, 298 from 5 s, gone at 9 s, 299 from 9.5 s.
        let probe = Scripted::new(|t| match t {
            t if t < 4.0 => Some(297),
            t if t < 5.0 => None,
            t if t < 9.0 => Some(298),
            t if t < 9.5 => None,
            _ => Some(299),
        });
        let outcome = run(&probe, Some(297), AFTER_STOP).await;
        let Settled::Settled { changes, waited } = outcome else {
            panic!("did not settle: {outcome:?}");
        };
        assert_eq!(changes, 2);
        assert!(
            waited >= secs(11.0),
            "settled before the quiet spell: {waited:?}"
        );
    }

    #[tokio::test(start_paused = true)]
    async fn the_gap_between_the_two_re_enumerations_is_not_taken_for_settled() {
        // Back and quiet for four seconds after the first change: still one change short.
        let probe = Scripted::new(|t| {
            if t < 0.5 {
                Some(10)
            } else if t < 5.0 {
                Some(11)
            } else {
                Some(12)
            }
        });
        let outcome = run(&probe, Some(10), AFTER_STOP).await;
        let Settled::Settled { changes: 2, waited } = outcome else {
            panic!("unexpected: {outcome:?}");
        };
        assert!(
            waited >= secs(6.5),
            "settled between the changes: {waited:?}"
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_start_whose_change_already_happened_settles_after_the_quiet_spell() {
        let probe = Scripted::new(|_| Some(297));
        let outcome = run(&probe, Some(296), AFTER_START).await;
        let Settled::Settled { changes: 1, waited } = outcome else {
            panic!("unexpected: {outcome:?}");
        };
        assert!(waited >= secs(1.5), "{waited:?}");
    }

    #[tokio::test(start_paused = true)]
    async fn a_phone_that_is_listed_but_does_not_answer_is_not_settled() {
        let mut probe = Scripted::new(|_| Some(298));
        probe.answers = |t| t >= 4.0;
        let outcome = run(&probe, Some(297), AFTER_START).await;
        let Settled::Settled { waited, .. } = outcome else {
            panic!("did not settle: {outcome:?}");
        };
        assert!(waited >= secs(4.0), "{waited:?}");
    }

    #[tokio::test(start_paused = true)]
    async fn a_re_enumeration_that_never_comes_gives_up_at_the_limit() {
        let probe = Scripted::new(|_| Some(297));
        let started = Instant::now();
        let outcome = run(&probe, Some(297), AFTER_STOP).await;
        assert_eq!(outcome, Settled::TimedOut { changes: 0 });
        assert!(started.elapsed() >= secs(15.0));
    }

    #[tokio::test(start_paused = true)]
    async fn without_the_id_from_before_a_steady_answering_phone_is_settled() {
        // The change may have come before the first poll; waiting for one would run to the limit.
        let probe = Scripted::new(|_| Some(297));
        let outcome = run(&probe, None, AFTER_START).await;
        let Settled::Settled { changes: 0, waited } = outcome else {
            panic!("unexpected: {outcome:?}");
        };
        assert!(waited >= secs(1.5) && waited < secs(10.0), "{waited:?}");
        // A change seen while it is still unsteady restarts the quiet spell.
        let probe = Scripted::new(|t| if t < 1.0 { Some(5) } else { Some(6) });
        let outcome = run(&probe, None, AFTER_START).await;
        assert!(
            matches!(outcome, Settled::Settled { changes: 1, .. }),
            "{outcome:?}"
        );
    }

    #[tokio::test]
    async fn a_wait_returns_at_once_for_a_device_nothing_holds() {
        let gate = Arc::new(UsbGate::default());
        let limit = Duration::from_secs(5);
        let started = Instant::now();
        assert!(gate.wait("android-serial", limit).await);
        // A hold on another device changes nothing.
        let _other = gate.hold("iphone");
        assert!(gate.wait("android-serial", limit).await);
        assert!(started.elapsed() < Duration::from_secs(1));
    }

    #[tokio::test]
    async fn a_wait_lasts_until_every_hold_is_dropped() {
        let gate = Arc::new(UsbGate::default());
        let first = gate.hold("iphone");
        let second = gate.hold("iphone");
        let waiter = {
            let gate = gate.clone();
            tokio::spawn(async move { gate.wait("iphone", Duration::from_secs(5)).await })
        };
        sleep(Duration::from_millis(50)).await;
        drop(first);
        sleep(Duration::from_millis(100)).await;
        assert!(!waiter.is_finished(), "went ahead while one hold remained");
        drop(second);
        assert!(timeout(Duration::from_secs(1), waiter)
            .await
            .unwrap()
            .unwrap());
        // Free again afterwards, and forgotten once nothing holds or waits on it.
        assert!(gate.wait("iphone", Duration::from_millis(1)).await);
        assert!(!gate.tracked("iphone"));
    }

    #[tokio::test]
    async fn a_wait_gives_up_at_its_limit() {
        let gate = Arc::new(UsbGate::default());
        let _stuck = gate.hold("iphone");
        assert!(!gate.wait("iphone", Duration::from_millis(50)).await);
    }
}
