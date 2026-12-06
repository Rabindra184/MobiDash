//! A screen capture held open for the whole of a real iPhone's lease, so nothing that happens
//! during the lease re-enumerates the phone on usbmuxd (`ios_usb.rs`, docs/adr/0006).
//!
//! Only the first capture of a phone to open and the last to close switch its USB configuration
//! (measured 2026-12-04: a second capture opened and closed beside a first changed nothing). A
//! viewer's stream or a recording started or stopped mid-session was therefore the first or the
//! last, and the re-enumeration it caused cut the running session's connections: a command in
//! flight failed with "socket hang up". Holding one capture from the grant, before the session's
//! WebDriverAgent starts, until cleanup, after Appium has stopped, makes every other capture of
//! the lease a second one.
//!
//! The held capture is opened like a recording's: the `ios_usb` gate is taken before the grant is
//! answered (when no other capture of the phone runs) and released once the phone is back, so the
//! session start, app commands and the grant's app listing wait it out. Its close takes the gate
//! again for the two re-enumerations that follow (`ios::Capture::guard_last_close`), unless
//! another capture still runs. Viewers and recordings wait for it to be up before they open
//! theirs ([`wait_up`]): two captures opening at once could meet the phone mid-switch.
//!
//! It is a small picture (`MAX_SIZE`) whose frames are read and dropped. One that cannot open is
//! logged and the lease goes on as before. One that ends during the lease is not opened again:
//! opening it would be the very re-enumeration it exists to avoid.

use crate::ios;
use crate::ios_usb::{self, UsbProbe};
use futures_util::future::BoxFuture;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::sync::{oneshot, watch};
use tokio::time::timeout;
use tracing::{info, warn};
use xenon_proto::{Platform, ReportedDevice};

/// The held capture's long edge. Its frames are never looked at; small keeps the encoder cheap.
const MAX_SIZE: u32 = 320;
/// How long a viewer or recording waits for a held capture still opening (the helper's own
/// limits: 45 s to connect, then 20 s for the first frame, are longer, but an iPhone's capture
/// opens in 1 to 5 s). Waking a sleeping phone comes before the open, so the most that takes is added.
pub const UP_WAIT: Duration = Duration::from_secs(20 + crate::ios_wake::WORST.as_secs());
/// How long a close waits for the held capture's task to drop it.
const CLOSE_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum State {
    Opening,
    Up,
}

/// The held captures, by udid, for viewers and recordings to see.
static STATES: LazyLock<Mutex<HashMap<String, watch::Sender<State>>>> =
    LazyLock::new(Default::default);

/// Whether a held capture of the phone is opening or up now.
pub fn present(udid: &str) -> bool {
    STATES.lock().unwrap().contains_key(udid)
}

/// Whether a held capture of the phone is up: at once when there is none (false) or it is up
/// (true), else once it is up or gone, or [`UP_WAIT`]-like `limit` passes (false).
pub async fn wait_up(udid: &str, limit: Duration) -> bool {
    let mut state = match STATES.lock().unwrap().get(udid) {
        Some(state) => state.subscribe(),
        None => return false,
    };
    let up = matches!(
        timeout(limit, state.wait_for(|s| *s == State::Up)).await,
        Ok(Ok(_))
    );
    up
}

/// Counts as an up held capture of the phone until dropped, for other modules' tests.
#[cfg(test)]
pub(crate) fn held_up_for_test(udid: &str) -> impl Drop {
    struct Up(String);
    impl Drop for Up {
        fn drop(&mut self) {
            STATES.lock().unwrap().remove(&self.0);
        }
    }
    STATES
        .lock()
        .unwrap()
        .insert(udid.to_string(), watch::channel(State::Up).0);
    Up(udid.to_string())
}

/// What keeps a held capture running (dropping it closes the capture) and its frames.
pub type Opened = (Box<dyn Send + Sync>, Box<dyn AsyncRead + Unpin + Send>);

/// Opens a capture of a phone: `ios::start_capture` on a Node, a fake in tests.
pub type Open = Arc<
    dyn Fn(PathBuf, String, Option<String>) -> BoxFuture<'static, anyhow::Result<Opened>>
        + Send
        + Sync,
>;

struct Held {
    id: u64,
    lease_id: String,
    stop: watch::Sender<bool>,
    /// Resolves once the capture is dropped.
    closed: oneshot::Receiver<()>,
    task: tokio::task::AbortHandle,
    /// It failed to open or ended by itself; not opened again for this lease.
    gone: bool,
}

pub struct Holder {
    app: Option<PathBuf>,
    enabled: bool,
    inventory: watch::Receiver<Vec<ReportedDevice>>,
    usb: Option<Arc<dyn UsbProbe>>,
    open: Open,
    held: Mutex<HashMap<String, Held>>,
    /// One open or close at a time per phone.
    turns: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    ids: std::sync::atomic::AtomicU64,
}

impl Holder {
    /// `app` is XenonCapture.app; without it, or with `enabled` false, nothing is held.
    pub fn new(
        app: Option<PathBuf>,
        enabled: bool,
        inventory: watch::Receiver<Vec<ReportedDevice>>,
    ) -> Self {
        let open: Open = Arc::new(|app: PathBuf, udid: String, name: Option<String>| {
            Box::pin(async move {
                // This capture is the lease's own, so it may wake the phone; viewers' and
                // recordings' do not (`ios_wake.rs`).
                crate::ios_wake::wake(&udid).await;
                let mut capture =
                    ios::start_capture(&app, &udid, name.as_deref(), MAX_SIZE).await?;
                capture.guard_last_close();
                let video = capture
                    .video
                    .take()
                    .ok_or_else(|| anyhow::anyhow!("no video socket"))?;
                Ok((
                    Box::new(capture) as Box<dyn Send + Sync>,
                    Box::new(video) as _,
                ))
            })
        });
        Holder {
            app,
            enabled,
            inventory,
            usb: Some(Arc::new(ios_usb::Usbmuxd)),
            open,
            held: Mutex::default(),
            turns: Mutex::default(),
            ids: Default::default(),
        }
    }

    #[cfg(test)]
    fn for_test(
        inventory: watch::Receiver<Vec<ReportedDevice>>,
        usb: Option<Arc<dyn UsbProbe>>,
        open: Open,
    ) -> Self {
        Holder {
            app: Some(PathBuf::from("/fake/XenonCapture.app")),
            enabled: true,
            inventory,
            usb,
            open,
            held: Mutex::default(),
            turns: Mutex::default(),
            ids: Default::default(),
        }
    }

    async fn turn(&self, udid: &str) -> tokio::sync::OwnedMutexGuard<()> {
        let lock = self
            .turns
            .lock()
            .unwrap()
            .entry(udid.to_string())
            .or_default()
            .clone();
        lock.lock_owned().await
    }

    /// Whether this Node holds a capture for the phone's leases: a real iPhone, with the helper.
    fn holds_for(&self, udid: &str) -> Option<ReportedDevice> {
        if !self.enabled || self.app.is_none() || crate::simulator::is_simulator(udid) {
            return None;
        }
        self.inventory
            .borrow()
            .iter()
            .find(|d| d.udid == udid && d.platform == Platform::Ios)
            .cloned()
    }

    /// Hold a capture of the phone for `lease_id`, granted now. Returns once the `ios_usb` gate
    /// is taken (when the open will re-enumerate the phone), before the capture is up: whatever
    /// the grant lets start next waits for the phone to come back. A capture held for another
    /// lease is closed first. Never fails: a capture that cannot open is logged.
    pub async fn open(self: &Arc<Self>, udid: &str, lease_id: &str) {
        let Some(device) = self.holds_for(udid) else {
            return;
        };
        let _turn = self.turn(udid).await;
        let same = self
            .held
            .lock()
            .unwrap()
            .get(udid)
            .map(|h| h.lease_id == lease_id);
        match same {
            // Also when it failed or ended: opening it now would re-enumerate the phone under the
            // lease's session (a grant the Hub sends again after a reconnect).
            Some(true) => return,
            Some(false) => {
                let mut held = self.held.lock().unwrap();
                let entry = held.get_mut(udid).expect("seen above, under the turn");
                if entry.gone {
                    held.remove(udid);
                } else {
                    // An earlier lease that got no cleanup: the newer one takes its capture over.
                    // Closing it and opening ours would re-enumerate the phone twice, and the
                    // Hub gives a grant only seconds.
                    info!(
                        device = udid,
                        from = entry.lease_id,
                        to = lease_id,
                        "the held screen capture passes to a newer lease"
                    );
                    entry.lease_id = lease_id.to_string();
                    return;
                }
            }
            None => {}
        }
        // A viewer's capture already running means the phone is switched; ours changes nothing.
        let hold = (ios::captures_open(udid) == 0).then(|| ios_usb::GATE.hold(udid));
        let (state_tx, _) = watch::channel(State::Opening);
        STATES
            .lock()
            .unwrap()
            .insert(udid.to_string(), state_tx.clone());
        let id = self.ids.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let (stop_tx, stop_rx) = watch::channel(false);
        let (closed_tx, closed_rx) = oneshot::channel();
        let (registered_tx, registered_rx) = oneshot::channel::<()>();
        let this = self.clone();
        let udid_owned = udid.to_string();
        let task = tokio::spawn(async move {
            // Registered first, so the task can never finish before its entry exists.
            let _ = registered_rx.await;
            let stopped = this.run(&device, id, hold, state_tx, stop_rx).await;
            let _ = closed_tx.send(());
            let mut held = this.held.lock().unwrap();
            if let Some(h) = held.get_mut(&udid_owned).filter(|h| h.id == id) {
                if stopped {
                    held.remove(&udid_owned);
                } else {
                    // Kept, so a repeated grant of the same lease does not open it again.
                    h.gone = true;
                }
            }
        });
        self.held.lock().unwrap().insert(
            udid.to_string(),
            Held {
                id,
                lease_id: lease_id.to_string(),
                stop: stop_tx,
                closed: closed_rx,
                task: task.abort_handle(),
                gone: false,
            },
        );
        let _ = registered_tx.send(());
    }

    async fn run(
        &self,
        device: &ReportedDevice,
        id: u64,
        hold: Option<ios_usb::Hold>,
        state: watch::Sender<State>,
        mut stop: watch::Receiver<bool>,
    ) -> bool {
        let udid = device.udid.as_str();
        let probe = self.usb.clone();
        // A previous capture's re-enumeration, if any, is over before the phone is talked to. Here
        // and not in `open`: the Hub gives a grant only seconds.
        ios_usb::SETTLING.wait(udid, ios_usb::WAIT_LIMIT).await;
        // Read before the helper opens the capture device, which changes it.
        let before = match (&probe, &hold) {
            (Some(probe), Some(_)) => probe.device_id(udid).await,
            _ => None,
        };
        let app = self.app.clone().expect("checked by holds_for");
        let opened = (self.open)(app, udid.to_string(), device.name.clone()).await;
        let (keep, mut video) = match opened {
            Ok(opened) => opened,
            Err(e) => {
                warn!(device = udid, error = %format!("{e:#}"), "could not hold the iPhone's screen capture for its lease; a viewer or recording may cut its session");
                release(probe, udid, before, ios_usb::AFTER_FAILED_START, hold);
                forget(udid, &state);
                return false;
            }
        };
        release(probe, udid, before, ios_usb::AFTER_START, hold);
        state.send_replace(State::Up);
        info!(
            device = udid,
            id, "holding the iPhone's screen capture for its lease"
        );
        let mut sink = vec![0u8; 64 * 1024];
        let ended = loop {
            tokio::select! {
                read = video.read(&mut sink) => match read {
                    Ok(0) => break Some("the capture ended".to_string()),
                    Ok(_) => {}
                    Err(e) => break Some(format!("{e}")),
                },
                changed = stop.changed() => if changed.is_err() || *stop.borrow() { break None },
            }
        };
        let stopped = ended.is_none();
        if let Some(reason) = ended {
            warn!(device = udid, reason, "the held screen capture ended during the lease; not opened again, since opening it would re-enumerate the phone");
        }
        // Not up from here, so nothing new waits to join it.
        forget(udid, &state);
        // The frames first: the helper exits when its connection closes. The capture's own guard
        // then holds the gate for the re-enumerations, if it was the phone's last.
        drop(video);
        drop(keep);
        stopped
    }

    /// Close the phone's held capture (only `lease_id`'s, when given). Returns once it is dropped
    /// and, if it was the phone's last capture, the `ios_usb` gate is held, so what follows waits
    /// out the re-enumerations. Call after the session's Appium and WebDriverAgent have stopped.
    pub async fn close(&self, udid: &str, lease_id: Option<&str>, reason: &str) {
        let _turn = self.turn(udid).await;
        self.close_inner(udid, lease_id, reason).await;
    }

    async fn close_inner(&self, udid: &str, lease_id: Option<&str>, reason: &str) {
        let held = {
            let mut all = self.held.lock().unwrap();
            match all.get(udid) {
                Some(h) if lease_id.is_none_or(|id| id == h.lease_id) => all.remove(udid),
                _ => None,
            }
        };
        let Some(held) = held else { return };
        if held.gone {
            return;
        }
        info!(
            device = udid,
            lease = held.lease_id,
            reason,
            "closing the held screen capture"
        );
        let _ = held.stop.send(true);
        if timeout(CLOSE_TIMEOUT, held.closed).await.is_err() {
            warn!(
                device = udid,
                "the held screen capture did not close in time; abandoning it"
            );
            held.task.abort();
            // The helper may still be opening or exiting, and either re-enumerates the phone.
            if let Some(probe) = self.usb.clone() {
                let hold = ios_usb::GATE.hold(udid);
                let before = probe.device_id(udid).await;
                release(Some(probe), udid, before, ios_usb::AFTER_STOP, Some(hold));
            }
            STATES.lock().unwrap().remove(udid);
        }
    }

    /// Runs a cleanup's device work with the lease's capture still held, and closes it after. The
    /// session's crash reports are read first, as before the capture was held through cleanup:
    /// the work terminates and uninstalls apps, which must not mix into the session's reports.
    /// While the capture is held no other capture of the phone is the last, so a viewer that
    /// closes during the work re-enumerates nothing under it; the phone re-enumerates once, at
    /// this close, after the work.
    pub async fn clean_while_held<T>(
        &self,
        udid: &str,
        reads: &ios_usb::UsbGate,
        limit: Duration,
        work: impl std::future::Future<Output = T>,
    ) -> T {
        if !reads.wait(udid, limit).await {
            warn!(
                device = udid,
                "the session's crash reports are still being read; cleaning the phone anyway"
            );
        }
        // With no capture held (turned off, or it failed or ended), a viewer closing just before
        // this was the phone's last capture: let the phone come back before the work.
        ios_usb::wait_settled(udid).await;
        let out = work.await;
        self.close(udid, None, "cleanup").await;
        out
    }

    /// Whether a capture is held for this lease of the phone now.
    pub fn holds(&self, udid: &str, lease_id: &str) -> bool {
        self.held
            .lock()
            .unwrap()
            .get(udid)
            .is_some_and(|h| h.lease_id == lease_id && !h.gone)
    }
}

fn forget(udid: &str, state: &watch::Sender<State>) {
    let mut states = STATES.lock().unwrap();
    if states.get(udid).is_some_and(|s| s.same_channel(state)) {
        states.remove(udid);
    }
}

fn release(
    probe: Option<Arc<dyn UsbProbe>>,
    udid: &str,
    before: Option<u32>,
    expect: ios_usb::Expect,
    hold: Option<ios_usb::Hold>,
) {
    if let (Some(probe), Some(hold)) = (probe, hold) {
        ios_usb::settle_then_release(probe, udid, before, expect, hold);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct FakeUsb(Mutex<Option<u32>>);

    impl UsbProbe for FakeUsb {
        fn device_id<'a>(&'a self, _: &'a str) -> BoxFuture<'a, Option<u32>> {
            Box::pin(async move { *self.0.lock().unwrap() })
        }
        fn answers<'a>(&'a self, _: &'a str) -> BoxFuture<'a, bool> {
            Box::pin(async { true })
        }
    }

    fn iphone(udid: &str) -> watch::Receiver<Vec<ReportedDevice>> {
        watch::channel(vec![ReportedDevice {
            udid: udid.into(),
            platform: Platform::Ios,
            os_version: "27.2".into(),
            model: None,
            manufacturer: None,
            name: Some("iPhone".into()),
            device_type: None,
            ready: true,
            not_ready_reason: None,
            audio: None,
            capabilities: None,
        }])
        .1
    }

    /// Opens fake captures; each one's far end is kept so a test can end it, and counted.
    struct Fakes {
        opened: AtomicUsize,
        ends: Mutex<Vec<tokio::io::DuplexStream>>,
        fail: std::sync::atomic::AtomicBool,
        delay: Mutex<Duration>,
    }

    fn fakes() -> (Arc<Fakes>, Open) {
        let fakes = Arc::new(Fakes {
            opened: AtomicUsize::new(0),
            ends: Mutex::default(),
            fail: Default::default(),
            delay: Mutex::new(Duration::ZERO),
        });
        let f = fakes.clone();
        let open: Open = Arc::new(move |_, _, _| {
            let f = f.clone();
            Box::pin(async move {
                let delay = *f.delay.lock().unwrap();
                tokio::time::sleep(delay).await;
                if f.fail.load(Ordering::SeqCst) {
                    anyhow::bail!("no camera permission");
                }
                f.opened.fetch_add(1, Ordering::SeqCst);
                let (ours, theirs) = tokio::io::duplex(64);
                f.ends.lock().unwrap().push(theirs);
                Ok((Box::new(()) as Box<dyn Send + Sync>, Box::new(ours) as _))
            })
        });
        (fakes, open)
    }

    async fn up_within(udid: &str) -> bool {
        wait_up(udid, Duration::from_secs(2)).await
    }

    #[tokio::test]
    async fn a_lease_holds_one_capture_until_it_is_closed() {
        const PHONE: &str = "00008150-HOLD-ONE";
        let (fakes, open) = fakes();
        let holder = Arc::new(Holder::for_test(iphone(PHONE), None, open));
        holder.open(PHONE, "lease-1").await;
        assert!(up_within(PHONE).await);
        // A second open of the same lease (a repeated grant) changes nothing.
        holder.open(PHONE, "lease-1").await;
        assert_eq!(fakes.opened.load(Ordering::SeqCst), 1);
        assert!(holder.holds(PHONE, "lease-1"));
        // Another lease's close leaves it alone.
        holder.close(PHONE, Some("lease-0"), "test").await;
        assert!(present(PHONE));
        holder.close(PHONE, Some("lease-1"), "test").await;
        assert!(!present(PHONE));
        assert!(!holder.holds(PHONE, "lease-1"));
    }

    #[tokio::test]
    async fn a_newer_lease_takes_over_the_older_ones_capture_without_reopening_it() {
        const PHONE: &str = "00008150-HOLD-NEWER";
        let (fakes, open) = fakes();
        let holder = Arc::new(Holder::for_test(iphone(PHONE), None, open));
        holder.open(PHONE, "lease-1").await;
        assert!(up_within(PHONE).await);
        holder.open(PHONE, "lease-2").await;
        assert!(up_within(PHONE).await);
        assert_eq!(fakes.opened.load(Ordering::SeqCst), 1);
        assert!(holder.holds(PHONE, "lease-2"));
        assert!(!holder.holds(PHONE, "lease-1"));
        // The older lease's late cleanup no longer closes it.
        holder.close(PHONE, Some("lease-1"), "test").await;
        assert!(present(PHONE));
        holder.close(PHONE, None, "test").await;
        assert!(!present(PHONE));
    }

    #[tokio::test]
    async fn cleanup_goes_on_once_a_crash_read_overruns_its_wait() {
        const PHONE: &str = "00008150-HOLD-CRASH-OVERRUN";
        let (_fakes, open) = fakes();
        let holder = Arc::new(Holder::for_test(iphone(PHONE), None, open));
        holder.open(PHONE, "lease-1").await;
        assert!(up_within(PHONE).await);
        let reads: Arc<ios_usb::UsbGate> = Arc::default();
        let _reading = reads.hold(PHONE);
        let worked = holder
            .clean_while_held(PHONE, &reads, Duration::from_millis(100), async { true })
            .await;
        assert!(worked);
        assert!(!present(PHONE));
    }

    #[tokio::test]
    async fn the_phone_is_not_opened_while_a_previous_capture_is_still_re_enumerating() {
        const PHONE: &str = "00008150-HOLD-AFTER-SETTLING";
        let (_fakes, open) = fakes();
        let holder = Arc::new(Holder::for_test(iphone(PHONE), None, open));
        let settling = ios_usb::SETTLING.hold(PHONE);
        holder.open(PHONE, "lease-1").await;
        assert!(
            !wait_up(PHONE, Duration::from_millis(200)).await,
            "opened while the phone was re-enumerating"
        );
        drop(settling);
        assert!(up_within(PHONE).await);
        holder.close(PHONE, None, "test").await;
    }

    #[tokio::test]
    async fn the_cleanup_work_waits_for_a_phone_still_re_enumerating() {
        // No capture is held here, as when it is turned off or died.
        const PHONE: &str = "00008150-HOLD-SETTLE-FIRST";
        let (_fakes, open) = fakes();
        let holder = Arc::new(Holder::for_test(iphone(PHONE), None, open));
        let settling = ios_usb::GATE.hold(PHONE);
        let started = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let cleaning = {
            let (holder, started) = (holder.clone(), started.clone());
            tokio::spawn(async move {
                let reads: Arc<ios_usb::UsbGate> = Arc::default();
                holder
                    .clean_while_held(PHONE, &reads, Duration::from_secs(5), async {
                        started.store(true, Ordering::SeqCst);
                    })
                    .await
            })
        };
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(
            !started.load(Ordering::SeqCst),
            "the work began while the phone was re-enumerating"
        );
        drop(settling);
        timeout(Duration::from_secs(2), cleaning)
            .await
            .unwrap()
            .unwrap();
        assert!(started.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn cleanup_work_runs_with_the_capture_held_and_it_closes_only_after() {
        // A viewer that closes during the work is then never the phone's last capture.
        const PHONE: &str = "00008150-HOLD-THROUGH-CLEANUP";
        let (_fakes, open) = fakes();
        let holder = Arc::new(Holder::for_test(iphone(PHONE), None, open));
        holder.open(PHONE, "lease-1").await;
        assert!(up_within(PHONE).await);
        let reads: Arc<ios_usb::UsbGate> = Arc::default();
        let held_during_work = holder
            .clean_while_held(PHONE, &reads, Duration::from_secs(5), async {
                tokio::time::sleep(Duration::from_millis(100)).await;
                holder.holds(PHONE, "lease-1") && present(PHONE)
            })
            .await;
        assert!(
            held_during_work,
            "the capture was closed before the cleanup's work"
        );
        assert!(!present(PHONE), "the capture outlived the cleanup");
    }

    #[tokio::test]
    async fn a_viewer_closing_during_the_cleanup_is_not_the_phones_last_capture() {
        const PHONE: &str = "00008150-HOLD-VIEWER-IN-CLEANUP";
        // The held capture counts as a running capture, as the real one does.
        let open: Open = Arc::new(|_, udid: String, _| {
            Box::pin(async move {
                // The far end lives with the capture, so its frames never end on their own.
                let (ours, theirs) = tokio::io::duplex(64);
                let keep = (ios::capture_open_for_test(&udid), theirs);
                Ok((Box::new(keep) as Box<dyn Send + Sync>, Box::new(ours) as _))
            })
        });
        let holder = Arc::new(Holder::for_test(iphone(PHONE), None, open));
        holder.open(PHONE, "lease-1").await;
        assert!(up_within(PHONE).await);
        let viewer = ios::capture_open_for_test(PHONE);
        assert_eq!(ios::captures_open(PHONE), 2);
        let reads: Arc<ios_usb::UsbGate> = Arc::default();
        let left_after_viewer = holder
            .clean_while_held(PHONE, &reads, Duration::from_secs(5), async {
                drop(viewer);
                ios::captures_open(PHONE)
            })
            .await;
        assert_eq!(
            left_after_viewer, 1,
            "the viewer was the phone's last capture"
        );
    }

    #[tokio::test]
    async fn the_cleanup_waits_for_the_sessions_crash_reports_before_its_work() {
        const PHONE: &str = "00008150-HOLD-READS-FIRST";
        let (_fakes, open) = fakes();
        let holder = Arc::new(Holder::for_test(iphone(PHONE), None, open));
        holder.open(PHONE, "lease-1").await;
        assert!(up_within(PHONE).await);
        let reads: Arc<ios_usb::UsbGate> = Arc::default();
        let reading = reads.hold(PHONE);
        let started = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let cleaning = {
            let (holder, reads, started) = (holder.clone(), reads.clone(), started.clone());
            tokio::spawn(async move {
                holder
                    .clean_while_held(PHONE, &reads, Duration::from_secs(5), async {
                        started.store(true, Ordering::SeqCst);
                    })
                    .await
            })
        };
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(
            !started.load(Ordering::SeqCst),
            "the work began under a crash read"
        );
        drop(reading);
        timeout(Duration::from_secs(2), cleaning)
            .await
            .unwrap()
            .unwrap();
        assert!(started.load(Ordering::SeqCst));
        assert!(!present(PHONE));
    }

    #[tokio::test]
    async fn the_open_holds_device_work_until_the_phone_is_back() {
        const PHONE: &str = "00008150-HOLD-GATE";
        let usb = Arc::new(FakeUsb(Mutex::new(Some(10))));
        let (fakes, open) = fakes();
        *fakes.delay.lock().unwrap() = Duration::from_millis(100);
        let holder = Arc::new(Holder::for_test(iphone(PHONE), Some(usb.clone()), open));
        holder.open(PHONE, "lease-1").await;
        // Taken before `open` returned: a session start the grant lets through must find it.
        assert!(!ios_usb::GATE.wait(PHONE, Duration::from_millis(400)).await);
        *usb.0.lock().unwrap() = Some(11);
        assert!(ios_usb::GATE.wait(PHONE, Duration::from_secs(4)).await);
        holder.close(PHONE, None, "test").await;
    }

    #[tokio::test]
    async fn beside_a_running_viewer_the_open_holds_nothing() {
        const PHONE: &str = "00008150-HOLD-BESIDE-VIEWER";
        let usb = Arc::new(FakeUsb(Mutex::new(Some(20))));
        let (_fakes, open) = fakes();
        let holder = Arc::new(Holder::for_test(iphone(PHONE), Some(usb), open));
        let _viewer = ios::capture_open_for_test(PHONE);
        holder.open(PHONE, "lease-1").await;
        assert!(ios_usb::GATE.wait(PHONE, Duration::from_millis(1)).await);
        holder.close(PHONE, None, "test").await;
    }

    #[tokio::test]
    async fn a_capture_that_cannot_open_leaves_the_lease_alone_and_waits_for_nothing() {
        const PHONE: &str = "00008150-HOLD-FAILS";
        let (fakes, open) = fakes();
        fakes.fail.store(true, Ordering::SeqCst);
        let holder = Arc::new(Holder::for_test(iphone(PHONE), None, open));
        holder.open(PHONE, "lease-1").await;
        assert!(!up_within(PHONE).await);
        assert!(!present(PHONE));
        fakes.fail.store(false, Ordering::SeqCst);
        holder.open(PHONE, "lease-1").await;
        assert_eq!(
            fakes.opened.load(Ordering::SeqCst),
            0,
            "not tried again for the same lease"
        );
        holder.close(PHONE, None, "test").await;
    }

    #[tokio::test]
    async fn a_capture_that_ends_during_the_lease_is_not_opened_again() {
        const PHONE: &str = "00008150-HOLD-ENDS";
        let (fakes, open) = fakes();
        let holder = Arc::new(Holder::for_test(iphone(PHONE), None, open));
        holder.open(PHONE, "lease-1").await;
        assert!(up_within(PHONE).await);
        fakes.ends.lock().unwrap().clear();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while (present(PHONE) || holder.holds(PHONE, "lease-1"))
            && tokio::time::Instant::now() < deadline
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(!present(PHONE));
        assert!(!holder.holds(PHONE, "lease-1"));
        // The same lease's grant again (after a reconnect) must not reopen it under the session.
        holder.open(PHONE, "lease-1").await;
        assert_eq!(fakes.opened.load(Ordering::SeqCst), 1);
        assert!(!present(PHONE));
        // The next lease holds its own.
        holder.open(PHONE, "lease-2").await;
        assert!(up_within(PHONE).await);
        assert_eq!(fakes.opened.load(Ordering::SeqCst), 2);
        holder.close(PHONE, None, "test").await;
    }

    #[tokio::test]
    async fn a_viewer_waits_for_a_capture_still_opening() {
        const PHONE: &str = "00008150-HOLD-WAIT-UP";
        let (fakes, open) = fakes();
        *fakes.delay.lock().unwrap() = Duration::from_millis(300);
        let holder = Arc::new(Holder::for_test(iphone(PHONE), None, open));
        assert!(
            !wait_up(PHONE, Duration::from_secs(1)).await,
            "none held: no wait"
        );
        holder.open(PHONE, "lease-1").await;
        assert!(present(PHONE));
        let asked = tokio::time::Instant::now();
        assert!(wait_up(PHONE, Duration::from_secs(2)).await);
        assert!(asked.elapsed() >= Duration::from_millis(200));
        holder.close(PHONE, None, "test").await;
    }

    #[tokio::test]
    async fn nothing_is_held_for_android_simulators_or_without_the_helper() {
        const PHONE: &str = "00008150-HOLD-NONE";
        let (fakes, open) = fakes();
        let mut android = iphone(PHONE).borrow().clone();
        android[0].platform = Platform::Android;
        let holder = Arc::new(Holder::for_test(
            watch::channel(android).1,
            None,
            open.clone(),
        ));
        holder.open(PHONE, "lease-1").await;
        let mut off = Holder::for_test(iphone(PHONE), None, open);
        off.enabled = false;
        Arc::new(off).open(PHONE, "lease-1").await;
        assert_eq!(fakes.opened.load(Ordering::SeqCst), 0);
        assert!(!present(PHONE));
    }
}
