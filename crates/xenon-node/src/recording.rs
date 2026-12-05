//! Session recording (docs/adr/0018). When a lease is granted with `recording`, the Node captures
//! the device with a source of its own, independent of any viewer stream, writes MP4 files into a
//! spool directory and uploads them as `video` artifacts of the session.
//!
//! A recording may also be started and stopped mid-lease (`recording.start`, `recording.stop`,
//! docs/adr/0048). Each such take has its own segment id, so its files and upload ids never meet
//! those of another take of the same lease.
//!
//! Two rules shape this module:
//! - capture stops before cleanup touches the device and before the next lease is answered, so a
//!   recording never shows another session (`stop` returns only once the source is gone);
//! - finalising and uploading happen afterwards on their own task, so a slow upload never holds
//!   up a device.

use crate::artifacts::{UploadError, UploadSpec, Uploads};
use crate::capabilities::{self, Features};
use crate::config::Config;
use crate::ios;
use crate::ios_usb::{self, UsbProbe};
use crate::mp4::{sps_dimensions, Mp4Writer, ParameterSets};
use crate::scrcpy;
use anyhow::{anyhow, bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::io::AsyncRead;
use tokio::sync::{oneshot, watch, RwLock};
use tokio::time::{sleep, timeout};
use tracing::{info, warn};
use xenon_proto::{ArtifactKind, Command, Platform, ReportedDevice};

/// Listed in `node.hello` `supported_commands`: this Node records a lease when asked.
pub const CAPABILITY: &str = "session.recording";

/// How long `stop` waits for the capture source to go away before killing the task.
const STOP_TIMEOUT: Duration = Duration::from_secs(10);
/// How long a mid-lease `recording.start` waits for its capture to run: an iPhone's took 3.6 to
/// 5.3 s on a real device (2026-12-01). Under the Hub's 30 s wait for the answer, with room for
/// the refusal to reach it: a capture still not up by then is dropped at once, not stopped.
const START_TIMEOUT: Duration = Duration::from_secs(25);
/// A finished file nobody could upload is dropped after this long.
const SPOOL_MAX_AGE: Duration = Duration::from_secs(24 * 3600);
/// Refusals that will not change by trying again.
/// `unknown_device` is not one: the device may only be away for now.
const PERMANENT_REFUSALS: &[&str] = &["unknown_session", "too_large", "invalid_request"];

/// The encoder bit rate of an Android recording when the Hub names none (an older Hub). scrcpy's
/// own 8 Mbps filled the default 1 GiB in under 15 minutes of a busy screen (ADR-0018); at 2 Mbps
/// an hour, the default `max_seconds`, fits.
pub const DEFAULT_BIT_RATE: u32 = 2_000_000;
pub const MIN_BIT_RATE: u32 = 250_000;
pub const MAX_BIT_RATE: u32 = 20_000_000;

/// The Hub's limits for one recording, from `lease.grant` `recording`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    /// Longer side of the picture, in pixels.
    pub max_size: u32,
    pub max_bytes: u64,
    pub max_seconds: u64,
    /// Bits per second for an Android recording's own encoder. An iPhone's recording joins the
    /// lease's held capture, whose encoder it does not set.
    pub bit_rate: u32,
}

impl Limits {
    /// `None` when the grant does not ask for a recording.
    pub fn from_params(params: &Map<String, Value>) -> Option<Limits> {
        let recording = params.get("recording")?.as_object()?;
        let number = |key: &str| recording.get(key).and_then(Value::as_u64);
        Some(Limits {
            max_size: number("max_size").unwrap_or(1280).clamp(320, 4096) as u32,
            // 32-bit MP4 offsets; the Hub never asks for more.
            max_bytes: number("max_bytes")
                .unwrap_or(1 << 30)
                .clamp(1 << 20, 3_500 << 20),
            max_seconds: number("max_seconds").unwrap_or(3600).clamp(1, 24 * 3600),
            bit_rate: number("bit_rate")
                .unwrap_or(DEFAULT_BIT_RATE as u64)
                .clamp(MIN_BIT_RATE as u64, MAX_BIT_RATE as u64) as u32,
        })
    }
}

/// A finished file waiting in the spool, described beside it as `<file>.json`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
struct Pending {
    request_id: String,
    device_udid: String,
    session_id: String,
    name: String,
    file: String,
    created_at_ms: u64,
    /// This Node's clock when the part's first frame was captured (docs/adr/0037); absent in a
    /// description an older Node left in the spool.
    #[serde(default)]
    media_started_at_ms: Option<u64>,
}

/// A finished part: its writer, how long its last frame lasts, and when its first frame came.
type Part = (Mp4Writer, u64, Option<u64>);

struct Active {
    id: u64,
    lease_id: String,
    stop: watch::Sender<bool>,
    /// Resolves when the capture source has been dropped.
    stopped: oneshot::Receiver<()>,
    task: tokio::task::AbortHandle,
}

/// Keeps a capture source alive; dropping it stops capture.
#[allow(dead_code)]
enum Source {
    Android(scrcpy::Session),
    Ios(ios::Capture),
    #[cfg(test)]
    Fake,
}

/// What a mid-lease `recording.start` did (docs/adr/0048).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Started {
    Started,
    /// A recording of the same lease already runs; nothing changed.
    AlreadyRecording,
}

/// Why a mid-lease `recording.start` was refused: a protocol error code and a message.
pub type Refusal = (&'static str, String);

/// Where one recording's files go and what they are called. A recording started at the grant has
/// no segment (the names older Nodes used); one started mid-lease is named after its command.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Take {
    session_id: String,
    lease_id: String,
    segment: Option<String>,
}

impl Take {
    /// File name stem in the spool, without the part.
    fn base(&self) -> String {
        match &self.segment {
            None => format!("{}-{}", safe(&self.session_id), safe(&self.lease_id)),
            Some(seg) => format!(
                "{}-{}-{}",
                safe(&self.session_id),
                safe(&self.lease_id),
                safe(seg)
            ),
        }
    }

    /// Stable across retries and Node restarts, distinct per lease, take and part.
    fn request_id(&self, part: usize) -> String {
        match &self.segment {
            None => format!("recording:{}:{part}", self.lease_id),
            Some(seg) => format!("recording:{}:{}:{part}", self.lease_id, safe(seg)),
        }
    }

    /// The artifact's name, as people see it.
    fn name(&self, part: usize) -> String {
        let take = self
            .segment
            .as_deref()
            .map(|s| format!("-{}", safe(s).chars().take(8).collect::<String>()))
            .unwrap_or_default();
        if part == 1 {
            format!("session-{}{take}.mp4", safe(&self.session_id))
        } else {
            format!("session-{}{take}-part{part}.mp4", safe(&self.session_id))
        }
    }
}

pub struct Recorder {
    adb: String,
    ios_capture_app: Option<PathBuf>,
    spool: PathBuf,
    uploads: Arc<Uploads>,
    inventory: watch::Receiver<Vec<ReportedDevice>>,
    features: Features,
    active: Mutex<HashMap<String, Active>>,
    /// Held (shared) by a recording until its files are finished; `shutdown` waits for it.
    finishing: Arc<RwLock<()>>,
    /// One pass over the spool at a time.
    uploading: tokio::sync::Mutex<()>,
    /// Starts and stops one at a time per device, so a check of the lease and the start it allows
    /// cannot be split by a stop (docs/adr/0048), while a slow stop holds up no other device.
    starting: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    takes: std::sync::atomic::AtomicU64,
    /// Streams `source` hands out instead of a device's, for tests.
    #[cfg(test)]
    fake_sources: Mutex<std::collections::VecDeque<tokio::io::DuplexStream>>,
    /// How long a fake source takes to open, as an iPhone's capture does, for tests.
    #[cfg(test)]
    fake_source_delay: Mutex<Option<Duration>>,
    /// `START_TIMEOUT`, shorter in tests.
    start_timeout: Duration,
    /// usbmuxd, to wait out a real iPhone's re-enumeration around its capture (`ios_usb.rs`);
    /// `None` in tests that do not exercise it.
    usb: Option<Arc<dyn UsbProbe>>,
}

/// Where a Node with this state file keeps recordings until they are uploaded. Named after the
/// state file, so two Nodes on one host never touch each other's files.
pub fn spool_dir(state_path: &Path) -> PathBuf {
    state_path.with_extension("recordings")
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// File-system safe form of an id the Hub chose.
fn safe(id: &str) -> String {
    id.chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
        .take(64)
        .collect()
}

impl Recorder {
    pub fn new(
        config: &Config,
        uploads: Arc<Uploads>,
        inventory: watch::Receiver<Vec<ReportedDevice>>,
    ) -> Self {
        let spool = spool_dir(&config.state_path);
        // Half-written files of a process that died: nothing can finish them.
        if let Ok(entries) = std::fs::read_dir(&spool) {
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().into_owned();
                if name.ends_with(".spool") || name.ends_with(".tmp") {
                    let _ = std::fs::remove_file(entry.path());
                }
            }
        }
        Recorder {
            adb: config.adb.clone(),
            ios_capture_app: config.ios_capture_app.clone(),
            spool,
            uploads,
            inventory,
            features: Features::from_config(config),
            active: Mutex::new(HashMap::new()),
            finishing: Arc::default(),
            uploading: tokio::sync::Mutex::new(()),
            starting: Mutex::default(),
            takes: Default::default(),
            #[cfg(test)]
            fake_sources: Mutex::default(),
            #[cfg(test)]
            fake_source_delay: Mutex::default(),
            start_timeout: START_TIMEOUT,
            usb: Some(Arc::new(ios_usb::Usbmuxd)),
        }
    }

    /// A recorder with its spool in `spool`, recording from streams the test hands it.
    #[cfg(test)]
    fn for_test(
        spool: PathBuf,
        inventory: watch::Receiver<Vec<ReportedDevice>>,
        features: Features,
    ) -> Self {
        Recorder {
            adb: "adb".into(),
            ios_capture_app: None,
            spool,
            uploads: Arc::new(Uploads::new().unwrap()),
            inventory,
            features,
            active: Mutex::new(HashMap::new()),
            finishing: Arc::default(),
            uploading: tokio::sync::Mutex::new(()),
            starting: Mutex::default(),
            takes: Default::default(),
            fake_sources: Mutex::default(),
            #[cfg(test)]
            fake_source_delay: Mutex::default(),
            start_timeout: START_TIMEOUT,
            usb: None,
        }
    }

    /// Held while a recording of the device is started or stopped.
    async fn starting_lock(&self, udid: &str) -> tokio::sync::OwnedMutexGuard<()> {
        let lock = self
            .starting
            .lock()
            .unwrap()
            .entry(udid.to_string())
            .or_default()
            .clone();
        lock.lock_owned().await
    }

    /// Whether a recording of this lease runs on the device now.
    pub fn records(&self, udid: &str, lease_id: &str) -> bool {
        self.active
            .lock()
            .unwrap()
            .get(udid)
            .is_some_and(|a| a.lease_id == lease_id)
    }

    fn device(&self, udid: &str) -> Option<ReportedDevice> {
        self.inventory
            .borrow()
            .iter()
            .find(|d| d.udid == udid)
            .cloned()
    }

    fn can_record(&self, device: &ReportedDevice) -> bool {
        capabilities::supports_on(
            device.platform,
            &device.udid,
            self.features,
            capabilities::RECORDING,
        )
    }

    /// Start recording the lease a granted `lease.grant` describes, if it asks for one. Returns at
    /// once; a recording that cannot start is logged and the session goes on without it.
    pub async fn start(self: &Arc<Self>, command: &Command) {
        let Some(limits) = Limits::from_params(&command.params) else {
            return;
        };
        let text = |key: &str| {
            command
                .params
                .get(key)
                .and_then(Value::as_str)
                .map(String::from)
        };
        let (Some(lease_id), Some(session_id)) = (text("lease_id"), text("owner_id")) else {
            warn!(
                device = command.device_udid,
                "recording asked for a lease without ids; not recording"
            );
            return;
        };
        let udid = command.device_udid.clone();
        let Some(device) = self.device(&udid) else {
            return;
        };
        let _one = self.starting_lock(&udid).await;
        // A recording still running for this device belongs to a lease that is over.
        self.stop_inner(&udid, None, "a newer lease").await;
        if !self.can_record(&device) {
            // The Hub does not ask for one when the inventory says so; an older Hub might.
            warn!(
                device = udid,
                "recording asked for a device this Node cannot record"
            );
            return;
        }
        let take = Take {
            session_id,
            lease_id,
            segment: None,
        };
        // A grant is not held up by its recording: one that cannot start is logged.
        drop(self.begin(device, take, limits).await);
    }

    /// `recording.start` (docs/adr/0048): record the lease the command names from now, unless a
    /// recording of it already runs. `current` says whether the lease still holds the device; it
    /// is asked once nothing else can start or stop a recording, so a lease that ends meanwhile
    /// is never recorded into its cleanup.
    pub async fn start_on_demand(
        self: &Arc<Self>,
        command: &Command,
        current: impl Fn() -> bool,
    ) -> Result<Started, Refusal> {
        let Some(limits) = Limits::from_params(&command.params) else {
            return Err((
                "invalid_params",
                "recording {max_size, max_bytes, max_seconds} is required".into(),
            ));
        };
        let text = |key: &str| {
            command
                .params
                .get(key)
                .and_then(Value::as_str)
                .filter(|v| !v.is_empty())
                .map(String::from)
        };
        let (Some(lease_id), Some(session_id)) = (text("lease_id"), text("owner_id")) else {
            return Err((
                "invalid_params",
                "lease_id and owner_id are required".into(),
            ));
        };
        let udid = command.device_udid.clone();
        let Some(device) = self.device(&udid) else {
            return Err((
                "unknown_device",
                "the device is not attached to this Node".into(),
            ));
        };
        if !self.can_record(&device) {
            return Err(("unsupported", "this Node cannot record this device".into()));
        }
        let _one = self.starting_lock(&udid).await;
        if !current() {
            return Err(("lease_not_current", "the lease has ended".into()));
        }
        if self.records(&udid, &lease_id) {
            return Ok(Started::AlreadyRecording);
        }
        // One of another lease cannot be running: its end stopped it. Never into this one.
        self.stop_inner(&udid, None, "a newer lease").await;
        let take = Take {
            session_id,
            lease_id,
            segment: Some(command.command_id.clone()),
        };
        // Answered once the capture runs, still holding `starting`: an iPhone's takes seconds to
        // come up, and a stop that landed meanwhile used to end a take with nothing in it while
        // every answer said it was recording. A stop now waits here and finds the capture running.
        let up = self.begin(device, take, limits).await;
        match timeout(self.start_timeout, up).await {
            Ok(Ok(Ok(()))) => Ok(Started::Started),
            Ok(Ok(Err(e))) => Err(("capture_failed", e)),
            Ok(Err(_)) => Err(("capture_failed", "the capture ended as it started".into())),
            Err(_) => {
                // Still opening its source, the capture would not see a stop for STOP_TIMEOUT
                // more: drop it now, so the refusal reaches the Hub before it gives up.
                let stuck = self.active.lock().unwrap().remove(&udid);
                if let Some(stuck) = stuck {
                    warn!(
                        device = udid,
                        "the capture did not start in time; abandoning it"
                    );
                    stuck.task.abort();
                    self.guard_after_abort(&udid);
                }
                Err((
                    "capture_failed",
                    format!(
                        "the capture did not start within {} s",
                        self.start_timeout.as_secs()
                    ),
                ))
            }
        }
    }

    /// Start capturing `take` on the device; the caller holds `starting`. The receiver answers
    /// once the capture runs, or why it could not start.
    async fn begin(
        self: &Arc<Self>,
        device: ReportedDevice,
        take: Take,
        limits: Limits,
    ) -> oneshot::Receiver<Result<(), String>> {
        let (up_tx, up_rx) = oneshot::channel();
        let udid = device.udid.clone();
        // Taken before this returns, so a session start the Hub sends once the grant is answered
        // already finds it and waits for the capture to come up and the phone to settle.
        // A viewer's capture already running means the phone is in its capture configuration
        // and ours changes nothing on usbmuxd. (One still opening is not counted yet.) Nor does
        // it beside the lease's held capture (`ios_hold.rs`), which the take waits for instead.
        // Beside it the hold only keeps the session start waiting until this take runs, so a
        // recording at the grant still begins before the session.
        let joining = self.usb_of(&device).is_some() && crate::ios_hold::present(&udid);
        let hold = self
            .usb_of(&device)
            .filter(|_| joining || ios::captures_open(&udid) == 0)
            .map(|_| ios_usb::GATE.hold(&udid));
        let lease_id = take.lease_id.clone();
        let (stop_tx, stop_rx) = watch::channel(false);
        let (stopped_tx, stopped_rx) = oneshot::channel();
        let this = self.clone();
        // Which take this is: an earlier take of the same lease, finishing late, must not remove
        // this one's entry.
        let id = self
            .takes
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let guard = self.finishing.clone().read_owned().await;
        // The task waits until it is registered below, so it can never finish first and leave a
        // stale entry behind.
        let (registered_tx, registered_rx) = oneshot::channel::<()>();
        let task = tokio::spawn(async move {
            let _ = registered_rx.await;
            let finished = if crate::simulator::is_simulator(&device.udid) {
                // simctl writes a finished movie itself (docs/adr/0039).
                this.record_simulator(&device.udid, &take, limits, stop_rx, stopped_tx, up_tx)
                    .await
            } else {
                let files = this
                    .capture(
                        &device, &take, limits, stop_rx, stopped_tx, up_tx, hold, joining,
                    )
                    .await;
                this.finish(&device.udid, &take, files).await
            };
            {
                let mut active = this.active.lock().unwrap();
                if active.get(&device.udid).is_some_and(|a| a.id == id) {
                    active.remove(&device.udid);
                }
            }
            drop(guard);
            if finished > 0 {
                this.upload_pending().await;
            }
        });
        self.active.lock().unwrap().insert(
            udid,
            Active {
                id,
                lease_id,
                stop: stop_tx,
                stopped: stopped_rx,
                task: task.abort_handle(),
            },
        );
        let _ = registered_tx.send(());
        up_rx
    }

    /// Stop the device's recording and return once its capture source is gone. With `lease_id`,
    /// only a recording of that lease is stopped. Finalising and uploading continue afterwards.
    /// True when a recording was stopped.
    pub async fn stop(&self, udid: &str, lease_id: Option<&str>, reason: &str) -> bool {
        let _one = self.starting_lock(udid).await;
        self.stop_inner(udid, lease_id, reason).await
    }

    async fn stop_inner(&self, udid: &str, lease_id: Option<&str>, reason: &str) -> bool {
        let active = {
            let mut all = self.active.lock().unwrap();
            match all.get(udid) {
                Some(a) if lease_id.is_none_or(|id| id == a.lease_id) => all.remove(udid),
                _ => None,
            }
        };
        let Some(active) = active else { return false };
        info!(
            device = udid,
            lease = active.lease_id,
            reason,
            "stopping the recording"
        );
        let _ = active.stop.send(true);
        if timeout(STOP_TIMEOUT, active.stopped).await.is_err() {
            // Aborting drops the source with the task; what was recorded so far is lost.
            warn!(
                device = udid,
                "recording did not stop in time; abandoning it"
            );
            active.task.abort();
            self.guard_after_abort(udid);
        }
        true
    }

    /// An aborted take drops its hold with its task while the helper may still be opening or
    /// exiting, and either re-enumerates the phone: guard what follows as after a stop.
    fn guard_after_abort(&self, udid: &str) {
        let Some(device) = self.device(udid) else {
            return;
        };
        let Some(probe) = self.usb_of(&device) else {
            return;
        };
        let hold = ios_usb::GATE.hold(udid);
        let udid = udid.to_string();
        tokio::spawn(async move {
            let before = probe.device_id(&udid).await;
            if let ios_usb::Settled::TimedOut { changes } =
                ios_usb::settle(&*probe, &udid, before, ios_usb::AFTER_STOP).await
            {
                warn!(
                    device = udid,
                    changes, "iPhone did not settle after an abandoned capture; going ahead"
                );
            }
            drop(hold);
        });
    }

    /// Stop every recording and wait, within reason, for the files to be finished, so they are in
    /// the spool for the next start.
    pub async fn shutdown(&self) {
        let devices: Vec<String> = self.active.lock().unwrap().keys().cloned().collect();
        for udid in devices {
            self.stop(&udid, None, "the Node is stopping").await;
        }
        let _ = timeout(Duration::from_secs(20), self.finishing.write()).await;
    }

    /// The usbmuxd probe when this device is a real iPhone, whose capture re-enumerates it.
    fn usb_of(&self, device: &ReportedDevice) -> Option<Arc<dyn UsbProbe>> {
        (device.platform == Platform::Ios && !crate::simulator::is_simulator(&device.udid))
            .then(|| self.usb.clone())
            .flatten()
    }

    /// Keep `hold` until the phone has come back from the re-enumeration `expect` describes, on a
    /// task of its own: the capture goes on, or the stop returns, meanwhile.
    fn settle_then_release(
        &self,
        udid: &str,
        before: Option<u32>,
        expect: ios_usb::Expect,
        hold: Option<ios_usb::Hold>,
    ) {
        let (Some(hold), Some(probe)) = (hold, self.usb.clone()) else {
            return;
        };
        ios_usb::settle_then_release(probe, udid, before, expect, hold);
    }

    /// Capture until told to stop, a limit is reached or the source ends. Returns the writers of
    /// each part with how long its last frame stayed on screen. `hold` is the iPhone's
    /// re-enumeration gate, taken when the take began.
    #[allow(clippy::too_many_arguments)]
    async fn capture(
        &self,
        device: &ReportedDevice,
        take: &Take,
        limits: Limits,
        mut stop: watch::Receiver<bool>,
        stopped: oneshot::Sender<()>,
        up: oneshot::Sender<Result<(), String>>,
        hold: Option<ios_usb::Hold>,
        joining: bool,
    ) -> Vec<Part> {
        let usb = self.usb_of(device);
        // Beside the lease's held capture (`ios_hold.rs`): opening while it is itself still
        // opening could meet the phone mid-switch, so wait for it. If it never came up (it could
        // not open), this take is the phone's first capture after all and settles as one.
        let joining = joining
            && (crate::ios_hold::wait_up(&device.udid, crate::ios_hold::UP_WAIT).await
                || ios::captures_open(&device.udid) > 0);
        // Read before the helper opens the capture device, which changes it.
        let before = match (&usb, &hold) {
            (Some(usb), Some(_)) if !joining => usb.device_id(&device.udid).await,
            _ => None,
        };
        let started = match self.source(device, limits).await {
            Ok(started) => started,
            Err(e) => {
                warn!(device = device.udid, error = %format!("{e:#}"), "recording could not start");
                if joining {
                    drop(hold);
                } else {
                    self.settle_then_release(
                        &device.udid,
                        before,
                        ios_usb::AFTER_FAILED_START,
                        hold,
                    );
                }
                let _ = up.send(Err(format!("{e:#}")));
                let _ = stopped.send(());
                return Vec::new();
            }
        };
        // The answer to an on-demand start does not wait for this: the gate holds up what would
        // touch the phone instead. Beside the held capture nothing changed on usbmuxd: the hold
        // only kept the session start waiting until now.
        if joining {
            drop(hold);
        } else {
            self.settle_then_release(&device.udid, before, ios_usb::AFTER_START, hold);
        }
        let _ = up.send(Ok(()));
        let (source, mut video, size) = started;
        info!(
            device = device.udid,
            session = take.session_id,
            width = size.0,
            height = size.1,
            "recording started"
        );
        let base = self.spool.join(take.base());
        let layout = match device.platform {
            Platform::Android => Layout::Scrcpy5,
            Platform::Ios => Layout::CaptureHelper,
        };
        let (parts, reason) =
            record_stream(&mut video, layout, size, &base, limits, &mut stop).await;
        // Held from before the source goes, and before `stop` returns, so the cleanup or the next
        // lease that follows waits out the two re-enumerations the end of the capture causes. Here
        // and not in `stop`: a capture that ends at a limit or on its own causes them too.
        // Only the last capture of the phone to close re-enumerates it; ours is still counted.
        let usb = usb.filter(|_| ios::captures_open(&device.udid) <= 1);
        let hold = usb.as_ref().map(|_| ios_usb::GATE.hold(&device.udid));
        let before = match &usb {
            Some(usb) => usb.device_id(&device.udid).await,
            None => None,
        };
        // The source goes first: from here on the device is not being captured.
        drop(video);
        drop(source);
        self.settle_then_release(&device.udid, before, ios_usb::AFTER_STOP, hold);
        let _ = stopped.send(());
        info!(
            device = device.udid,
            session = take.session_id,
            reason,
            parts = parts.len(),
            "recording stopped"
        );
        parts
    }

    async fn source(
        &self,
        device: &ReportedDevice,
        limits: Limits,
    ) -> Result<(Source, Box<dyn AsyncRead + Unpin + Send>, (u32, u32))> {
        let max_size = limits.max_size;
        // The directory is made here, on first use, so a Node that never records leaves none.
        tokio::fs::create_dir_all(&self.spool)
            .await
            .with_context(|| format!("creating {}", self.spool.display()))?;
        #[cfg(test)]
        {
            let delay = *self.fake_source_delay.lock().unwrap();
            if let Some(delay) = delay {
                tokio::time::sleep(delay).await;
            }
        }
        #[cfg(test)]
        if let Some(video) = self.fake_sources.lock().unwrap().pop_front() {
            return Ok((Source::Fake, Box::new(video), (576, 1280)));
        }
        match device.platform {
            Platform::Android => {
                let mut session =
                    scrcpy::start(&self.adb, &device.udid, max_size, Some(limits.bit_rate)).await?;
                let video = session
                    .video
                    .take()
                    .ok_or_else(|| anyhow!("no video socket"))?;
                let size = (session.width, session.height);
                // The control socket stays open inside the session, unused: recording sends no input.
                Ok((Source::Android(session), Box::new(video), size))
            }
            Platform::Ios => {
                let Some(app) = self.ios_capture_app.as_deref() else {
                    bail!("iOS capture is not configured on this Node (set XENON_IOS_CAPTURE_APP)");
                };
                let mut capture =
                    ios::start_capture(app, &device.udid, device.name.as_deref(), max_size).await?;
                let video = capture
                    .video
                    .take()
                    .ok_or_else(|| anyhow!("no video socket"))?;
                let size = (capture.width, capture.height);
                Ok((Source::Ios(capture), Box::new(video), size))
            }
        }
    }

    /// Turn the parts into MP4 files with their descriptions. Returns how many are ready to upload.
    /// Record a simulator with `simctl io recordVideo` until told to stop or a limit is reached,
    /// then queue the movie as the session's one part. The simulator is booted first: a grant
    /// can come before the session's Appium boots it. Returns how many parts were queued.
    async fn record_simulator(
        &self,
        udid: &str,
        take: &Take,
        limits: Limits,
        mut stop: watch::Receiver<bool>,
        stopped: oneshot::Sender<()>,
        up: oneshot::Sender<Result<(), String>>,
    ) -> usize {
        use tokio::io::AsyncBufReadExt;
        let session_id = take.session_id.as_str();
        let file = format!("{}.p1.mp4", take.base());
        let out = self.spool.join(&file);
        let started = async {
            crate::simulator::boot(udid).await?;
            std::fs::create_dir_all(&self.spool)?;
            let mut child = tokio::process::Command::new("xcrun")
                .args([
                    "simctl",
                    "io",
                    udid,
                    "recordVideo",
                    "--codec=h264",
                    "--force",
                ])
                .arg(&out)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::piped())
                .kill_on_drop(true)
                .spawn()?;
            let stderr = child
                .stderr
                .take()
                .ok_or_else(|| anyhow::anyhow!("no stderr"))?;
            let mut lines = tokio::io::BufReader::new(stderr).lines();
            // simctl says so once the first frame is in: that is the part's start.
            let first = timeout(Duration::from_secs(30), async {
                while let Ok(Some(line)) = lines.next_line().await {
                    if line.contains("Recording started") {
                        return true;
                    }
                }
                false
            })
            .await
            .unwrap_or(false);
            if !first {
                anyhow::bail!("simctl did not start recording");
            }
            Ok::<_, anyhow::Error>((child, now_ms()))
        }
        .await;
        let (mut child, media_started) = match started {
            Ok(started) => started,
            Err(e) => {
                warn!(device = udid, error = %format!("{e:#}"), "recording could not start");
                let _ = up.send(Err(format!("{e:#}")));
                let _ = stopped.send(());
                return 0;
            }
        };
        let _ = up.send(Ok(()));
        info!(device = udid, session = session_id, "recording started");
        let began = std::time::Instant::now();
        let reason = loop {
            tokio::select! {
                changed = stop.changed() => {
                    if changed.is_err() || *stop.borrow() { break "stopped"; }
                }
                _ = tokio::time::sleep(Duration::from_secs(1)) => {
                    if began.elapsed().as_secs() >= limits.max_seconds { break "the time limit"; }
                    let size = std::fs::metadata(&out).map(|m| m.len()).unwrap_or(0);
                    if size >= limits.max_bytes { break "the size limit"; }
                }
                status = child.wait() => {
                    let _ = status;
                    break "simctl ended";
                }
            }
        };
        // SIGINT makes simctl write the movie's index; killing it would leave an unplayable file.
        if let Some(pid) = child.id() {
            #[cfg(unix)]
            unsafe {
                libc::kill(pid as i32, libc::SIGINT);
            }
        }
        let _ = timeout(Duration::from_secs(30), child.wait()).await;
        let _ = stopped.send(());
        let bytes = std::fs::metadata(&out).map(|m| m.len()).unwrap_or(0);
        info!(
            device = udid,
            session = session_id,
            reason,
            bytes,
            "recording stopped"
        );
        if bytes == 0 {
            let _ = std::fs::remove_file(&out);
            return 0;
        }
        let pending = Pending {
            request_id: take.request_id(1),
            device_udid: udid.to_string(),
            session_id: session_id.to_string(),
            name: take.name(1),
            file,
            created_at_ms: now_ms(),
            media_started_at_ms: Some(media_started),
        };
        let described = serde_json::to_vec_pretty(&pending)
            .map_err(anyhow::Error::from)
            .and_then(|text| {
                std::fs::write(out.with_extension("mp4.json"), text).map_err(Into::into)
            });
        if let Err(e) = described {
            warn!(device = udid, error = %format!("{e:#}"), "recording could not be queued");
            let _ = std::fs::remove_file(&out);
            return 0;
        }
        1
    }

    async fn finish(&self, udid: &str, take: &Take, parts: Vec<Part>) -> usize {
        let session_id = take.session_id.as_str();
        let mut ready = 0;
        for (index, (writer, tail_ms, started)) in parts.into_iter().enumerate() {
            let part = index + 1;
            let file = format!("{}.p{part}.mp4", take.base());
            let out = self.spool.join(&file);
            let target = out.clone();
            let result = tokio::task::spawn_blocking(move || writer.finish(tail_ms, &target)).await;
            let summary = match result {
                Ok(Ok(Some(summary))) => summary,
                Ok(Ok(None)) => continue,
                Ok(Err(e)) => {
                    warn!(device = udid, error = %format!("{e:#}"), "recording could not be finished");
                    continue;
                }
                Err(e) => {
                    warn!(device = udid, error = %e, "recording could not be finished");
                    continue;
                }
            };
            let pending = Pending {
                request_id: take.request_id(part),
                device_udid: udid.to_string(),
                session_id: session_id.to_string(),
                name: take.name(part),
                file,
                created_at_ms: now_ms(),
                media_started_at_ms: started,
            };
            let described = serde_json::to_vec_pretty(&pending)
                .map_err(anyhow::Error::from)
                .and_then(|text| {
                    std::fs::write(out.with_extension("mp4.json"), text).map_err(Into::into)
                });
            if let Err(e) = described {
                warn!(device = udid, error = %format!("{e:#}"), "recording could not be queued");
                let _ = std::fs::remove_file(&out);
                continue;
            }
            info!(
                device = udid,
                session = session_id,
                bytes = summary.bytes,
                seconds = summary.duration_ms / 1000,
                frames = summary.samples,
                "recording finished"
            );
            ready += 1;
        }
        ready
    }

    /// Upload every finished recording in the spool. Called after a recording finishes and at
    /// each Hub connection; a file stays until it is stored, refused for good or too old.
    pub async fn upload_pending(&self) {
        let _one = self.uploading.lock().await;
        let Ok(entries) = std::fs::read_dir(&self.spool) else {
            return;
        };
        let mut described: Vec<PathBuf> = entries
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.to_string_lossy().ends_with(".mp4.json"))
            .collect();
        described.sort();
        for description in described {
            let pending: Option<Pending> = std::fs::read(&description)
                .ok()
                .and_then(|text| serde_json::from_slice(&text).ok());
            let remove = |path: &Path| {
                let _ = std::fs::remove_file(path);
                let _ = std::fs::remove_file(&description);
            };
            let Some(pending) = pending else {
                let _ = std::fs::remove_file(&description);
                continue;
            };
            // Only a bare file name: the description is data on disk, not a path to trust.
            let Some(name) = Path::new(&pending.file).file_name() else {
                let _ = std::fs::remove_file(&description);
                continue;
            };
            let path = self.spool.join(name);
            if !path.exists() {
                let _ = std::fs::remove_file(&description);
                continue;
            }
            if now_ms().saturating_sub(pending.created_at_ms) > SPOOL_MAX_AGE.as_millis() as u64 {
                warn!(
                    session = pending.session_id,
                    "dropping a recording that could not be uploaded for a day"
                );
                remove(&path);
                continue;
            }
            let spec = UploadSpec {
                request_id: pending.request_id.clone(),
                device_udid: pending.device_udid.clone(),
                session_id: Some(pending.session_id.clone()),
                kind: ArtifactKind::Video,
                content_type: "video/mp4".into(),
                name: Some(pending.name.clone()),
                path: path.clone(),
                media_started_at: pending.media_started_at_ms,
            };
            match self.uploads.upload(&spec).await {
                Ok(artifact_id) => {
                    info!(
                        session = pending.session_id,
                        artifact = artifact_id,
                        "recording uploaded"
                    );
                    remove(&path);
                }
                Err(UploadError::Refused { code, message })
                    if PERMANENT_REFUSALS.contains(&code.as_str()) =>
                {
                    warn!(
                        session = pending.session_id,
                        code, message, "the Hub will not take this recording; dropping it"
                    );
                    remove(&path);
                }
                Err(UploadError::Disconnected) => {
                    // Nothing else will get through either; the next connection tries again.
                    return;
                }
                Err(e) => {
                    warn!(session = pending.session_id, error = %e, "recording upload failed; it stays queued")
                }
            }
        }
    }
}

/// How the capture source frames its packets. scrcpy 5.0.1 (Android) and the iOS capture helper
/// put their flags in different bits of the header; reading one as the other loses every
/// parameter-set packet, and with it the whole recording (found in XEN-123: Android recordings
/// had been empty since the server moved to 5.0.1).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Layout {
    /// `scrcpy::read_packet`: session bit 63, config 62, keyframe 61; session packets between.
    Scrcpy5,
    /// `scrcpy::read_frame`: scrcpy 2.x's, config bit 63, keyframe 62.
    CaptureHelper,
}

async fn next_frame<R: AsyncRead + Unpin>(video: &mut R, layout: Layout) -> Result<scrcpy::Frame> {
    match layout {
        Layout::CaptureHelper => scrcpy::read_frame(video).await,
        Layout::Scrcpy5 => loop {
            // A session packet (the size changed) is followed by new parameter sets, which
            // start a new part on their own.
            if let scrcpy::Packet::Frame(frame) = scrcpy::read_packet(video).await? {
                return Ok(frame);
            }
        },
    }
}

/// Write the frames of `video` into MP4 parts named after `base` until told to stop, a limit is
/// reached or the stream ends. Returns each part with how long its last frame stayed on screen,
/// and why recording ended.
async fn record_stream<R: AsyncRead + Unpin>(
    video: &mut R,
    layout: Layout,
    size: (u32, u32),
    base: &Path,
    limits: Limits,
    stop: &mut watch::Receiver<bool>,
) -> (Vec<Part>, &'static str) {
    let mut parts: Vec<Part> = Vec::new();
    // Wall-clock time of the current part's first picture: its time 0.
    let mut started: Option<u64> = None;
    let deadline = sleep(Duration::from_secs(limits.max_seconds));
    tokio::pin!(deadline);
    let mut current: Option<Mp4Writer> = None;
    let mut last_frame = Instant::now();
    let mut done_bytes = 0u64;

    let reason = loop {
        let frame = tokio::select! {
            _ = stop.changed() => break "stopped",
            _ = &mut deadline => break "max_seconds reached",
            frame = next_frame(video, layout) => frame,
        };
        let Ok(frame) = frame else {
            break "the capture ended";
        };
        if frame.config {
            let Some(sets) = ParameterSets::parse(&frame.data) else {
                continue;
            };
            if current
                .as_ref()
                .is_some_and(|w| w.parameter_sets() == &sets)
            {
                continue;
            }
            // New parameter sets (the device rotated): one file cannot hold both.
            if let Some(writer) = current.take() {
                done_bytes += writer.projected_bytes();
                parts.push((
                    writer,
                    last_frame.elapsed().as_millis() as u64,
                    started.take(),
                ));
            }
            let (width, height) = sps_dimensions(&sets.sps).unwrap_or(size);
            let spool = PathBuf::from(format!("{}.p{}.spool", base.display(), parts.len() + 1));
            match Mp4Writer::create(&spool, width, height, sets) {
                Ok(writer) => current = Some(writer),
                Err(e) => {
                    warn!(error = %format!("{e:#}"), "recording cannot write");
                    break "the spool cannot be written";
                }
            }
            continue;
        }
        let Some(writer) = current.as_mut() else {
            continue;
        };
        if done_bytes + writer.projected_bytes() + frame.data.len() as u64 > limits.max_bytes {
            break "max_bytes reached";
        }
        if let Err(e) = writer.write(&frame.data, frame.keyframe, frame.pts_us) {
            warn!(error = %format!("{e:#}"), "recording cannot write");
            break "the spool cannot be written";
        }
        if started.is_none() {
            started = Some(now_ms());
        }
        last_frame = Instant::now();
    };
    if let Some(writer) = current.take() {
        parts.push((
            writer,
            last_frame.elapsed().as_millis() as u64,
            started.take(),
        ));
    }
    (parts, reason)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn params(value: Value) -> Map<String, Value> {
        value.as_object().unwrap().clone()
    }

    #[test]
    fn a_grant_without_recording_is_not_recorded() {
        assert_eq!(
            Limits::from_params(&params(json!({ "lease_id": "l" }))),
            None
        );
        assert_eq!(
            Limits::from_params(&params(json!({ "recording": true }))),
            None
        );
    }

    #[test]
    fn limits_come_from_the_grant_and_are_kept_sane() {
        assert_eq!(
            Limits::from_params(&params(json!({ "recording": {} }))),
            Some(Limits {
                max_size: 1280,
                max_bytes: 1 << 30,
                max_seconds: 3600,
                // An older Hub names no bit rate; scrcpy's own 8 Mbps would fill 1 GiB too soon.
                bit_rate: 2_000_000,
            })
        );
        assert_eq!(
            Limits::from_params(&params(json!({
                "recording": { "max_size": 99999, "max_bytes": 1, "max_seconds": 0, "bit_rate": 1 }
            }))),
            Some(Limits {
                max_size: 4096,
                max_bytes: 1 << 20,
                max_seconds: 1,
                bit_rate: MIN_BIT_RATE,
            })
        );
        let fast = Limits::from_params(&params(json!({ "recording": { "bit_rate": u64::MAX } })));
        assert_eq!(fast.unwrap().bit_rate, MAX_BIT_RATE);
        let named = Limits::from_params(&params(json!({ "recording": { "bit_rate": 4_000_000 } })));
        assert_eq!(named.unwrap().bit_rate, 4_000_000);
        // Never more than a 32-bit MP4 can address.
        let huge = Limits::from_params(&params(json!({ "recording": { "max_bytes": u64::MAX } })));
        assert_eq!(huge.unwrap().max_bytes, 3_500 << 20);
    }

    #[test]
    fn a_take_started_mid_lease_never_shares_names_with_another() {
        let grant = Take {
            session_id: "s1".into(),
            lease_id: "l1".into(),
            segment: None,
        };
        // A recording asked for at the grant keeps the names older Nodes used.
        assert_eq!(grant.base(), "s1-l1");
        assert_eq!(grant.request_id(2), "recording:l1:2");
        assert_eq!(grant.name(1), "session-s1.mp4");
        let take = Take {
            segment: Some("cmd-9f86d081/..".into()),
            ..grant.clone()
        };
        assert_eq!(take.base(), "s1-l1-cmd-9f86d081");
        assert_eq!(take.request_id(1), "recording:l1:cmd-9f86d081:1");
        assert_eq!(take.name(1), "session-s1-cmd-9f86.mp4");
        assert_eq!(take.name(2), "session-s1-cmd-9f86-part2.mp4");
        assert_ne!(take.request_id(1), grant.request_id(1));
    }

    const UDID: &str = "00008110-ON-DEMAND";
    const LEASE: &str = "lease-1";

    fn on_demand_recorder(dir: &Path) -> Arc<Recorder> {
        let device = ReportedDevice {
            udid: UDID.into(),
            platform: Platform::Ios,
            os_version: "18.0".into(),
            model: None,
            manufacturer: None,
            name: None,
            device_type: None,
            ready: true,
            not_ready_reason: None,
            audio: None,
            capabilities: None,
        };
        let (_tx, inventory) = watch::channel(vec![device]);
        let features = Features {
            ios_capture: true,
            ..Features::default()
        };
        Arc::new(Recorder::for_test(dir.join("spool"), inventory, features))
    }

    /// A device stream the recorder will capture from next; the returned end writes into it.
    fn give_source(recorder: &Recorder) -> tokio::io::DuplexStream {
        let (theirs, ours) = tokio::io::duplex(64);
        recorder.fake_sources.lock().unwrap().push_back(theirs);
        ours
    }

    fn start_command(id: &str, recording: Value) -> Command {
        Command {
            command_id: id.into(),
            command_type: xenon_proto::CommandType::RecordingStart,
            device_udid: UDID.into(),
            fencing_token: "7".into(),
            deadline: "2099-01-01T00:00:00Z".into(),
            params: params(json!({
                "lease_id": LEASE,
                "owner_id": "session-1",
                "recording": recording,
            })),
        }
    }

    async fn send_frames(device: &mut tokio::io::DuplexStream) {
        use tokio::io::AsyncWriteExt;
        let frames = [
            packet(true, false, 0, &[SPS_A, PPS]),
            packet(false, true, 0, &[&[0x65, 1]]),
            packet(false, false, 100_000, &[&[0x41, 2]]),
            // Padding: with a 64-byte pipe, the write below returns only once the capture has
            // read every frame before it, so a stop that follows never races them.
            packet(false, false, 200_000, &[&[0x41; 512]]),
        ]
        .concat();
        device.write_all(&frames).await.unwrap();
        device.flush().await.unwrap();
    }

    /// The descriptions of the parts queued for upload in the spool, waiting up to 5 s for `n`.
    async fn queued(spool: &Path, n: usize) -> Vec<Pending> {
        let until = Instant::now() + Duration::from_secs(5);
        loop {
            let found: Vec<Pending> = std::fs::read_dir(spool)
                .map(|entries| {
                    entries
                        .flatten()
                        .filter(|e| e.file_name().to_string_lossy().ends_with(".mp4.json"))
                        .filter_map(|e| serde_json::from_slice(&std::fs::read(e.path()).ok()?).ok())
                        .collect()
                })
                .unwrap_or_default();
            if found.len() >= n || Instant::now() > until {
                return found;
            }
            sleep(Duration::from_millis(50)).await;
        }
    }

    #[tokio::test]
    async fn a_recording_starts_mid_lease_and_its_stop_queues_the_part() {
        let dir = tempfile::tempdir().unwrap();
        let recorder = on_demand_recorder(dir.path());
        let mut device = give_source(&recorder);
        let started = recorder
            .start_on_demand(&start_command("cmd-a", json!({})), || true)
            .await;
        assert_eq!(started, Ok(Started::Started));
        assert!(recorder.records(UDID, LEASE));
        send_frames(&mut device).await;

        assert!(recorder.stop(UDID, Some(LEASE), "stopped on request").await);
        assert!(!recorder.records(UDID, LEASE));
        let parts = queued(&dir.path().join("spool"), 1).await;
        assert_eq!(parts.len(), 1, "the stop leaves the part queued for upload");
        assert_eq!(parts[0].request_id, "recording:lease-1:cmd-a:1");
        assert_eq!(parts[0].session_id, "session-1");
        assert!(parts[0].media_started_at_ms.is_some());
        assert!(dir.path().join("spool").join(&parts[0].file).exists());
        // Nothing runs any more: a second stop is answered, changing nothing.
        assert!(!recorder.stop(UDID, Some(LEASE), "stopped on request").await);
    }

    #[tokio::test]
    async fn starting_while_recording_changes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let recorder = on_demand_recorder(dir.path());
        let _device = give_source(&recorder);
        let spare = give_source(&recorder);
        let first = recorder
            .start_on_demand(&start_command("cmd-a", json!({})), || true)
            .await;
        let again = recorder
            .start_on_demand(&start_command("cmd-b", json!({})), || true)
            .await;
        assert_eq!(first, Ok(Started::Started));
        assert_eq!(again, Ok(Started::AlreadyRecording));
        // The first opens its source on its own task; the second never opens one.
        let until = Instant::now() + Duration::from_secs(5);
        while recorder.fake_sources.lock().unwrap().len() > 1 && Instant::now() < until {
            sleep(Duration::from_millis(20)).await;
        }
        sleep(Duration::from_millis(50)).await;
        assert_eq!(recorder.fake_sources.lock().unwrap().len(), 1);
        drop(spare);
        recorder.stop(UDID, None, "test over").await;
    }

    #[tokio::test]
    async fn the_end_of_the_lease_still_stops_a_recording_started_mid_lease() {
        let dir = tempfile::tempdir().unwrap();
        let recorder = on_demand_recorder(dir.path());
        let mut device = give_source(&recorder);
        recorder
            .start_on_demand(&start_command("cmd-a", json!({})), || true)
            .await
            .unwrap();
        send_frames(&mut device).await;
        // Another lease's end leaves it alone; its own lease's end (hub.rs) stops it.
        assert!(
            !recorder
                .stop(UDID, Some("lease-2"), "the lease ended")
                .await
        );
        assert!(recorder.records(UDID, LEASE));
        assert!(recorder.stop(UDID, Some(LEASE), "the lease ended").await);
        assert!(!recorder.records(UDID, LEASE));
        assert_eq!(queued(&dir.path().join("spool"), 1).await.len(), 1);
    }

    #[tokio::test]
    async fn a_second_take_of_a_lease_gets_its_own_files() {
        let dir = tempfile::tempdir().unwrap();
        let recorder = on_demand_recorder(dir.path());
        for take in ["cmd-a", "cmd-b"] {
            let mut device = give_source(&recorder);
            let started = recorder
                .start_on_demand(&start_command(take, json!({})), || true)
                .await;
            assert_eq!(started, Ok(Started::Started));
            send_frames(&mut device).await;
            assert!(recorder.stop(UDID, Some(LEASE), "stopped on request").await);
        }
        let mut ids: Vec<String> = queued(&dir.path().join("spool"), 2)
            .await
            .into_iter()
            .map(|p| p.request_id)
            .collect();
        ids.sort();
        assert_eq!(
            ids,
            vec!["recording:lease-1:cmd-a:1", "recording:lease-1:cmd-b:1"]
        );
    }

    #[tokio::test]
    async fn a_start_is_refused_once_the_lease_has_ended_or_without_limits() {
        let dir = tempfile::tempdir().unwrap();
        let recorder = on_demand_recorder(dir.path());
        let _device = give_source(&recorder);
        let ended = recorder
            .start_on_demand(&start_command("cmd-a", json!({})), || false)
            .await;
        assert_eq!(ended.unwrap_err().0, "lease_not_current");
        let mut bare = start_command("cmd-b", json!({}));
        bare.params.remove("recording");
        assert_eq!(
            recorder
                .start_on_demand(&bare, || true)
                .await
                .unwrap_err()
                .0,
            "invalid_params"
        );
        assert!(!recorder.records(UDID, LEASE));
    }

    #[tokio::test]
    async fn a_start_answers_only_once_the_capture_runs() {
        // An iPhone's capture takes seconds to come up. A start answered before that let a stop
        // land mid-start, and the take recorded nothing while every answer said it had.
        let dir = tempfile::tempdir().unwrap();
        let recorder = on_demand_recorder(dir.path());
        *recorder.fake_source_delay.lock().unwrap() = Some(Duration::from_millis(300));
        let mut device = give_source(&recorder);
        let asked = Instant::now();
        let started = recorder
            .start_on_demand(&start_command("cmd-a", json!({})), || true)
            .await;
        assert_eq!(started, Ok(Started::Started));
        assert!(
            asked.elapsed() >= Duration::from_millis(300),
            "answered before the capture was up"
        );
        assert!(
            recorder.fake_sources.lock().unwrap().is_empty(),
            "the capture has its source"
        );
        send_frames(&mut device).await;
        assert!(recorder.stop(UDID, Some(LEASE), "stopped on request").await);
        assert_eq!(queued(&dir.path().join("spool"), 1).await.len(), 1);
    }

    /// usbmuxd as a test sets it: one phone whose device id the test changes.
    #[derive(Default)]
    struct FakeUsb {
        id: Mutex<Option<u32>>,
    }

    impl UsbProbe for FakeUsb {
        fn device_id<'a>(&'a self, _: &'a str) -> futures_util::future::BoxFuture<'a, Option<u32>> {
            Box::pin(async move { *self.id.lock().unwrap() })
        }
        fn answers<'a>(&'a self, _: &'a str) -> futures_util::future::BoxFuture<'a, bool> {
            Box::pin(async { true })
        }
    }

    #[tokio::test]
    async fn an_iphone_capture_holds_device_work_until_the_phone_is_back_after_start_and_stop() {
        // Its own udid: the gate is the Node's, shared with every other test.
        const PHONE: &str = "00008150-RECORDING-GATE-TEST";
        let dir = tempfile::tempdir().unwrap();
        let mut recorder = on_demand_recorder(dir.path());
        let usb = Arc::new(FakeUsb::default());
        *usb.id.lock().unwrap() = Some(296);
        {
            let recorder = Arc::get_mut(&mut recorder).unwrap();
            recorder.usb = Some(usb.clone());
            let mut devices = recorder.inventory.borrow().clone();
            devices[0].udid = PHONE.into();
            recorder.inventory = watch::channel(devices).1;
        }
        let mut device = give_source(&recorder);
        let mut command = start_command("cmd-gate", json!({}));
        command.device_udid = PHONE.into();
        let gate = &ios_usb::GATE;
        let started = recorder.start_on_demand(&command, || true).await;
        assert_eq!(started, Ok(Started::Started));
        assert!(
            !gate.wait(PHONE, Duration::from_millis(400)).await,
            "device work went ahead before the phone was re-enumerated"
        );
        *usb.id.lock().unwrap() = Some(297);
        assert!(
            gate.wait(PHONE, Duration::from_secs(4)).await,
            "still held once the phone was back and quiet"
        );

        send_frames(&mut device).await;
        assert!(
            recorder
                .stop(PHONE, Some(LEASE), "stopped on request")
                .await
        );
        // Held before `stop` returned: a cleanup that follows at once must find it.
        assert!(!gate.wait(PHONE, Duration::from_millis(400)).await);
        *usb.id.lock().unwrap() = Some(298);
        assert!(
            !gate.wait(PHONE, Duration::from_millis(2500)).await,
            "settled between the two re-enumerations that follow a capture"
        );
        *usb.id.lock().unwrap() = Some(299);
        assert!(gate.wait(PHONE, Duration::from_secs(4)).await);
        assert_eq!(queued(&dir.path().join("spool"), 1).await.len(), 1);
    }

    #[tokio::test]
    async fn a_recording_beside_a_running_viewer_capture_holds_nothing_at_its_start() {
        // The viewer's capture already switched the phone; ours changes nothing on usbmuxd, and a
        // hold would only run to its limit.
        const PHONE: &str = "00008150-RECORDING-BESIDE-VIEWER";
        let dir = tempfile::tempdir().unwrap();
        let mut recorder = on_demand_recorder(dir.path());
        let usb = Arc::new(FakeUsb::default());
        *usb.id.lock().unwrap() = Some(300);
        {
            let recorder = Arc::get_mut(&mut recorder).unwrap();
            recorder.usb = Some(usb.clone());
            let mut devices = recorder.inventory.borrow().clone();
            devices[0].udid = PHONE.into();
            recorder.inventory = watch::channel(devices).1;
        }
        let _viewer = crate::ios::capture_open_for_test(PHONE);
        let _device = give_source(&recorder);
        let mut command = start_command("cmd-viewer", json!({}));
        command.device_udid = PHONE.into();
        let started = recorder.start_on_demand(&command, || true).await;
        assert_eq!(started, Ok(Started::Started));
        assert!(ios_usb::GATE.wait(PHONE, Duration::from_millis(1)).await);
    }

    #[tokio::test]
    async fn beside_the_held_capture_a_recording_holds_the_session_start_only_until_it_runs() {
        // No re-enumeration to wait out (the phone's id never changes here), but a recording at
        // the grant must still begin before the session.
        const PHONE: &str = "00008150-RECORDING-BESIDE-HELD";
        let dir = tempfile::tempdir().unwrap();
        let mut recorder = on_demand_recorder(dir.path());
        let usb = Arc::new(FakeUsb::default());
        *usb.id.lock().unwrap() = Some(400);
        {
            let recorder = Arc::get_mut(&mut recorder).unwrap();
            recorder.usb = Some(usb.clone());
            let mut devices = recorder.inventory.borrow().clone();
            devices[0].udid = PHONE.into();
            recorder.inventory = watch::channel(devices).1;
        }
        *recorder.fake_source_delay.lock().unwrap() = Some(Duration::from_millis(500));
        let _held = crate::ios_hold::held_up_for_test(PHONE);
        let _device = give_source(&recorder);
        let mut command = start_command("cmd-held", json!({}));
        command.device_udid = PHONE.into();
        let starting = {
            let recorder = recorder.clone();
            tokio::spawn(async move { recorder.start_on_demand(&command, || true).await })
        };
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert!(
            !ios_usb::GATE.wait(PHONE, Duration::from_millis(50)).await,
            "a session start went ahead before the recording ran"
        );
        assert_eq!(starting.await.unwrap(), Ok(Started::Started));
        assert!(
            ios_usb::GATE.wait(PHONE, Duration::from_millis(100)).await,
            "still held once the recording ran, with nothing on usbmuxd to wait for"
        );
    }

    #[tokio::test]
    async fn a_capture_that_never_comes_up_is_dropped_and_refused_in_time() {
        let dir = tempfile::tempdir().unwrap();
        let mut recorder = on_demand_recorder(dir.path());
        Arc::get_mut(&mut recorder).unwrap().start_timeout = Duration::from_millis(200);
        // Far longer than the stop's own wait: the refusal must not wait for it.
        *recorder.fake_source_delay.lock().unwrap() = Some(Duration::from_secs(60));
        let _device = give_source(&recorder);
        let asked = Instant::now();
        let started = recorder
            .start_on_demand(&start_command("cmd-a", json!({})), || true)
            .await;
        assert_eq!(started.unwrap_err().0, "capture_failed");
        assert!(
            asked.elapsed() < Duration::from_secs(2),
            "refused at its own timeout, not after a stop's wait: {:?}",
            asked.elapsed()
        );
        assert!(!recorder.records(UDID, LEASE));
    }

    #[tokio::test]
    async fn a_start_whose_capture_cannot_begin_is_refused() {
        // No fake source and no capture app: the capture fails to open.
        let dir = tempfile::tempdir().unwrap();
        let recorder = on_demand_recorder(dir.path());
        let started = recorder
            .start_on_demand(&start_command("cmd-a", json!({})), || true)
            .await;
        let (code, message) = started.unwrap_err();
        assert_eq!(code, "capture_failed");
        assert!(message.contains("XENON_IOS_CAPTURE_APP"), "{message}");
        assert!(!recorder.records(UDID, LEASE));
    }

    #[test]
    fn ids_become_safe_file_names() {
        assert_eq!(safe("3660e2f3-8e77-451d"), "3660e2f3-8e77-451d");
        assert_eq!(safe("../../etc/passwd"), "etcpasswd");
    }

    #[test]
    fn each_node_has_its_own_spool_beside_its_state_file() {
        assert_eq!(
            spool_dir(Path::new("/var/lib/xenon/node-a.json")),
            PathBuf::from("/var/lib/xenon/node-a.recordings")
        );
    }

    const SPS_A: &[u8] = &[0x67, 0x42, 0xc0, 0x1f, 0xaa];
    const SPS_B: &[u8] = &[0x67, 0x42, 0xc0, 0x1f, 0xbb];
    const PPS: &[u8] = &[0x68, 0xce, 0x3c, 0x80];

    /// One packet in the iOS capture helper's layout: flags and pts, length, Annex B.
    fn packet(config: bool, keyframe: bool, pts_us: u64, units: &[&[u8]]) -> Vec<u8> {
        let data: Vec<u8> = units
            .iter()
            .flat_map(|u| [&[0u8, 0, 0, 1][..], u].concat())
            .collect();
        let head = pts_us | (config as u64) << 63 | (keyframe as u64) << 62;
        [
            &head.to_be_bytes()[..],
            &(data.len() as u32).to_be_bytes(),
            &data,
        ]
        .concat()
    }

    const LIMITS: Limits = Limits {
        max_size: 1280,
        max_bytes: 1 << 20,
        max_seconds: 60,
        bit_rate: DEFAULT_BIT_RATE,
    };

    async fn record(stream: Vec<u8>, limits: Limits, dir: &Path) -> (Vec<Part>, &'static str) {
        let (_keep, mut stop) = watch::channel(false);
        let mut video = std::io::Cursor::new(stream);
        record_stream(
            &mut video,
            Layout::CaptureHelper,
            (576, 1280),
            &dir.join("s-l"),
            limits,
            &mut stop,
        )
        .await
    }

    #[tokio::test]
    async fn records_frames_until_the_capture_ends() {
        let dir = tempfile::tempdir().unwrap();
        let stream = [
            // A picture before any parameter sets cannot be stored.
            packet(false, true, 10, &[&[0x65, 1]]),
            packet(true, false, 0, &[SPS_A, PPS]),
            packet(false, true, 1_000_000, &[&[0x65, 1, 2]]),
            // The same parameter sets again change nothing.
            packet(true, false, 0, &[SPS_A, PPS]),
            packet(false, false, 1_500_000, &[&[0x41, 3]]),
        ]
        .concat();
        let (mut parts, reason) = record(stream, LIMITS, dir.path()).await;
        assert_eq!(reason, "the capture ended");
        assert_eq!(parts.len(), 1);
        let (writer, _tail, started) = parts.remove(0);
        assert!(
            started.is_some(),
            "the part knows when its first frame came"
        );
        assert_eq!(writer.samples(), 2);
        let summary = writer
            .finish(500, &dir.path().join("out.mp4"))
            .unwrap()
            .unwrap();
        assert_eq!(summary.duration_ms, 1_000);
    }

    /// The same packet in scrcpy 5.0.1's layout (Android): config bit 62, keyframe bit 61.
    fn packet5(config: bool, keyframe: bool, pts_us: u64, units: &[&[u8]]) -> Vec<u8> {
        let mut bytes = packet(false, false, pts_us, units);
        let head = pts_us | (config as u64) << 62 | (keyframe as u64) << 61;
        bytes[..8].copy_from_slice(&head.to_be_bytes());
        bytes
    }

    /// A scrcpy 5.0.1 session packet: the session bit, then width and height, no payload.
    fn session5(width: u32, height: u32) -> Vec<u8> {
        [
            &(1u32 << 31).to_be_bytes()[..],
            &width.to_be_bytes(),
            &height.to_be_bytes(),
        ]
        .concat()
    }

    #[tokio::test]
    async fn records_an_android_capture_in_scrcpy_5_framing() {
        let dir = tempfile::tempdir().unwrap();
        // What the Galaxy S9+ sent (XEN-123): parameter sets first, then pictures; a size change
        // brings a session packet and new parameter sets.
        let stream = [
            packet5(true, false, 0, &[SPS_A, PPS]),
            packet5(false, true, 0, &[&[0x65, 1]]),
            packet5(false, false, 100_000, &[&[0x41, 2]]),
            session5(1280, 622),
            packet5(true, false, 0, &[SPS_B, PPS]),
            packet5(false, true, 200_000, &[&[0x65, 3]]),
        ]
        .concat();
        let (_keep, mut stop) = watch::channel(false);
        let mut video = std::io::Cursor::new(stream.clone());
        let (parts, reason) = record_stream(
            &mut video,
            Layout::Scrcpy5,
            (622, 1280),
            &dir.path().join("a"),
            LIMITS,
            &mut stop,
        )
        .await;
        assert_eq!(reason, "the capture ended");
        assert_eq!(
            parts
                .iter()
                .map(|(w, _, _)| w.samples())
                .collect::<Vec<_>>(),
            vec![2, 1]
        );
        // Read as the iOS helper's layout, the same bytes give nothing: the bug this guards.
        let mut video = std::io::Cursor::new(stream);
        let (parts, _) = record_stream(
            &mut video,
            Layout::CaptureHelper,
            (622, 1280),
            &dir.path().join("b"),
            LIMITS,
            &mut stop,
        )
        .await;
        assert!(parts.is_empty());
    }

    #[tokio::test]
    async fn new_parameter_sets_start_a_new_part() {
        let dir = tempfile::tempdir().unwrap();
        let stream = [
            packet(true, false, 0, &[SPS_A, PPS]),
            packet(false, true, 0, &[&[0x65, 1]]),
            packet(true, false, 0, &[SPS_B, PPS]),
            packet(false, true, 2_000_000, &[&[0x65, 2]]),
            packet(false, false, 2_100_000, &[&[0x41, 3]]),
        ]
        .concat();
        let (parts, _) = record(stream, LIMITS, dir.path()).await;
        assert_eq!(
            parts
                .iter()
                .map(|(w, _, _)| w.samples())
                .collect::<Vec<_>>(),
            vec![1, 2]
        );
        assert_eq!(parts[1].0.parameter_sets().sps, SPS_B);
        assert!(dir.path().join("s-l.p1.spool").exists());
        assert!(dir.path().join("s-l.p2.spool").exists());
    }

    #[tokio::test]
    async fn stops_before_the_size_limit_is_passed() {
        let dir = tempfile::tempdir().unwrap();
        let big = vec![0x41u8; 400 * 1024];
        let mut key = big.clone();
        key[0] = 0x65;
        let stream = [
            packet(true, false, 0, &[SPS_A, PPS]),
            packet(false, true, 0, &[&key]),
            packet(false, false, 100_000, &[&big]),
            packet(false, false, 200_000, &[&big]),
        ]
        .concat();
        let (parts, reason) = record(stream, LIMITS, dir.path()).await;
        assert_eq!(reason, "max_bytes reached");
        // Two frames of 400 KiB fit in 1 MiB; the third would not.
        assert_eq!(parts[0].0.samples(), 2);
        assert!(parts[0].0.projected_bytes() <= LIMITS.max_bytes);
    }

    #[tokio::test]
    async fn stops_when_told_to_and_at_the_time_limit() {
        let dir = tempfile::tempdir().unwrap();
        // A source that never sends anything more and never closes.
        let (mut video, _open) = tokio::io::duplex(64);
        let (stop_tx, mut stop) = watch::channel(false);
        let base = dir.path().join("s-l");
        let told = tokio::spawn(async move {
            record_stream(
                &mut video,
                Layout::CaptureHelper,
                (576, 1280),
                &base,
                LIMITS,
                &mut stop,
            )
            .await
            .1
        });
        stop_tx.send(true).unwrap();
        assert_eq!(told.await.unwrap(), "stopped");

        let (mut video, _open) = tokio::io::duplex(64);
        let (_keep, mut stop) = watch::channel(false);
        let limits = Limits {
            max_seconds: 1,
            ..LIMITS
        };
        let started = Instant::now();
        let (_, reason) = record_stream(
            &mut video,
            Layout::CaptureHelper,
            (576, 1280),
            &dir.path().join("t"),
            limits,
            &mut stop,
        )
        .await;
        assert_eq!(reason, "max_seconds reached");
        assert!(started.elapsed() < Duration::from_secs(5));
    }
}
