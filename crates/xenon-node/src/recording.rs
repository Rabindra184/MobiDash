//! Session recording (docs/adr/0018). When a lease is granted with `recording`, the Node captures
//! the device with a source of its own, independent of any viewer stream, writes MP4 files into a
//! spool directory and uploads them as `video` artifacts of the session.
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
/// A finished file nobody could upload is dropped after this long.
const SPOOL_MAX_AGE: Duration = Duration::from_secs(24 * 3600);
/// Refusals that will not change by trying again.
/// `unknown_device` is not one: the device may only be away for now.
const PERMANENT_REFUSALS: &[&str] = &["unknown_session", "too_large", "invalid_request"];

/// The Hub's limits for one recording, from `lease.grant` `recording`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    /// Longer side of the picture, in pixels.
    pub max_size: u32,
    pub max_bytes: u64,
    pub max_seconds: u64,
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
        }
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
        let Some(device) = self
            .inventory
            .borrow()
            .iter()
            .find(|d| d.udid == udid)
            .cloned()
        else {
            return;
        };
        // A recording still running for this device belongs to a lease that is over.
        self.stop(&udid, None, "a newer lease").await;
        if !capabilities::supports_on(
            device.platform,
            &device.udid,
            self.features,
            capabilities::RECORDING,
        ) {
            // The Hub does not ask for one when the inventory says so; an older Hub might.
            warn!(
                device = udid,
                "recording asked for a device this Node cannot record"
            );
            return;
        }

        let (stop_tx, stop_rx) = watch::channel(false);
        let (stopped_tx, stopped_rx) = oneshot::channel();
        let this = self.clone();
        let lease = lease_id.clone();
        let guard = self.finishing.clone().read_owned().await;
        // The task waits until it is registered below, so it can never finish first and leave a
        // stale entry behind.
        let (registered_tx, registered_rx) = oneshot::channel::<()>();
        let task = tokio::spawn(async move {
            let _ = registered_rx.await;
            let finished = if crate::simulator::is_simulator(&device.udid) {
                // simctl writes a finished movie itself (docs/adr/0039).
                this.record_simulator(
                    &device.udid,
                    &session_id,
                    &lease,
                    limits,
                    stop_rx,
                    stopped_tx,
                )
                .await
            } else {
                let files = this
                    .capture(&device, &session_id, &lease, limits, stop_rx, stopped_tx)
                    .await;
                this.finish(&device.udid, &session_id, &lease, files).await
            };
            {
                let mut active = this.active.lock().unwrap();
                if active
                    .get(&device.udid)
                    .is_some_and(|a| a.lease_id == lease)
                {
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
                lease_id,
                stop: stop_tx,
                stopped: stopped_rx,
                task: task.abort_handle(),
            },
        );
        let _ = registered_tx.send(());
    }

    /// Stop the device's recording and return once its capture source is gone. With `lease_id`,
    /// only a recording of that lease is stopped. Finalising and uploading continue afterwards.
    pub async fn stop(&self, udid: &str, lease_id: Option<&str>, reason: &str) {
        let active = {
            let mut all = self.active.lock().unwrap();
            match all.get(udid) {
                Some(a) if lease_id.is_none_or(|id| id == a.lease_id) => all.remove(udid),
                _ => None,
            }
        };
        let Some(active) = active else { return };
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
        }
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

    /// Capture until told to stop, a limit is reached or the source ends. Returns the writers of
    /// each part with how long its last frame stayed on screen.
    async fn capture(
        &self,
        device: &ReportedDevice,
        session_id: &str,
        lease_id: &str,
        limits: Limits,
        mut stop: watch::Receiver<bool>,
        stopped: oneshot::Sender<()>,
    ) -> Vec<Part> {
        let started = match self.source(device, limits.max_size).await {
            Ok(started) => started,
            Err(e) => {
                warn!(device = device.udid, error = %format!("{e:#}"), "recording could not start");
                let _ = stopped.send(());
                return Vec::new();
            }
        };
        let (source, mut video, size) = started;
        info!(
            device = device.udid,
            session = session_id,
            width = size.0,
            height = size.1,
            "recording started"
        );
        let base = self
            .spool
            .join(format!("{}-{}", safe(session_id), safe(lease_id)));
        let layout = match device.platform {
            Platform::Android => Layout::Scrcpy5,
            Platform::Ios => Layout::CaptureHelper,
        };
        let (parts, reason) =
            record_stream(&mut video, layout, size, &base, limits, &mut stop).await;
        // The source goes first: from here on the device is not being captured.
        drop(video);
        drop(source);
        let _ = stopped.send(());
        info!(
            device = device.udid,
            session = session_id,
            reason,
            parts = parts.len(),
            "recording stopped"
        );
        parts
    }

    async fn source(
        &self,
        device: &ReportedDevice,
        max_size: u32,
    ) -> Result<(Source, Box<dyn AsyncRead + Unpin + Send>, (u32, u32))> {
        // The directory is made here, on first use, so a Node that never records leaves none.
        tokio::fs::create_dir_all(&self.spool)
            .await
            .with_context(|| format!("creating {}", self.spool.display()))?;
        match device.platform {
            Platform::Android => {
                let mut session = scrcpy::start(&self.adb, &device.udid, max_size).await?;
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
        session_id: &str,
        lease_id: &str,
        limits: Limits,
        mut stop: watch::Receiver<bool>,
        stopped: oneshot::Sender<()>,
    ) -> usize {
        use tokio::io::AsyncBufReadExt;
        let file = format!("{}-{}.p1.mp4", safe(session_id), safe(lease_id));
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
                let _ = stopped.send(());
                return 0;
            }
        };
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
            request_id: format!("recording:{lease_id}:1"),
            device_udid: udid.to_string(),
            session_id: session_id.to_string(),
            name: format!("session-{}.mp4", safe(session_id)),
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

    async fn finish(
        &self,
        udid: &str,
        session_id: &str,
        lease_id: &str,
        parts: Vec<Part>,
    ) -> usize {
        let mut ready = 0;
        for (index, (writer, tail_ms, started)) in parts.into_iter().enumerate() {
            let part = index + 1;
            let file = format!("{}-{}.p{part}.mp4", safe(session_id), safe(lease_id));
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
                // Stable across retries and Node restarts, distinct per lease and part.
                request_id: format!("recording:{lease_id}:{part}"),
                device_udid: udid.to_string(),
                session_id: session_id.to_string(),
                name: if part == 1 {
                    format!("session-{}.mp4", safe(session_id))
                } else {
                    format!("session-{}-part{part}.mp4", safe(session_id))
                },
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
                max_seconds: 3600
            })
        );
        assert_eq!(
            Limits::from_params(&params(json!({
                "recording": { "max_size": 99999, "max_bytes": 1, "max_seconds": 0 }
            }))),
            Some(Limits {
                max_size: 4096,
                max_bytes: 1 << 20,
                max_seconds: 1
            })
        );
        // Never more than a 32-bit MP4 can address.
        let huge = Limits::from_params(&params(json!({ "recording": { "max_bytes": u64::MAX } })));
        assert_eq!(huge.unwrap().max_bytes, 3_500 << 20);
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
