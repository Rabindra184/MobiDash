//! What an Appium session leaves behind for a tester (XEN-123, docs/adr/0026): a screenshot when
//! a command fails, the device's log (logcat, or the iOS syslog) for the session's span, and, only
//! when the test asks (`xenon:debugLog`), Appium's own server log with typed text masked.
//!
//! All are collected only when the Hub names the session in `automation.start` (`session_id`),
//! and the first two can be turned off there (`evidence`). None ever delays a cleanup or the next
//! session: capture stops with the session's process tree, and uploads run on their own tasks.

use crate::artifacts::{UploadError, UploadSpec, Uploads};
use crate::live_logs::LogClears;
use crate::screenshot;
use anyhow::{anyhow, Context, Result};
use serde_json::{Map, Value};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, Command as Process};
use tokio::task::JoinHandle;
use tokio::time::{sleep, timeout};
use tracing::{debug, info, warn, Instrument};
use xenon_proto::ArtifactKind;

/// A failure screenshot is taken before the failing reply goes back, so the client cannot quit
/// first; if the capture takes longer than this the reply goes without one.
const SHOT_TIMEOUT: Duration = Duration::from_secs(5);
/// Explicit waits poll `find element` and fail many times a second. A failure identical to one seen
/// less than this long ago (same method, path and body) is the same wait still going: it shares
/// that failure's screenshot.
const SAME_FAILURE_WINDOW: Duration = Duration::from_secs(30);
/// Distinct failures each get a screenshot from a budget of this many, refilled one at a time, so
/// a long session's last failure is still captured while storage stays bounded.
const SHOT_BUDGET: u32 = 20;
const SHOT_REFILL: Duration = Duration::from_secs(30);
/// The default limit of one session's device log (`XENON_DEVICE_LOG_MAX_BYTES`).
const DEFAULT_LOG_MAX_BYTES: u64 = 64 * 1024 * 1024;
/// How long a finished log may wait for the Hub before it is dropped.
const UPLOAD_PATIENCE: Duration = Duration::from_secs(600);

/// What `automation.start` asked for. Absent `session_id` (an older Hub): nothing is collected.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EvidenceRequest {
    pub session_id: String,
    pub failure_screenshots: bool,
    pub device_logs: bool,
    /// Appium's server log, redacted. Off unless the Hub says so: it holds more than the timeline.
    pub debug_log: bool,
    /// Report the session's crashes and ANRs (`session.crash`, ADR-0058). Off unless the Hub
    /// says so: an older Hub does not know the message.
    pub crashes: bool,
}

impl EvidenceRequest {
    pub fn from_params(params: &Map<String, Value>) -> Option<Self> {
        let session_id = params
            .get("session_id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty() && s.len() <= 128)?;
        let evidence = params.get("evidence");
        let on = |name: &str| {
            evidence
                .and_then(|e| e.get(name))
                .and_then(Value::as_bool)
                .unwrap_or(true)
        };
        let asked = |name: &str| {
            evidence
                .and_then(|e| e.get(name))
                .and_then(Value::as_bool)
                .unwrap_or(false)
        };
        Some(EvidenceRequest {
            session_id: session_id.to_string(),
            failure_screenshots: on("failure_screenshots"),
            device_logs: on("device_logs"),
            debug_log: asked("debug_log"),
            crashes: asked("crashes"),
        })
    }
}

/// How a still of the device is taken during an Appium session.
#[derive(Debug, Clone)]
pub enum Capture {
    Android {
        adb: String,
    },
    /// The session's own WebDriverAgent: an Appium session has no input runner unless a stream
    /// of the phone is open.
    Ios {
        wda_port: u16,
    },
}

impl Capture {
    pub async fn png(&self, udid: &str) -> Result<Vec<u8>> {
        match self {
            Capture::Android { adb } => screenshot::android_png(adb, udid)
                .await
                .map_err(|e| anyhow!(e)),
            Capture::Ios { wda_port } => screenshot::wda_png(*wda_port).await,
        }
    }
}

/// Whether a failed tunnel request is worth a screenshot.
pub fn wants_shot(method: &str, path: &str, status: u16, body: &str) -> bool {
    if status < 400 || method == "DELETE" || path == "/session" || path.ends_with("/screenshot") {
        return false;
    }
    // The session is gone; there is nothing of it on the screen to show.
    !body.contains("\"invalid session id\"")
}

/// Failure screenshots of one session, rate-limited.
pub struct FailureShots {
    udid: String,
    session_id: String,
    tunnel_id: String,
    capture: Capture,
    uploads: Arc<Uploads>,
    budget: Mutex<Budget>,
}

/// The rate limit of one session's failure screenshots.
struct Budget {
    tokens: u32,
    refilled_at: Option<Instant>,
    /// The latest failure seen, and when: identical ones within the window share its screenshot.
    last: Option<(u64, Instant)>,
}

/// Which failure this is: the same request failing again is the same failure.
pub fn failure_signature(method: &str, path: &str, body: Option<&str>) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    (method, path, body).hash(&mut hasher);
    hasher.finish()
}

impl FailureShots {
    pub fn new(
        udid: &str,
        session_id: &str,
        tunnel_id: &str,
        capture: Capture,
        uploads: Arc<Uploads>,
    ) -> Self {
        FailureShots {
            udid: udid.to_string(),
            session_id: session_id.to_string(),
            tunnel_id: tunnel_id.to_string(),
            capture,
            uploads,
            budget: Mutex::new(Budget {
                tokens: SHOT_BUDGET,
                refilled_at: None,
                last: None,
            }),
        }
    }

    /// Claim a slot under the rate limit; false when this failure goes without a screenshot.
    fn claim(&self, now: Instant, signature: u64) -> bool {
        let mut budget = self.budget.lock().unwrap();
        let repeat = budget.last.is_some_and(|(sig, at)| {
            sig == signature && now.saturating_duration_since(at) < SAME_FAILURE_WINDOW
        });
        // Every sighting extends the window: a wait of any length is one failure.
        budget.last = Some((signature, now));
        if repeat {
            return false;
        }
        let since = *budget.refilled_at.get_or_insert(now);
        let refills =
            (now.saturating_duration_since(since).as_secs() / SHOT_REFILL.as_secs()) as u32;
        if refills > 0 {
            budget.tokens = (budget.tokens + refills).min(SHOT_BUDGET);
            budget.refilled_at = Some(since + SHOT_REFILL * refills);
        }
        if budget.tokens == 0 {
            return false;
        }
        budget.tokens -= 1;
        true
    }

    /// Capture now, upload later. The artifact's request id is the one the Hub's timeline looks
    /// for: `failure:<tunnel>:<request>`.
    pub async fn take(self: &Arc<Self>, request_id: u64, signature: u64) {
        if !self.claim(Instant::now(), signature) {
            return;
        }
        let png = match timeout(SHOT_TIMEOUT, self.capture.png(&self.udid)).await {
            Ok(Ok(png)) => png,
            Ok(Err(e)) => {
                warn!(device = self.udid, error = %e, "failure screenshot not taken");
                return;
            }
            Err(_) => {
                warn!(device = self.udid, "failure screenshot timed out");
                return;
            }
        };
        let me = self.clone();
        tokio::spawn(async move {
            let path = std::env::temp_dir().join(format!(
                "xenon-failure-{}-{request_id}.png",
                safe(&me.tunnel_id)
            ));
            if let Err(e) = tokio::fs::write(&path, &png).await {
                warn!(error = %e, "could not write a failure screenshot");
                return;
            }
            let spec = UploadSpec {
                request_id: failure_request_id(&me.tunnel_id, request_id),
                device_udid: me.udid.clone(),
                session_id: Some(me.session_id.clone()),
                kind: ArtifactKind::Screenshot,
                content_type: "image/png".into(),
                name: Some(format!("failure-{request_id}.png")),
                path: path.clone(),
                media_started_at: None,
            };
            match me.uploads.upload(&spec).await {
                Ok(artifact) => info!(
                    device = me.udid,
                    session = me.session_id,
                    tunnel = me.tunnel_id,
                    request = request_id,
                    artifact,
                    "failure screenshot stored"
                ),
                Err(e) => warn!(device = me.udid, error = %e, "failure screenshot not stored"),
            }
            let _ = tokio::fs::remove_file(&path).await;
        });
    }
}

/// The artifact request id of a failure screenshot. The Hub's timeline joins on exactly this
/// (`failureScreenshotRequestId` in `CommandTimeline.ts`); change both or neither.
pub fn failure_request_id(tunnel_id: &str, request_id: u64) -> String {
    format!("failure:{tunnel_id}:{request_id}")
}

fn safe(id: &str) -> String {
    id.chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
        .take(64)
        .collect()
}

/// Where device logs are spooled and how they are captured, from the Node's environment.
#[derive(Debug, Clone)]
pub struct DeviceLogs {
    adb: String,
    idevicesyslog: String,
    spool: PathBuf,
    max_bytes: u64,
    clears: Arc<LogClears>,
}

/// How long a session's device log waits for its device's grant clear (`adb logcat -c`).
const CLEAR_WAIT: Duration = Duration::from_secs(5);

impl DeviceLogs {
    /// `XENON_IDEVICESYSLOG` (default `idevicesyslog`), `XENON_DEVICE_LOG_MAX_BYTES` (64 MiB; the
    /// end of a longer log is kept).
    /// Logs left by a Node that was killed are deleted: their session is long over.
    pub fn from_env(adb: &str, state_path: &Path) -> Self {
        let spool = state_path.with_extension("device-logs");
        let _ = std::fs::remove_dir_all(&spool);
        DeviceLogs {
            adb: adb.to_string(),
            idevicesyslog: std::env::var("XENON_IDEVICESYSLOG")
                .unwrap_or_else(|_| "idevicesyslog".into()),
            spool,
            max_bytes: std::env::var("XENON_DEVICE_LOG_MAX_BYTES")
                .ok()
                .and_then(|v| v.parse().ok())
                .filter(|n| *n > 0)
                .unwrap_or(DEFAULT_LOG_MAX_BYTES),
            clears: Arc::default(),
        }
    }

    /// Wait for the grant clears `live_logs.rs` runs before starting a capture.
    pub fn with_clears(mut self, clears: Arc<LogClears>) -> Self {
        self.clears = clears;
        self
    }

    /// The command that streams the device's log from now on.
    pub fn command(&self, ios: bool, udid: &str) -> Process {
        if ios && crate::simulator::is_simulator(udid) {
            // A simulator's unified log through simctl (docs/adr/0039).
            let mut command = Process::new("xcrun");
            command.args(crate::simulator::log_stream_args(udid, None));
            command
        } else if ios {
            // The syslog relay over lockdown: no developer disk image, and never `devicectl`,
            // which makes macOS drop the capture device (ADR-0006).
            let mut command = Process::new(&self.idevicesyslog);
            command.args(["-u", udid, "--no-colors"]);
            command
        } else {
            let mut command = Process::new(&self.adb);
            // `-T 1` starts at the newest line instead of replaying the whole buffer; UTC with
            // the year, so lines can be set against the Hub's timeline.
            command.args([
                "-s",
                udid,
                "logcat",
                "-v",
                "threadtime",
                "-v",
                "year",
                "-v",
                "UTC",
                "-T",
                "1",
            ]);
            command
        }
    }

    /// Start capturing, once the device's grant clear (if one is running) is over: a logcat
    /// reader attached while `logcat -c` runs may stay silent for the whole session.
    /// With `crashes`, an Android log is also scanned for crashes and ANRs as it arrives, and a
    /// real iPhone's crash reports are reported at the end (ADR-0058).
    pub async fn start(
        &self,
        ios: bool,
        udid: &str,
        session_id: &str,
        crashes: Option<Arc<CrashSink>>,
    ) -> Result<LogCapture> {
        if !ios && !self.clears.settled(udid, CLEAR_WAIT).await {
            warn!(
                device = udid,
                session = session_id,
                "log buffer still being cleared; device log starts anyway"
            );
        }
        std::fs::create_dir_all(&self.spool)
            .with_context(|| format!("creating {}", self.spool.display()))?;
        let name = if ios { "ios-syslog" } else { "logcat" };
        let path = self
            .spool
            .join(format!("{}-{}-{name}.txt", safe(session_id), safe(udid)));
        let mut command = self.command(ios, udid);
        command
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            // On a Node that dies outright the child's next write hits a closed pipe and it exits.
            .kill_on_drop(true);
        let mut child = command.spawn().with_context(|| {
            format!(
                "starting {}",
                if ios { "idevicesyslog" } else { "adb logcat" }
            )
        })?;
        let stdout = child.stdout.take().context("no log output")?;
        let tee = crashes
            .as_ref()
            .filter(|_| !ios)
            .map(|sink| CrashTee::new(sink.clone(), now_ms));
        let writer = tokio::spawn(spool(stdout, path.clone(), self.max_bytes, tee));
        // A real iPhone's crash reports of the session's span go with its log (DBG-006).
        let crashes = (ios && !crate::simulator::is_simulator(udid)).then(|| CrashSpan {
            from: chrono::Utc::now(),
            dir: self.spool.join("crash-reports"),
            sink: crashes,
        });
        Ok(LogCapture {
            child,
            writer,
            path,
            name: format!("{name}.txt"),
            udid: udid.to_string(),
            session_id: session_id.to_string(),
            crashes,
        })
    }
}

/// At most this many crashes and ANRs are reported per session (ADR-0058): a crash loop must
/// not flood the Hub. The Hub keeps the same limit.
pub const MAX_CRASHES: u32 = 50;
/// How often a quiet log's open detection is checked for having finished.
const TEE_TICK: Duration = Duration::from_secs(1);
/// A logcat line longer than this is not a crash line: the rest of it is skipped.
const MAX_PARTIAL_LINE: usize = 16 * 1024;
/// The protocol's limit of a process name.
const MAX_PROCESS: usize = 256;

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Where one session's crashes and ANRs go: `session.crash` on the Node's Hub connection, at most
/// [`MAX_CRASHES`] of them. Nothing a crash says is ever logged here.
pub struct CrashSink {
    session_id: String,
    uploads: Arc<Uploads>,
    /// Crashes seen, sent or not.
    seen: std::sync::atomic::AtomicU32,
}

impl CrashSink {
    pub fn new(session_id: &str, uploads: Arc<Uploads>) -> Arc<Self> {
        Arc::new(CrashSink {
            session_id: session_id.to_string(),
            uploads,
            seen: Default::default(),
        })
    }

    /// Send one crash, made to fit the message. With the Hub away it is dropped: crashes are
    /// evidence of a session that is still running, not worth a queue.
    pub fn report(
        &self,
        found: crate::crash_watch::Detected,
        source: xenon_proto::CrashSource,
        artifact: Option<String>,
    ) {
        let seen = self.seen.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
        if seen > MAX_CRASHES {
            if seen == MAX_CRASHES + 1 {
                warn!(
                    session = self.session_id,
                    limit = MAX_CRASHES,
                    "session crash limit reached; further crashes not reported"
                );
            }
            return;
        }
        let mut process = found.process.trim().to_string();
        if process.is_empty() {
            process = "unknown".into();
        }
        let body = xenon_proto::Body::SessionCrash(xenon_proto::SessionCrash {
            session_id: self.session_id.clone(),
            kind: found.kind,
            process: crate::crash_watch::cut_at_line(&process.replace('\n', " "), MAX_PROCESS),
            pid: found.pid,
            at: found.at,
            summary: crate::crash_watch::cut_at_line(
                &found.summary,
                crate::crash_watch::MAX_SUMMARY,
            ),
            source,
            artifact,
        });
        let _ = self.uploads.send(body);
    }

    /// Report a real iPhone's crash report, stored as `artifact` (its file name) when it was.
    /// Only crash reports: a spindump or resource report is stored, never reported, and does not
    /// count against the limit.
    pub fn report_ios(&self, report: &crate::crash_reports::Report, artifact: Option<String>) {
        if !crate::crash_reports::is_crash_report(report) {
            return;
        }
        let found = crate::crash_reports::crash_of(report);
        self.report(
            crate::crash_watch::Detected {
                kind: found.kind,
                process: found.process,
                pid: found.pid,
                at: found.at,
                summary: found.summary,
            },
            xenon_proto::CrashSource::IosCrashReport,
            artifact,
        );
    }
}

/// What [`spool`] hands the log's bytes to after writing them: the crash scanner, or a test's
/// stand-in.
pub trait LogTee {
    fn feed(&mut self, bytes: &[u8]);
    fn tick(&mut self, now: u64);
    /// The time `tick` is given: the clock the tee stamps its lines with, so the idle test
    /// compares two readings of one clock.
    fn now(&self) -> u64 {
        now_ms()
    }
    /// The log ended.
    fn finish(self);
}

/// Run one call on the tee. A panic in it (a scanner bug on some line) must never cost the
/// device log: the tee is dropped for the rest of the capture, with one warning that names no
/// line.
fn guarded<T>(tee: &mut Option<T>, call: impl FnOnce(&mut T)) {
    let Some(t) = tee.as_mut() else {
        return;
    };
    if quiet_unwind(|| call(t)).is_err() {
        *tee = None;
        warn!("crash scanner failed; crash detection is off for the rest of this log");
    }
}

fn guarded_finish<T: LogTee>(tee: &mut Option<T>) {
    if let Some(t) = tee.take() {
        if quiet_unwind(|| t.finish()).is_err() {
            warn!("crash scanner failed; crash detection is off for the rest of this log");
        }
    }
}

std::thread_local! {
    /// Set while the tee runs on this thread, so the panic hook stays silent for it.
    static IN_TEE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// `catch_unwind` whose panic message is never printed: the default hook writes it to stderr,
/// and a slicing panic quotes the string, which here is the app's own log line.
fn quiet_unwind<R>(call: impl FnOnce() -> R) -> std::thread::Result<R> {
    static HOOK: std::sync::Once = std::sync::Once::new();
    HOOK.call_once(|| {
        let previous = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            if !IN_TEE.with(|t| t.get()) {
                previous(info);
            }
        }));
    });
    IN_TEE.with(|t| t.set(true));
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(call));
    IN_TEE.with(|t| t.set(false));
    result
}

/// The crash scanner's view of a log byte stream: whole lines, however the reads cut them.
pub struct CrashTee {
    scanner: crate::crash_watch::CrashScanner,
    sink: Arc<CrashSink>,
    partial: Vec<u8>,
    clock: fn() -> u64,
    /// The current line outgrew [`MAX_PARTIAL_LINE`]: its rest is skipped.
    skipping: bool,
}

impl CrashTee {
    pub fn new(sink: Arc<CrashSink>, clock: fn() -> u64) -> Self {
        CrashTee {
            scanner: crate::crash_watch::CrashScanner::new(clock),
            sink,
            partial: Vec::new(),
            clock,
            skipping: false,
        }
    }

    fn line(&mut self, line: &[u8]) {
        let text = String::from_utf8_lossy(line);
        for found in self.scanner.line(&text) {
            self.sink
                .report(found, xenon_proto::CrashSource::Logcat, None);
        }
    }
}

impl LogTee for CrashTee {
    fn feed(&mut self, mut bytes: &[u8]) {
        while let Some(i) = bytes.iter().position(|b| *b == b'\n') {
            if !self.skipping {
                self.partial.extend_from_slice(&bytes[..i]);
                let line = std::mem::take(&mut self.partial);
                self.line(&line);
            }
            self.partial.clear();
            self.skipping = false;
            bytes = &bytes[i + 1..];
        }
        if self.skipping {
            return;
        }
        self.partial.extend_from_slice(bytes);
        if self.partial.len() > MAX_PARTIAL_LINE {
            self.partial = Vec::new();
            self.skipping = true;
        }
    }

    fn now(&self) -> u64 {
        (self.clock)()
    }

    fn tick(&mut self, now: u64) {
        for found in self.scanner.tick(now) {
            self.sink
                .report(found, xenon_proto::CrashSource::Logcat, None);
        }
    }

    /// The log ended: its last line, even without a newline, and the open detection.
    fn finish(mut self) {
        if !self.skipping && !self.partial.is_empty() {
            let line = std::mem::take(&mut self.partial);
            self.line(&line);
        }
        for found in self.scanner.finish() {
            self.sink
                .report(found, xenon_proto::CrashSource::Logcat, None);
        }
    }
}

/// Copy the log into the spool file, keeping its **end**: a failure is usually near the end of a
/// session, and an iPhone's syslog runs at about 1 MB/s (measured, iOS 27), so keeping the start
/// would lose it within a minute. The log is written in two halves of `max_bytes / 2`: when the
/// current half is full it replaces the previous one. At the end the two are joined, behind a note
/// saying how much was dropped, so the file holds the last `max_bytes / 2` to `max_bytes` bytes.
///
/// With a `tee`, the same bytes are then handed to the crash scanner (after they are written, so
/// the file is never behind it), which is ticked every second (on the tee's own clock) so a crash
/// is sent while the log is quiet, and finished when the log ends.
async fn spool<T: LogTee>(
    mut from: impl tokio::io::AsyncRead + Unpin,
    path: PathBuf,
    max_bytes: u64,
    mut tee: Option<T>,
) -> Result<(u64, bool)> {
    let half = (max_bytes / 2).max(1);
    let previous = path.with_extension("previous");
    let mut file = tokio::fs::File::create(&path).await?;
    let mut buf = vec![0u8; 64 * 1024];
    let mut current = 0u64;
    let mut kept_before = 0u64;
    let mut dropped = 0u64;
    let mut ticks = tokio::time::interval(TEE_TICK);
    ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        let read = tokio::select! {
            read = from.read(&mut buf) => read,
            _ = ticks.tick(), if tee.is_some() => {
                guarded(&mut tee, |t| t.tick(t.now()));
                continue;
            }
        };
        let n = match read {
            Ok(n) => n,
            Err(e) => {
                guarded_finish(&mut tee);
                return Err(e.into());
            }
        };
        if n == 0 {
            break;
        }
        let mut chunk = &buf[..n];
        while !chunk.is_empty() {
            if current >= half {
                // This half is full: it becomes the previous one, whose bytes are dropped.
                file.flush().await?;
                drop(file);
                dropped += kept_before;
                tokio::fs::rename(&path, &previous).await?;
                kept_before = current;
                file = tokio::fs::File::create(&path).await?;
                current = 0;
            }
            let take = chunk.len().min((half - current) as usize);
            file.write_all(&chunk[..take]).await?;
            current += take as u64;
            chunk = &chunk[take..];
        }
        guarded(&mut tee, |t| t.feed(&buf[..n]));
    }
    guarded_finish(&mut tee);
    file.flush().await?;
    drop(file);
    if kept_before == 0 {
        return Ok((current, false));
    }
    // Join: note, the previous half, then the current one.
    let joined = path.with_extension("joined");
    let mut out = tokio::fs::File::create(&joined).await?;
    let note = format!(
        "{TRUNCATION_NOTE} {dropped} bytes of this log were dropped to stay within {max_bytes} bytes; it starts mid-line]\n"
    );
    out.write_all(note.as_bytes()).await?;
    for part in [&previous, &path] {
        let mut input = tokio::fs::File::open(part).await?;
        tokio::io::copy(&mut input, &mut out).await?;
    }
    out.flush().await?;
    drop(out);
    let _ = tokio::fs::remove_file(&previous).await;
    tokio::fs::rename(&joined, &path).await?;
    Ok((kept_before + current, true))
}

/// One session's device log being captured.
pub struct LogCapture {
    child: Child,
    writer: JoinHandle<Result<(u64, bool)>>,
    path: PathBuf,
    name: String,
    udid: String,
    session_id: String,
    /// Where an iPhone's crash reports are collected from, and since when.
    crashes: Option<CrashSpan>,
}

/// The start of a session on a real iPhone, for its crash reports (`crash_reports.rs`).
struct CrashSpan {
    from: chrono::DateTime<chrono::Utc>,
    dir: PathBuf,
    /// Set when the Hub asked for the session's crashes.
    sink: Option<Arc<CrashSink>>,
}

impl LogCapture {
    /// Stop capturing (quickly: this runs while a cleanup may be waiting), then upload the file
    /// as a `device_log` artifact of the session on a task of its own, and on an iPhone the crash
    /// reports of the session's span after it.
    pub async fn finish(self, uploads: Arc<Uploads>) {
        let ended = chrono::Utc::now();
        let crashes = self.crashes.as_ref().map(|c| {
            (
                c.from,
                c.dir.clone(),
                self.udid.clone(),
                self.session_id.clone(),
                c.sink.clone(),
            )
        });
        let log = self.stop().await;
        // Still under the session's end span (docs/adr/0040). Two tasks: the crash reports never
        // wait behind a log upload that is retrying.
        // Masked on the upload's own task, so a cleanup never waits for it.
        if let Some(spec) = log {
            tokio::spawn(upload_masked(uploads.clone(), spec).in_current_span());
        }
        if let Some((from, dir, udid, session_id, sink)) = crashes {
            // Counted before `finish` returns, so a cleanup that follows the session finds it.
            let reading = CRASH_READS.hold(&udid);
            tokio::spawn(
                async move {
                    upload_crash_reports(uploads, from, ended, &dir, &udid, &session_id, sink)
                        .await;
                    drop(reading);
                }
                .in_current_span(),
            );
        }
    }

    /// Stop capturing; what to upload, if the log caught anything.
    async fn stop(mut self) -> Option<UploadSpec> {
        let _ = self.child.start_kill();
        let _ = timeout(Duration::from_secs(5), self.child.wait()).await;
        let written = match timeout(Duration::from_secs(5), &mut self.writer).await {
            Ok(Ok(Ok((written, _)))) => written,
            Ok(Ok(Err(e))) => {
                warn!(device = self.udid, error = %e, "device log not spooled");
                0
            }
            _ => {
                self.writer.abort();
                0
            }
        };
        if written == 0 {
            warn!(
                device = self.udid,
                session = self.session_id,
                "device log empty; nothing uploaded"
            );
            let _ = tokio::fs::remove_file(&self.path).await;
            return None;
        }
        Some(UploadSpec {
            request_id: format!("device-log:{}:{}", self.session_id, self.udid),
            device_udid: self.udid.clone(),
            session_id: Some(self.session_id.clone()),
            kind: ArtifactKind::DeviceLog,
            content_type: "text/plain; charset=utf-8".into(),
            name: Some(self.name.clone()),
            path: self.path.clone(),
            media_started_at: None,
        })
    }
}

/// Mask a device log, then upload it. A log that cannot be masked is not uploaded at all.
async fn upload_masked(uploads: Arc<Uploads>, spec: UploadSpec) {
    let ios = spec.name.as_deref() == Some("ios-syslog.txt");
    if let Err(e) = mask_device_log_file(&spec.path, ios).await {
        warn!(device = spec.device_udid, error = %e, "device log not masked; not uploaded");
        let _ = tokio::fs::remove_file(&spec.path).await;
        let _ = tokio::fs::remove_file(spec.path.with_extension("masked")).await;
        return;
    }
    upload_patiently(uploads, spec).await;
}

/// How the note a cut log starts with begins (`spool`); the line after it is a fragment.
const TRUNCATION_NOTE: &str = "[xenon: the first";

/// How many following lines a typed string that did not close on its own line may span.
const TYPED_CONTINUATION_LINES: usize = 50;

/// Cuts out of a phone's system log what the automation itself writes there: on iOS,
/// `testmanagerd` logs every string it types, secure fields included; on Android, the on-device
/// Appium server logs its replies, so a field's text read back is in logcat. Only these known
/// lines are touched: what an app logs itself stays, as evidence of the app.
struct DeviceLogMask {
    ios: bool,
    /// Lines left of a typed string that has not closed yet.
    open: usize,
    /// The next line is what is left of one the size limit cut in two.
    fragment: bool,
}

impl DeviceLogMask {
    /// The line to write instead, or `None` to keep it as it is.
    fn line(&mut self, line: &str) -> Option<String> {
        // A cut line has lost the words that say what it holds, so none of it is kept.
        if std::mem::take(&mut self.fragment) {
            return Some("[hidden: a line the size limit cut]".into());
        }
        if line.starts_with(TRUNCATION_NOTE) {
            self.fragment = true;
            return None;
        }
        if !self.ios {
            if !(line.contains("appium") && line.contains("AppiumResponse: {")) {
                return None;
            }
            let value = "\"value\":\"";
            let at = line.find(value)? + value.len();
            return Some(format!("{}[hidden]\"}}", &line[..at]));
        }
        if self.open > 0 {
            // Only the quote that ends the string: typed text may hold apostrophes of its own.
            let closes = ["'", "'.", "'>"].iter().any(|end| line.ends_with(end));
            self.open = if closes { 0 } else { self.open - 1 };
            return Some("[hidden]".into());
        }
        let end_of = |marker: &str| line.find(marker).map(|i| i + marker.len());
        let at = end_of("type text event for '")
            .or_else(|| end_of("XCSynthesizedEventRecord 'Type '"))
            .or_else(|| end_of("Typing '").filter(|_| line.contains("testmanagerd")))
            .or_else(|| {
                end_of("Type string '").filter(|_| line.trim_start().starts_with("Type string '"))
            })?;
        if !line[at..].contains('\'') {
            self.open = TYPED_CONTINUATION_LINES;
        }
        Some(format!("{}[hidden]'", &line[..at]))
    }
}

/// Mask the log at `path` in place, line by line. Bytes of untouched lines are kept as they are.
async fn mask_device_log_file(path: &Path, ios: bool) -> Result<()> {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
    let masked = path.with_extension("masked");
    let mut from = tokio::io::BufReader::new(tokio::fs::File::open(path).await?);
    let mut to = tokio::io::BufWriter::new(tokio::fs::File::create(&masked).await?);
    let mut mask = DeviceLogMask {
        ios,
        open: 0,
        fragment: false,
    };
    let mut raw = Vec::new();
    loop {
        raw.clear();
        if from.read_until(b'\n', &mut raw).await? == 0 {
            break;
        }
        let text = String::from_utf8_lossy(&raw);
        match mask.line(text.trim_end_matches(['\r', '\n'])) {
            Some(line) => {
                to.write_all(line.as_bytes()).await?;
                to.write_all(b"\n").await?;
            }
            None => to.write_all(&raw).await?,
        }
    }
    to.flush().await?;
    tokio::fs::rename(&masked, path).await?;
    Ok(())
}

#[cfg(test)]
fn redact_device_log(text: &str, ios: bool) -> String {
    let mut mask = DeviceLogMask {
        ios,
        open: 0,
        fragment: false,
    };
    text.lines()
        .map(|l| mask.line(l).unwrap_or_else(|| l.to_string()) + "\n")
        .collect()
}

/// Upload, retrying while the Hub is away, until it is stored, refused for good, or too old;
/// true when it was stored.
async fn upload_patiently(uploads: Arc<Uploads>, spec: UploadSpec) -> bool {
    let started = Instant::now();
    let mut wait = Duration::from_secs(2);
    let mut stored = false;
    loop {
        match uploads.upload(&spec).await {
            Ok(artifact) => {
                info!(
                    device = spec.device_udid,
                    session = spec.session_id.as_deref().unwrap_or(""),
                    artifact,
                    "device log stored"
                );
                stored = true;
                break;
            }
            Err(UploadError::Refused { code, message }) => {
                warn!(
                    device = spec.device_udid,
                    code, message, "device log refused"
                );
                break;
            }
            Err(e) if started.elapsed() < UPLOAD_PATIENCE => {
                warn!(device = spec.device_udid, error = %e, "device log upload failed; retrying");
                sleep(wait).await;
                wait = (wait * 2).min(Duration::from_secs(60));
            }
            Err(e) => {
                warn!(device = spec.device_udid, error = %e, "device log dropped");
                break;
            }
        }
    }
    let _ = tokio::fs::remove_file(&spec.path).await;
    stored
}

/// Crash-report reads under way per iPhone, from the session's end until the read is over.
/// Cleanup lets them finish before it closes the lease's held capture (`ios_hold.rs`): that
/// re-enumerates the phone and cuts a read, and so would the next lease's capture.
pub static CRASH_READS: std::sync::LazyLock<Arc<crate::ios_usb::UsbGate>> =
    std::sync::LazyLock::new(Arc::default);

/// How long cleanup waits for a crash-report read: its settle (4 s) and an ordinary read of a
/// few seconds, with room; one still going then is left to its own retry.
pub const CRASH_READ_WAIT: Duration = Duration::from_secs(30);

/// Read the iPhone's crash reports of `from..=to` and upload each; never fails the session.
async fn upload_crash_reports(
    uploads: Arc<Uploads>,
    from: chrono::DateTime<chrono::Utc>,
    to: chrono::DateTime<chrono::Utc>,
    dir: &Path,
    udid: &str,
    session_id: &str,
    sink: Option<Arc<CrashSink>>,
) {
    use crate::crash_reports;
    // A crash in the session's last moments is written (and flushed by the phone) a few seconds
    // late; this runs on a task of its own, so waiting costs the session nothing.
    tokio::time::sleep(crash_reports::SETTLE).await;
    // The end of a recorded session's capture re-enumerates the iPhone about now, and the crash
    // report service of the old usbmuxd id answers "bad device" (`ios_usb.rs`).
    crate::ios_usb::wait_settled(udid).await;
    let mut retried = false;
    let reports = loop {
        let mut folder = crash_reports::UsbFolder::new(udid);
        match timeout(
            crash_reports::COLLECT_TIMEOUT,
            crash_reports::collect(&mut folder, from, to),
        )
        .await
        {
            Ok(Ok(reports)) => break reports,
            // A read already under way when the next lease's capture re-enumerated the phone is
            // cut ("bad device"); once that has settled, a fresh connection to the new id works.
            Ok(Err(e)) if !retried && crash_reports::cut_by_re_enumeration(&e) => {
                debug!(device = udid, session = session_id, error = %e, "crash reports cut; reading again");
                retried = true;
                crate::ios_usb::wait_settled(udid).await;
            }
            Ok(Err(e)) => {
                warn!(device = udid, session = session_id, error = %e, "crash reports not read");
                return;
            }
            Err(_) => {
                warn!(
                    device = udid,
                    session = session_id,
                    "crash reports timed out"
                );
                return;
            }
        }
    };
    if reports.is_empty() {
        return;
    }
    info!(
        device = udid,
        session = session_id,
        count = reports.len(),
        "crash reports from the session"
    );
    match crash_reports::specs(&reports, dir, session_id, udid) {
        Ok(specs) => {
            // `specs` answers one spec per report, in order.
            for (report, spec) in reports.iter().zip(specs) {
                let name = spec.name.clone();
                let stored = upload_patiently(uploads.clone(), spec).await;
                if let Some(sink) = &sink {
                    sink.report_ios(report, name.filter(|_| stored));
                }
            }
        }
        Err(e) => warn!(device = udid, error = %e, "crash reports not spooled"),
    }
}

/// The default limit of the Appium log kept for one session (`XENON_APPIUM_LOG_MAX_BYTES`).
const DEFAULT_APPIUM_LOG_MAX_BYTES: u64 = 16 * 1024 * 1024;

/// A session's Appium server log: what the Appium process wrote, redacted and uploaded as a
/// `device_log` artifact named `appium-server.log` once Appium has stopped.
pub struct AppiumLog {
    path: PathBuf,
    udid: String,
    session_id: String,
    tunnel_id: String,
}

impl AppiumLog {
    pub fn new(path: &Path, udid: &str, session_id: &str, tunnel_id: &str) -> Self {
        AppiumLog {
            path: path.to_path_buf(),
            udid: udid.to_string(),
            session_id: session_id.to_string(),
            tunnel_id: tunnel_id.to_string(),
        }
    }

    /// Read the tail of the log, mask it and upload it on a task of its own. Call after Appium
    /// has stopped, so the file is complete; never fails the session.
    pub async fn finish(self, uploads: Arc<Uploads>) {
        let max = std::env::var("XENON_APPIUM_LOG_MAX_BYTES")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .filter(|n| *n > 0)
            .unwrap_or(DEFAULT_APPIUM_LOG_MAX_BYTES);
        let raw = match read_tail(&self.path, max).await {
            Ok(raw) => raw,
            Err(e) => {
                warn!(device = self.udid, error = %e, "Appium log not read");
                return;
            }
        };
        if raw.trim().is_empty() {
            return;
        }
        let out = std::env::temp_dir().join(format!(
            "xenon-appium-redacted-{}.log",
            safe(&self.tunnel_id)
        ));
        let text = format!(
            "# Appium server log of this session. Typed text, page sources and credentials are masked.\n{}",
            redact_appium_log(&raw)
        );
        if let Err(e) = tokio::fs::write(&out, text).await {
            warn!(device = self.udid, error = %e, "could not write the Appium log");
            return;
        }
        let spec = UploadSpec {
            request_id: format!("appium-log:{}", self.tunnel_id),
            device_udid: self.udid.clone(),
            session_id: Some(self.session_id.clone()),
            kind: ArtifactKind::DeviceLog,
            content_type: "text/plain; charset=utf-8".into(),
            name: Some("appium-server.log".into()),
            path: out,
            media_started_at: None,
        };
        tokio::spawn(upload_patiently(uploads, spec).in_current_span());
    }
}

/// The last `max` bytes of a file as text, from the start of a line when it was cut.
async fn read_tail(path: &Path, max: u64) -> Result<String> {
    use tokio::io::AsyncSeekExt;
    let mut file = tokio::fs::File::open(path).await?;
    let len = file.metadata().await?.len();
    let from = len.saturating_sub(max);
    file.seek(std::io::SeekFrom::Start(from)).await?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).await?;
    let text = String::from_utf8_lossy(&bytes).into_owned();
    if from == 0 {
        return Ok(text);
    }
    // A tail starts mid-line: drop the part line (or, with no newline at all, keep what there is).
    Ok(match text.find('\n') {
        Some(i) => text[i + 1..].to_string(),
        None => text,
    })
}

/// Words in a JSON key or a `key=value` that mark the value as a secret.
const SECRET_WORDS: [&str; 9] = [
    "password",
    "passwd",
    "pwd",
    "secret",
    "token",
    "apikey",
    "api_key",
    "authorization",
    "credential",
];

/// Requests whose body can hold what a person typed or a script's arguments.
const BODY_HIDDEN_PATHS: [&str; 10] = [
    "/value",
    "/keys",
    "/replace_value",
    "/actions",
    "/execute/",
    "/alert/text",
    "/clipboard",
    "/set_value",
    // The drivers' own clipboard calls, which `/clipboard` does not match.
    "/set_clipboard",
    "/setPasteboard",
];

/// Appium driver commands whose arguments are typed text or a script.
const ARGS_HIDDEN: [&str; 10] = [
    "setValue",
    "setValueImmediate",
    "replaceValue",
    "keys",
    "performActions",
    "execute",
    "executeMobile",
    "setClipboard",
    "setAlertText",
    "mobileType",
];

/// Appium driver commands whose answer is what is on the screen: its page, a field's text.
const RESULT_HIDDEN: [&str; 7] = [
    "getPageSource",
    "getText",
    "getAttribute",
    "getProperty",
    "getClipboard",
    "getAlertText",
    "mobileGetClipboard",
];

/// Appium's server log with what a test typed, what is on the screen and any credential masked.
/// It keeps every line, so the order of what happened stays; only the sensitive part of a line is
/// replaced. Works line by line, remembering only what the lines that follow need: a typing
/// request's body, a proxied read's reply, and that a script is running.
pub fn redact_appium_log(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut hiding_body = false;
    // Set by a proxied read of the screen, until its reply line has been masked.
    let mut hiding_reply = false;
    // A driver logs the replies its on-device server gives a `mobile:` script on paths of its
    // own, so every reply is masked while a script runs. They are counted: a client may send a
    // second before the first has answered.
    let mut scripts = 0u32;
    for raw in text.lines() {
        // Appium colours its lines; the colour codes would split every pattern below.
        let plain = strip_ansi(raw);
        let line = plain.as_str();
        // Noted before the body mask below: a proxied script or clipboard read has a body too.
        if let Some(hide) = proxied_read_hides_reply(line) {
            hiding_reply = hide;
        }
        if line.contains("Calling AppiumDriver.execute") {
            scripts += 1;
        } else if line.contains("Responding to client with driver.execute")
            || is_failed_script_response(line)
        {
            scripts = scripts.saturating_sub(1);
        }
        // Appium 3 prints a request's body on the request's own line, and a proxied request's
        // after `with body:`.
        if let Some(masked) = mask_inline_body(line) {
            hiding_body = false;
            out.push_str(&masked);
            out.push('\n');
            continue;
        }
        let request = line.contains("[HTTP] -->");
        let response = line.contains("[HTTP] <--");
        if request || response {
            // A command's HTTP response follows its reply, so a reply that was never logged must
            // not leave the flag set for the next command.
            hiding_reply = false;
            hiding_body = request && BODY_HIDDEN_PATHS.iter().any(|p| line.contains(p));
            out.push_str(&mask_secrets(line));
        } else if hiding_body && line.trim_start().starts_with("[HTTP] ") {
            out.push_str("[HTTP] [request body hidden: it may hold typed text]");
        } else {
            hiding_body = false;
            let reply = (hiding_reply || scripts > 0).then(|| mask_proxied_reply(line));
            if let Some(masked) = reply.flatten() {
                hiding_reply = false;
                out.push_str(&masked);
            } else {
                out.push_str(&mask_secrets(&mask_command(line)));
            }
        }
        out.push('\n');
    }
    out
}

/// Paths of a driver's own on-device server whose reply is what is on the screen: its page, a
/// field's text or attribute, a screenshot, the clipboard, an alert's text, a script's result.
const REPLY_HIDDEN_ENDS: [&str; 8] = [
    "/source",
    "/text",
    "/screenshot",
    "/clipboard",
    "/alert/text",
    "/execute/sync",
    "/get_clipboard",
    "/getPasteboard",
];

/// The HTTP response of a script that failed, which has no result line to end it.
fn is_failed_script_response(line: &str) -> bool {
    line.contains("[HTTP] <--")
        && line.contains("/execute/")
        && !line.contains("/execute/sync 200 ")
        && !line.contains("/execute/async 200 ")
}

/// For a `Proxying [GET /path] to ...` line: whether the reply that follows must be masked. `None`
/// for any other line. UiAutomator2 logs the on-device server's reply itself, apart from the
/// `Responding to client` line `mask_command` already handles, and it can hold a typed value.
fn proxied_read_hides_reply(line: &str) -> Option<bool> {
    let at = line.find("Proxying [")? + "Proxying [".len();
    let call = line[at..].split(']').next()?;
    // WebDriverAgent's page source carries a query (`/source?format=xml&...`).
    let path = call.split_once(' ')?.1.split('?').next()?;
    Some(
        REPLY_HIDDEN_ENDS.iter().any(|end| path.ends_with(end))
            || path.contains("/attribute/")
            || path.contains("/property/"),
    )
}

/// A `Got response with status N: {...}` line with the reply cut off; `None` for any other line.
fn mask_proxied_reply(line: &str) -> Option<String> {
    let at = line.find("Got response with status")?;
    let colon = line[at..].find(": ").map(|i| at + i + 2)?;
    Some(format!(
        "{}[reply hidden: it may hold what is on the screen]",
        &line[..colon]
    ))
}

/// `text` without terminal colour codes (`ESC [ ... m`).
fn strip_ansi(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' && chars.peek() == Some(&'[') {
            chars.next();
            for n in chars.by_ref() {
                if n.is_ascii_alphabetic() {
                    break;
                }
            }
        } else {
            out.push(c);
        }
    }
    out
}

/// A request line, or a proxied request, whose body may hold typed text: the body is cut off.
fn mask_inline_body(line: &str) -> Option<String> {
    // A result can hold anything, a request's path and `-->` included: `mask_command` reads it.
    if line.contains("Responding to client with driver.") {
        return None;
    }
    let at = BODY_HIDDEN_PATHS
        .iter()
        .filter_map(|p| line.find(p))
        .min()?;
    if let Some(i) = line.find("with body:") {
        return Some(format!("{}with body: [hidden]", &line[..i]));
    }
    if line.contains("-->") {
        let body = line[at..].find(['{', '[']).map(|i| at + i)?;
        return Some(format!(
            "{}[body hidden: it may hold typed text]",
            &line[..body]
        ));
    }
    None
}

/// A driver command's arguments or result, when they are typed text or the screen's content.
fn mask_command(line: &str) -> String {
    if let Some(at) = line.find("Calling AppiumDriver.") {
        let rest = &line[at + "Calling AppiumDriver.".len()..];
        let name = rest.split('(').next().unwrap_or("");
        if ARGS_HIDDEN.contains(&name) {
            if let Some(args) = line.find("with args:") {
                return format!("{}with args: [hidden]", &line[..args]);
            }
        }
    }
    if let Some(at) = line.find("Responding to client with driver.") {
        let rest = &line[at + "Responding to client with driver.".len()..];
        let name = rest.split('(').next().unwrap_or("");
        if let Some(result) = line.find("result:") {
            // A script can return anything the screen or the device holds. Only an answer that
            // cannot carry text is kept.
            let script = name.starts_with("execute")
                && !is_simple_value(line[result + "result:".len()..].trim());
            if script || RESULT_HIDDEN.contains(&name) {
                return format!("{}result: [hidden]", &line[..result]);
            }
        }
    }
    line.to_string()
}

/// `true`, `false`, `null` or a plain number (`-3`, `2.5`), and nothing else.
fn is_simple_value(value: &str) -> bool {
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    let number = value.strip_prefix('-').unwrap_or(value);
    matches!(value, "true" | "false" | "null")
        || match number.split_once('.') {
            Some((whole, part)) => digits(whole) && digits(part),
            None => digits(number),
        }
}

fn is_token_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '~' | '+' | '/' | '=')
}

/// Credentials anywhere on a line: `"password":"x"` pairs, `password=x`, bearer and basic
/// credentials, and the lab's own keys and tokens.
fn mask_secrets(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let chars: Vec<char> = line.chars().collect();
    let lower: Vec<char> = line.to_lowercase().chars().collect();
    // `to_lowercase` can change a character's length; positions only line up when it did not.
    let aligned = lower.len() == chars.len();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        // "key":"value" with a secret word in the key.
        if c == '"' {
            if let Some(end) = chars[i + 1..].iter().position(|x| *x == '"') {
                let key_end = i + 1 + end;
                let key: String = chars[i + 1..key_end]
                    .iter()
                    .collect::<String>()
                    .to_lowercase();
                let is_secret = SECRET_WORDS.iter().any(|w| key.contains(w));
                let mut j = key_end + 1;
                while j < chars.len() && chars[j] == ' ' {
                    j += 1;
                }
                if is_secret && j < chars.len() && chars[j] == ':' {
                    j += 1;
                    while j < chars.len() && chars[j] == ' ' {
                        j += 1;
                    }
                    if j < chars.len() && chars[j] == '"' {
                        // Up to the closing quote, honouring \" inside the value.
                        let mut k = j + 1;
                        while k < chars.len() && chars[k] != '"' {
                            k += if chars[k] == '\\' { 2 } else { 1 };
                        }
                        out.extend(&chars[i..j]);
                        out.push_str("\"[secret]\"");
                        i = (k + 1).min(chars.len());
                        continue;
                    }
                }
            }
        }
        // password=value, token: value
        if aligned && (i == 0 || !is_token_char(chars[i - 1])) {
            if let Some(word) = SECRET_WORDS
                .iter()
                .find(|w| lower[i..].iter().take(w.len()).collect::<String>() == **w)
            {
                let mut j = i + word.len();
                // The rest of the key (`password_confirm`), then `=` or `:`.
                while j < chars.len() && is_token_char(chars[j]) && chars[j] != '=' {
                    j += 1;
                }
                if j < chars.len() && (chars[j] == '=' || chars[j] == ':') {
                    j += 1;
                    while j < chars.len() && chars[j] == ' ' {
                        j += 1;
                    }
                    let start = j;
                    while j < chars.len()
                        && !chars[j].is_whitespace()
                        && !matches!(chars[j], ',' | ';' | '&' | '"' | '\'')
                    {
                        j += 1;
                    }
                    // `Authorization: Bearer abc`: the scheme is no secret, what follows it is.
                    let scheme: String = chars[start..j].iter().collect::<String>().to_lowercase();
                    if matches!(scheme.as_str(), "bearer" | "basic") {
                        while j < chars.len() && chars[j] == ' ' {
                            j += 1;
                        }
                        while j < chars.len() && is_token_char(chars[j]) {
                            j += 1;
                        }
                    }
                    if j > start {
                        // The key, its separator and any spaces stay; the value goes.
                        out.extend(&chars[i..start]);
                        out.push_str("[secret]");
                        i = j;
                        continue;
                    }
                }
            }
        }
        // Bearer and basic credentials.
        if aligned
            && (i == 0 || !is_token_char(chars[i - 1]))
            && (lower[i..].starts_with(&['b', 'e', 'a', 'r', 'e', 'r', ' '])
                || lower[i..].starts_with(&['b', 'a', 's', 'i', 'c', ' ']))
        {
            let word_len = if lower[i] == 'b' && lower[i + 1] == 'e' {
                7
            } else {
                6
            };
            let mut j = i + word_len;
            let start = j;
            while j < chars.len() && is_token_char(chars[j]) {
                j += 1;
            }
            if j - start >= 8 {
                out.extend(&chars[i..start]);
                out.push_str("[secret]");
                i = j;
                continue;
            }
        }
        // The lab's own keys and tokens.
        if (i == 0 || !is_token_char(chars[i - 1])) && (c == 'x') {
            let mut j = i;
            while j < chars.len() && is_token_char(chars[j]) {
                j += 1;
            }
            let word: String = chars[i..j].iter().collect();
            let lab = ["xk_", "xk.", "xne_", "xne.", "xwd1.", "xwd1_"]
                .iter()
                .any(|p| word.starts_with(p));
            if lab && word.len() >= 12 {
                out.push_str("[secret]");
                i = j;
                continue;
            }
        }
        out.push(c);
        i += 1;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn collects_only_for_a_named_session_and_as_asked() {
        let params = |v: Value| v.as_object().unwrap().clone();
        assert_eq!(
            EvidenceRequest::from_params(&params(json!({ "tunnel_id": "t" }))),
            None
        );
        assert_eq!(
            EvidenceRequest::from_params(&params(json!({ "session_id": "s" }))),
            Some(EvidenceRequest {
                session_id: "s".into(),
                failure_screenshots: true,
                device_logs: true,
                debug_log: false,
                crashes: false,
            })
        );
        let off = EvidenceRequest::from_params(&params(
            json!({ "session_id": "s", "evidence": { "device_logs": false } }),
        ))
        .unwrap();
        assert!(off.failure_screenshots && !off.device_logs);
    }

    #[test]
    fn reports_crashes_only_when_the_hub_asks() {
        let params = |v: Value| v.as_object().unwrap().clone();
        let absent = EvidenceRequest::from_params(&params(json!({ "session_id": "s" }))).unwrap();
        assert!(!absent.crashes);
        let off = EvidenceRequest::from_params(&params(
            json!({ "session_id": "s", "evidence": { "crashes": false } }),
        ))
        .unwrap();
        assert!(!off.crashes);
        let on = EvidenceRequest::from_params(&params(
            json!({ "session_id": "s", "evidence": { "crashes": true } }),
        ))
        .unwrap();
        assert!(on.crashes && on.device_logs);
    }

    fn crash_outbox() -> (Arc<Uploads>, tokio::sync::mpsc::Receiver<xenon_proto::Body>) {
        let uploads = Arc::new(Uploads::new().unwrap());
        // Above the cap, so a full queue never stands in for the limit.
        let (tx, rx) = tokio::sync::mpsc::channel(256);
        uploads.attach(tx);
        (uploads, rx)
    }

    fn crashes_sent(
        rx: &mut tokio::sync::mpsc::Receiver<xenon_proto::Body>,
    ) -> Vec<xenon_proto::SessionCrash> {
        let mut out = vec![];
        while let Ok(body) = rx.try_recv() {
            if let xenon_proto::Body::SessionCrash(c) = body {
                out.push(c);
            }
        }
        out
    }

    const LC: &str = "2026-12-02 10:15:03.123 +0000";

    fn logcat_crash(pid: u32) -> String {
        format!(
            "{LC} {pid:5} {pid:5} E AndroidRuntime: FATAL EXCEPTION: main\n\
             {LC} {pid:5} {pid:5} E AndroidRuntime: Process: com.example.app, PID: {pid}\n\
             {LC} {pid:5} {pid:5} E AndroidRuntime: java.lang.IllegalStateException: boom\n\
             {LC} {pid:5} {pid:5} E AndroidRuntime: \tat com.example.app.Main.onCreate(Main.java:12)\n"
        )
    }

    /// Hands out its chunks one read at a time, as a pipe from adb may.
    struct Chunks(std::collections::VecDeque<Vec<u8>>);

    impl tokio::io::AsyncRead for Chunks {
        fn poll_read(
            mut self: std::pin::Pin<&mut Self>,
            _: &mut std::task::Context<'_>,
            buf: &mut tokio::io::ReadBuf<'_>,
        ) -> std::task::Poll<std::io::Result<()>> {
            if let Some(chunk) = self.0.pop_front() {
                buf.put_slice(&chunk);
            }
            std::task::Poll::Ready(Ok(()))
        }
    }

    #[tokio::test]
    async fn a_crash_split_across_reads_is_still_seen_and_the_log_is_unchanged() {
        let (uploads, mut rx) = crash_outbox();
        let sink = CrashSink::new("sess-1", uploads);
        let text = logcat_crash(4242);
        // Cut inside the `FATAL EXCEPTION` line and inside the `Process:` line.
        let bytes = text.as_bytes();
        let cuts = [0, 60, 75, 140, bytes.len()];
        let chunks = cuts
            .windows(2)
            .map(|w| bytes[w[0]..w[1]].to_vec())
            .collect();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("log.txt");
        let tee = CrashTee::new(sink.clone(), || 1_000);
        spool(Chunks(chunks), path.clone(), 1 << 20, Some(tee))
            .await
            .unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), text);
        let sent = crashes_sent(&mut rx);
        assert_eq!(sent.len(), 1, "{sent:?}");
        assert_eq!(sent[0].session_id, "sess-1");
        assert_eq!(sent[0].process, "com.example.app");
        assert_eq!(sent[0].pid, Some(4242));
        assert_eq!(sent[0].kind, xenon_proto::CrashKind::Crash);
        assert_eq!(sent[0].source, xenon_proto::CrashSource::Logcat);
        assert_eq!(sent[0].artifact, None);
        assert!(sent[0].summary.starts_with("FATAL EXCEPTION"));
    }

    /// Like [`Chunks`], but waits `gap` (tokio time) before handing out chunk `at`.
    struct GappedChunks {
        chunks: std::collections::VecDeque<Vec<u8>>,
        served: usize,
        at: usize,
        gap: Option<std::pin::Pin<Box<tokio::time::Sleep>>>,
        waited: bool,
    }

    impl tokio::io::AsyncRead for GappedChunks {
        fn poll_read(
            mut self: std::pin::Pin<&mut Self>,
            cx: &mut std::task::Context<'_>,
            buf: &mut tokio::io::ReadBuf<'_>,
        ) -> std::task::Poll<std::io::Result<()>> {
            if self.served == self.at && !self.waited {
                let gap = self
                    .gap
                    .get_or_insert_with(|| Box::pin(tokio::time::sleep(TEE_TICK * 3 / 2)));
                std::task::ready!(std::future::Future::poll(gap.as_mut(), cx));
                self.waited = true;
            }
            if let Some(chunk) = self.chunks.pop_front() {
                buf.put_slice(&chunk);
                self.served += 1;
            }
            std::task::Poll::Ready(Ok(()))
        }
    }

    /// The tick between the `FATAL EXCEPTION` line and a `Process:` line still being read must
    /// judge idleness on the scanner's clock: on another one (the wall clock against this fixed
    /// one) it closed the crash early with no process, which the test above hit by chance.
    #[tokio::test(start_paused = true)]
    async fn a_tick_while_the_process_line_is_still_arriving_does_not_close_the_crash() {
        let (uploads, mut rx) = crash_outbox();
        let sink = CrashSink::new("sess-1", uploads);
        let text = logcat_crash(4242);
        let bytes = text.as_bytes();
        let fatal_end = text.find('\n').unwrap() + 1;
        // The first line whole, then half of the `Process:` line, a pause of more than a tick,
        // then the rest.
        let cuts = [0, fatal_end, fatal_end + 40, bytes.len()];
        let chunks = cuts
            .windows(2)
            .map(|w| bytes[w[0]..w[1]].to_vec())
            .collect();
        let reader = GappedChunks {
            chunks,
            served: 0,
            at: 2,
            gap: None,
            waited: false,
        };
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("log.txt");
        let tee = CrashTee::new(sink.clone(), || 1_000);
        spool(reader, path.clone(), 1 << 20, Some(tee))
            .await
            .unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), text);
        let sent = crashes_sent(&mut rx);
        assert_eq!(sent.len(), 1, "{sent:?}");
        assert_eq!(sent[0].process, "com.example.app");
        assert_eq!(sent[0].pid, Some(4242));
    }

    /// Panics on its `panic_on`th feed (or at finish), counting the calls it got.
    struct PanickyTee {
        feeds: Arc<std::sync::atomic::AtomicUsize>,
        finished: Arc<std::sync::atomic::AtomicBool>,
        panic_on: usize,
    }

    impl LogTee for PanickyTee {
        fn feed(&mut self, _: &[u8]) {
            let n = self.feeds.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
            if n == self.panic_on {
                panic!("scanner bug");
            }
        }
        fn tick(&mut self, _: u64) {}
        fn finish(self) {
            self.finished
                .store(true, std::sync::atomic::Ordering::SeqCst);
            if self.panic_on == 0 {
                panic!("scanner bug at finish");
            }
        }
    }

    #[tokio::test]
    async fn a_panicking_crash_scanner_never_loses_the_device_log() {
        for panic_on in [0, 2] {
            let feeds = Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let finished = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let tee = PanickyTee {
                feeds: feeds.clone(),
                finished: finished.clone(),
                panic_on,
            };
            let text: String = (0..5).map(logcat_crash).collect();
            let chunks = text
                .as_bytes()
                .chunks(100)
                .map(|c| c.to_vec())
                .collect::<std::collections::VecDeque<_>>();
            let reads = chunks.len();
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("log.txt");
            spool(Chunks(chunks), path.clone(), 1 << 20, Some(tee))
                .await
                .unwrap();
            assert_eq!(std::fs::read_to_string(&path).unwrap(), text);
            let finished = finished.load(std::sync::atomic::Ordering::SeqCst);
            let feeds = feeds.load(std::sync::atomic::Ordering::SeqCst);
            if panic_on == 0 {
                // Fed every read, then panicked at the end.
                assert_eq!(feeds, reads);
                assert!(finished);
            } else {
                // Dropped at its panic: never fed or finished again.
                assert_eq!(feeds, 2);
                assert!(!finished);
            }
        }
    }

    #[test]
    fn invalid_utf8_and_an_endless_line_do_not_stop_the_scan() {
        let (uploads, mut rx) = crash_outbox();
        let mut tee = CrashTee::new(CrashSink::new("s", uploads), || 1_000);
        tee.feed(b"\xff\xfe garbage\n");
        tee.feed(&vec![b'x'; MAX_PARTIAL_LINE * 3]);
        tee.feed(b"still the long line\n");
        tee.feed(logcat_crash(7).as_bytes());
        tee.finish();
        let sent = crashes_sent(&mut rx);
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].pid, Some(7));
    }

    #[test]
    fn an_idle_crash_is_sent_on_a_tick_before_the_capture_ends() {
        let (uploads, mut rx) = crash_outbox();
        let mut tee = CrashTee::new(CrashSink::new("s", uploads), || 1_000);
        tee.feed(logcat_crash(9).as_bytes());
        tee.tick(1_500);
        assert!(crashes_sent(&mut rx).is_empty());
        tee.tick(3_100);
        assert_eq!(crashes_sent(&mut rx).len(), 1);
        tee.finish();
        assert!(crashes_sent(&mut rx).is_empty());
    }

    #[test]
    fn a_crash_loop_stops_at_fifty_for_logcat_and_crash_reports_together() {
        let (uploads, mut rx) = crash_outbox();
        let sink = CrashSink::new("s", uploads);
        let mut tee = CrashTee::new(sink.clone(), || 1_000);
        for pid in 1..=45 {
            tee.feed(logcat_crash(pid).as_bytes());
        }
        tee.finish();
        let report = crate::crash_reports::Report {
            name: "Shop-2026-12-02-005759.ips".into(),
            at: chrono::Utc::now(),
            bytes: b"{\"bug_type\":\"309\"}\n{}".to_vec(),
        };
        for _ in 0..10 {
            sink.report_ios(&report, Some("Shop-2026-12-02-005759.ips".into()));
        }
        let sent = crashes_sent(&mut rx);
        assert_eq!(sent.len(), MAX_CRASHES as usize);
        assert_eq!(
            sent.iter()
                .filter(|c| c.source == xenon_proto::CrashSource::IosCrashReport)
                .count(),
            5
        );
    }

    #[test]
    fn an_iphone_report_is_sent_with_the_name_it_was_stored_under() {
        let (uploads, mut rx) = crash_outbox();
        let sink = CrashSink::new("sess-9", uploads);
        let bytes = concat!(
            r#"{"app_name":"Shop","bug_type":"309","timestamp":"2026-12-02 00:57:59.00 +0000"}"#,
            "\n",
            r#"{"termination":{"code":2343432205}}"#
        );
        let report = crate::crash_reports::Report {
            name: "Shop-2026-12-02-005759.ips".into(),
            at: crate::crash_reports::header_time(bytes.as_bytes()).unwrap(),
            bytes: bytes.as_bytes().to_vec(),
        };
        sink.report_ios(&report, Some("Shop-2026-12-02-005759.ips".into()));
        sink.report_ios(&report, None);
        let sent = crashes_sent(&mut rx);
        assert_eq!(sent.len(), 2);
        assert_eq!(sent[0].session_id, "sess-9");
        assert_eq!(sent[0].kind, xenon_proto::CrashKind::Anr);
        assert_eq!(sent[0].process, "Shop");
        assert_eq!(sent[0].source, xenon_proto::CrashSource::IosCrashReport);
        assert_eq!(
            sent[0].artifact.as_deref(),
            Some("Shop-2026-12-02-005759.ips")
        );
        assert_eq!(sent[1].artifact, None);
    }

    #[test]
    fn only_an_iphones_crash_reports_are_reported_as_crashes() {
        let (uploads, mut rx) = crash_outbox();
        let sink = CrashSink::new("s", uploads);
        let report = |name: &str, bytes: &str| crate::crash_reports::Report {
            name: name.into(),
            at: chrono::Utc::now(),
            bytes: bytes.as_bytes().to_vec(),
        };
        let cases = [
            // A crash, and the older crash type.
            (
                "Shop-1.ips",
                "{\"bug_type\":\"309\",\"app_name\":\"Shop\"}\n{}",
                true,
            ),
            ("Old-1.ips", "{\"bug_type\":109}\n{}", true),
            // A spindump, and a jetsam (memory) report: stored, never a crash.
            (
                "XCTestTesting.2026-12-02-10:10:00.spindump.ips",
                "{\"bug_type\":\"288\"}\n{}",
                false,
            ),
            (
                "JetsamEvent-2026-12-02-101000.ips",
                "{\"bug_type\":\"298\"}\n{}",
                false,
            ),
            // No readable header: a crash only when it is an .ips whose body looks like one.
            (
                "Shop-2.ips",
                "not json\n{\"exception\":{\"type\":\"EXC_CRASH\"}}",
                true,
            ),
            (
                "Shop-3.ips",
                "not json\n{\"termination\":{\"code\":5}}",
                true,
            ),
            ("Shop-4.ips", "not json\n{\"procName\":\"Shop\"}", false),
            (
                "Shop-5.txt",
                "not json\n{\"exception\":{\"type\":\"EXC_CRASH\"}}",
                false,
            ),
            ("spindump.txt", "spindump", false),
        ];
        for (name, bytes, _) in &cases {
            sink.report_ios(&report(name, bytes), None);
        }
        let sent: Vec<String> = crashes_sent(&mut rx)
            .into_iter()
            .map(|c| c.summary)
            .collect();
        let wanted = cases.iter().filter(|c| c.2).count();
        assert_eq!(sent.len(), wanted, "{sent:?}");
        // Reports that are not crashes do not use up the session's limit.
        for _ in 0..MAX_CRASHES {
            sink.report_ios(&report("Shop-1.ips", "{\"bug_type\":\"309\"}\n{}"), None);
        }
        assert_eq!(crashes_sent(&mut rx).len(), MAX_CRASHES as usize - wanted);
    }

    #[test]
    fn a_detection_is_made_to_fit_the_message() {
        let (uploads, mut rx) = crash_outbox();
        let sink = CrashSink::new("s", uploads);
        sink.report(
            crate::crash_watch::Detected {
                kind: xenon_proto::CrashKind::Crash,
                process: String::new(),
                pid: None,
                at: 1,
                summary: "x".into(),
            },
            xenon_proto::CrashSource::Logcat,
            None,
        );
        sink.report(
            crate::crash_watch::Detected {
                kind: xenon_proto::CrashKind::Crash,
                process: "é".repeat(300),
                pid: None,
                at: 1,
                summary: format!("{}\n{}", "a".repeat(8000), "b".repeat(500)),
            },
            xenon_proto::CrashSource::Logcat,
            None,
        );
        let sent = crashes_sent(&mut rx);
        assert_eq!(sent[0].process, "unknown");
        assert!(sent[1].process.len() <= 256 && sent[1].process.starts_with('é'));
        assert_eq!(sent[1].summary, "a".repeat(8000));
    }

    #[test]
    fn with_the_hub_away_a_crash_is_dropped_quietly() {
        let uploads = Arc::new(Uploads::new().unwrap());
        let sink = CrashSink::new("s", uploads.clone());
        let seen = |sink: &CrashSink| sink.seen.load(std::sync::atomic::Ordering::Relaxed);
        // Never connected.
        let mut tee = CrashTee::new(sink.clone(), || 1_000);
        tee.feed(logcat_crash(3).as_bytes());
        tee.finish();
        assert_eq!(seen(&sink), 1, "seen, and counted against the limit");
        // Connected, but the connection's reader is gone: the send fails, and nothing waits.
        let (tx, rx) = tokio::sync::mpsc::channel(8);
        uploads.attach(tx);
        drop(rx);
        let probe = xenon_proto::Body::SessionCrash(xenon_proto::SessionCrash {
            session_id: "s".into(),
            kind: xenon_proto::CrashKind::Crash,
            process: "p".into(),
            pid: None,
            at: 0,
            summary: String::new(),
            source: xenon_proto::CrashSource::Logcat,
            artifact: None,
        });
        assert!(!uploads.send(probe), "the send reports it was not sent");
        let mut tee = CrashTee::new(sink.clone(), || 1_000);
        tee.feed(logcat_crash(4).as_bytes());
        tee.finish();
        assert_eq!(seen(&sink), 2);
        // A connection back: the next crash goes, the dropped ones are not replayed.
        let (uploads_tx, mut rx) = tokio::sync::mpsc::channel(8);
        uploads.attach(uploads_tx);
        let mut tee = CrashTee::new(sink.clone(), || 1_000);
        tee.feed(logcat_crash(5).as_bytes());
        tee.finish();
        let sent = crashes_sent(&mut rx);
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].pid, Some(5));
    }

    #[test]
    fn asks_for_appium_log_only_when_told() {
        let params = |v: Value| v.as_object().unwrap().clone();
        let off = EvidenceRequest::from_params(&params(json!({ "session_id": "s" }))).unwrap();
        assert!(!off.debug_log);
        let on = EvidenceRequest::from_params(&params(
            json!({ "session_id": "s", "evidence": { "debug_log": true } }),
        ))
        .unwrap();
        assert!(on.debug_log && on.failure_screenshots && on.device_logs);
    }

    const APPIUM: &str = "\
[Appium] Welcome to Appium v2.11.0
[HTTP] --> POST /session/abc/element/e1/value
[HTTP] {\"text\":\"hunter2\",\"value\":[\"h\",\"u\"]}
[W3C (abc)] Calling AppiumDriver.setValue() with args: [\"hunter2\",\"e1\",\"abc\"]
[W3C (abc)] Responding to client with driver.setValue() result: null
[HTTP] <-- POST /session/abc/element/e1/value 200 15 ms - 14
[HTTP] --> POST /session/abc/element
[HTTP] {\"using\":\"id\",\"value\":\"com.acme:id/pay\"}
[HTTP] <-- POST /session/abc/element 404 8 ms - 120
[W3C (abc)] Responding to client with driver.getPageSource() result: \"<hierarchy><node text='Card 4111'/></hierarchy>\"
[W3C (abc)] Responding to client with driver.getText() result: \"alice@example.com\"
";

    #[test]
    fn masks_what_a_test_typed_and_what_the_screen_shows() {
        let out = redact_appium_log(APPIUM);
        for leaked in ["hunter2", "Card 4111", "alice@example.com", "\"h\",\"u\""] {
            assert!(!out.contains(leaked), "{leaked} leaked:\n{out}");
        }
        // The order of what happened stays, and so does what is no secret.
        assert!(out.contains("[HTTP] --> POST /session/abc/element/e1/value"));
        assert!(out.contains("with args: [hidden]"));
        assert!(out.contains("[HTTP] <-- POST /session/abc/element 404"));
        // A find is not typing: its body, the locator, stays for debugging.
        assert!(out.contains("com.acme:id/pay"));
        assert_eq!(out.lines().count(), APPIUM.lines().count());
    }

    #[test]
    fn masks_typed_text_in_appium_3_lines_with_colours_and_inline_bodies() {
        let log = "\
\u{1b}[38;5;86m[HTTP]\u{1b}[0m \u{1b}[37m-->\u{1b}[39m \u{1b}[37mPOST\u{1b}[39m \u{1b}[37m/session/a/element/e1/value\u{1b}[39m {\"text\":\"hunter2-sentinel\"}
\u{1b}[38;5;86m[X]\u{1b}[0m Proxying [POST /element/e1/value] to [POST http://127.0.0.1:8200/session/s/element/e1/value] with body: {\"text\":\"hunter2-sentinel\",\"value\":[\"h\",\"u\"]}
\u{1b}[38;5;86m[HTTP]\u{1b}[0m \u{1b}[37m-->\u{1b}[39m \u{1b}[37mPOST\u{1b}[39m \u{1b}[37m/session/a/element\u{1b}[39m {\"using\":\"id\",\"value\":\"pay\"}
";
        let out = redact_appium_log(log);
        assert!(!out.contains("hunter2"), "leaked:\n{out}");
        assert!(!out.contains('\u{1b}'), "colour codes kept:\n{out}");
        assert!(out.contains("/session/a/element/e1/value"));
        // A find is not typing: its locator stays.
        assert!(out.contains("\"value\":\"pay\""));
        assert_eq!(out.lines().count(), 3);
    }

    #[test]
    fn masks_the_driver_reply_to_a_proxied_read_of_the_screen() {
        // Real UiAutomator2 lines: the driver logs the on-device server's reply itself, apart from
        // the `Responding to client` line that is already masked. The action effect check reads a
        // field's text back this way, so a typed value would otherwise sit here in the clear.
        let log = "\
[x][AndroidUiautomator2Driver@1] Proxying [GET /element/e1/attribute/text] to [GET http://127.0.0.1:8200/session/s/element/e1/attribute/text] with no body
[x][AndroidUiautomator2Driver@1] Got response with status 200: {\"sessionId\":\"s\",\"value\":\"hunter2-sentinel\"}
[x][AndroidUiautomator2Driver@1] Proxying [GET /session/a/source] to [GET http://127.0.0.1:8200/session/s/source] with no body
[x][AndroidUiautomator2Driver@1] Got response with status 200: {\"sessionId\":\"s\",\"value\":\"<node text='Card 4111'/>\"}
[x][AndroidUiautomator2Driver@1] Proxying [POST /element] to [POST http://127.0.0.1:8200/session/s/element] with body: {\"using\":\"id\",\"value\":\"pay\"}
[x][AndroidUiautomator2Driver@1] Got response with status 200: {\"sessionId\":\"s\",\"value\":{\"ELEMENT\":\"e2\"}}
";
        let out = redact_appium_log(log);
        for leaked in ["hunter2", "Card 4111"] {
            assert!(!out.contains(leaked), "{leaked} leaked:\n{out}");
        }
        // A find's reply is an element id, not the screen: it stays, and so does every line.
        assert!(out.contains("\"ELEMENT\":\"e2\""));
        assert!(out.contains("Got response with status 200: [reply hidden"));
        assert_eq!(out.lines().count(), log.lines().count());
    }

    #[test]
    fn masks_every_screen_read_and_a_missing_reply_hides_nothing_later() {
        let log = "\
[x][D@1] Proxying [GET /element/e1/property/value] to [GET http://h/session/s/element/e1/property/value] with no body
[x][D@1] Got response with status 200: {\"value\":\"prop-sentinel\"}
[x][D@1] Proxying [GET /screenshot] to [GET http://h/session/s/screenshot] with no body
[x][D@1] Got response with status 200: {\"value\":\"shot-sentinel\"}
[x][D@1] Proxying [GET /session/a/source] to [GET http://h/session/s/source] with no body
[x][HTTP] <-- GET /session/a/source 500 4 ms - 10
[x][D@1] Proxying [POST /element] to [POST http://h/session/s/element] with body: {\"using\":\"id\"}
[x][D@1] Got response with status 200: {\"value\":{\"ELEMENT\":\"e3\"}}
";
        let out = redact_appium_log(log);
        for leaked in ["prop-sentinel", "shot-sentinel"] {
            assert!(!out.contains(leaked), "{leaked} leaked:\n{out}");
        }
        // The read that failed logged no reply, so the next command's reply stays readable.
        assert!(out.contains("\"ELEMENT\":\"e3\""));
        assert_eq!(out.lines().count(), log.lines().count());
    }

    #[test]
    fn masks_a_screen_read_whose_path_has_a_query_string() {
        // A real XCUITest line: WebDriverAgent's page source is asked for with a query, and the
        // reply holds the screen's source.
        let log = "\
[x][XCUITestDriver@1] Proxying [GET /source?format=xml&scope=AppiumAUT] to [GET http://127.0.0.1:8100/session/s/source?format=xml&scope=AppiumAUT] with no body
[x][XCUITestDriver@1] Got response with status 200: {\"value\":\"<XCUIElementTypeTextField value='Card 4111'/>\"}
";
        let out = redact_appium_log(log);
        assert!(!out.contains("Card 4111"), "leaked:\n{out}");
        assert!(out.contains("Got response with status 200: [reply hidden"));
        // The request itself, query and all, stays for debugging.
        assert!(out.contains("Proxying [GET /source?format=xml&scope=AppiumAUT]"));
    }

    #[test]
    fn masks_the_reply_of_a_proxied_script_and_the_drivers_clipboard_calls() {
        // The proxied paths of XCUITest and UiAutomator2, several of them with a body.
        let log = "\
[x][D@1] Proxying [POST /execute/sync] to [POST http://h/session/s/execute/sync] with body: {\"script\":\"return 1\"}
[x][D@1] Got response with status 200: {\"value\":\"script-sentinel\"}
[x][D@1] Proxying [POST /wda/getPasteboard] to [POST http://h/session/s/wda/getPasteboard] with body: {\"contentType\":\"plaintext\"}
[x][D@1] Got response with status 200: {\"value\":\"ios-clip-sentinel\"}
[x][D@1] Proxying [POST /appium/device/get_clipboard] to [POST http://h/session/s/appium/device/get_clipboard] with body: {}
[x][D@1] Got response with status 200: {\"value\":\"android-clip-sentinel\"}
[x][D@1] Proxying [POST /wda/setPasteboard] to [POST http://h/session/s/wda/setPasteboard] with body: {\"content\":\"ios-set-sentinel\"}
[x][HTTP] --> POST /session/a/appium/device/set_clipboard {\"content\":\"android-set-sentinel\"}
";
        let out = redact_appium_log(log);
        for leaked in [
            "script-sentinel",
            "ios-clip-sentinel",
            "android-clip-sentinel",
            "ios-set-sentinel",
            "android-set-sentinel",
        ] {
            assert!(!out.contains(leaked), "{leaked} leaked:\n{out}");
        }
        assert_eq!(out.lines().count(), log.lines().count());
    }

    #[test]
    fn keeps_a_scripts_simple_result_and_hides_every_other_one() {
        let line = |name: &str, result: &str| {
            format!("[x][D@1] Responding to client with driver.{name}() result: {result}")
        };
        for kept in ["true", "false", "null", "0", "4", "-3", "2.5"] {
            let log = line("execute", kept);
            assert_eq!(redact_appium_log(&log).trim_end(), log);
        }
        for hidden in [
            // A web view's markup, which looks like a request line with a body.
            "\"secret <!-- /value --> [x]\"",
            "\"script-sentinel\"",
            "\"123\"",
            "\"true\"",
            "\"\"",
            "{}",
            "[]",
            "{\"value\":1}",
            "[1,2]",
            "1,2",
            "-",
            "1.",
            "2.5.1",
            "undefined",
        ] {
            for name in ["execute", "executeMobile", "executeAsync"] {
                assert_eq!(
                    redact_appium_log(&line(name, hidden)).trim_end(),
                    line(name, "[hidden]"),
                );
            }
        }
    }

    #[test]
    fn masks_the_replies_a_driver_logs_while_it_runs_a_script() {
        // The shape of real UiAutomator2 and XCUITest lines around `mobile:` scripts.
        let log = "\
[x][HTTP] --> POST /session/a/execute/sync {\"script\":\"mobile: deviceInfo\"}
[x][D@1] Calling AppiumDriver.execute() with args: [\"mobile: deviceInfo\",[]]
[x][D@1] Proxying [GET /appium/device/info] to [GET http://h/session/s/appium/device/info] with no body
[x][D@1] Got response with status 200: {\"value\":\"android-sentinel\"}
[x][HTTP] --> GET /session/a/orientation
[x][D@1] Proxying [GET /wda/activeAppInfo] to [GET http://h/session/s/wda/activeAppInfo] with no body
[x][D@1] Got response with status 200: {\"value\":\"ios-sentinel\"}
[x][D@1] Responding to client with driver.execute() result: true
[x][D@1] Proxying [GET /status] to [GET http://h/status] with no body
[x][D@1] Got response with status 200: {\"value\":\"after-the-result\"}
[x][D@1] Calling AppiumDriver.execute() with args: [\"mobile: nope\",[]]
[x][D@1] Encountered internal error running command: Error: nope
[x][HTTP] <-- POST /session/a/execute/sync 500 25 ms - 66
[x][D@1] Proxying [GET /status] to [GET http://h/status] with no body
[x][D@1] Got response with status 200: {\"value\":\"after-a-failure\"}
";
        let out = redact_appium_log(log);
        for leaked in ["android-sentinel", "ios-sentinel"] {
            assert!(!out.contains(leaked), "{leaked} leaked:\n{out}");
        }
        // The script's end, answered or failed, ends the masking.
        for kept in ["after-the-result", "after-a-failure", "result: true"] {
            assert!(out.contains(kept), "{kept} hidden:\n{out}");
        }
        assert_eq!(out.lines().count(), log.lines().count());
    }

    #[test]
    fn a_script_that_ends_does_not_unmask_another_still_running() {
        // A client may send a second script before the first has answered.
        let log = "\
[x][D@1] Calling AppiumDriver.execute() with args: [\"mobile: a\",[]]
[x][D@1] Calling AppiumDriver.execute() with args: [\"mobile: b\",[]]
[x][D@1] Responding to client with driver.execute() result: true
[x][HTTP] <-- POST /session/a/execute/sync 200 5 ms - 14
[x][D@1] Proxying [GET /wda/activeAppInfo] to [GET http://h/session/s/wda/activeAppInfo] with no body
[x][D@1] Got response with status 200: {\"value\":\"second-sentinel\"}
[x][D@1] Responding to client with driver.execute() result: true
[x][HTTP] <-- POST /session/a/execute/sync 200 9 ms - 14
[x][D@1] Proxying [GET /status] to [GET http://h/status] with no body
[x][D@1] Got response with status 200: {\"value\":\"after-both\"}
";
        let out = redact_appium_log(log);
        assert!(!out.contains("second-sentinel"), "{out}");
        assert!(out.contains("after-both"), "{out}");
    }

    #[test]
    fn masks_what_ios_automation_writes_into_the_system_log() {
        // Real lines from an iPhone's syslog after typing into a secure field.
        let log = "\
<XCSynthesizedEventRecord 'Type 'hunter2-a' display 0'>
 Type string 'hunter2-b'
Dec 8 00:03:35 testmanagerd[938] <Notice>: Typing 'hunter2-c'
Dec 8 00:03:36 testmanagerd[938] <Notice>: Waiting up to 75.0s for completion of Synthesize type text event for 'hunter2-d'.
Dec 8 00:03:37 testmanagerd[938] <Notice>: Typing 'hunter2-first
hunter2-second line
hunter2-last'
Dec 8 00:03:38 SpringBoard[1] <Notice>: Typing 'indicator shown'
Dec 8 00:03:39 app[2] <Notice>: it's a normal line
";
        let out = redact_device_log(log, true);
        assert!(!out.contains("hunter2"), "leaked:\n{out}");
        assert!(out.contains("testmanagerd[938] <Notice>: Typing '[hidden]'"));
        // Another process's own words stay, and so does every line.
        assert!(out.contains("indicator shown"));
        assert!(out.contains("it's a normal line"));
        assert_eq!(out.lines().count(), log.lines().count());
    }

    #[test]
    fn masks_the_cut_first_line_and_text_with_apostrophes_over_lines() {
        let cut = format!(
            "{TRUNCATION_NOTE} 9 bytes of this log were dropped; it starts mid-line]\n\
             ing 'hunter2-cut'\nDec 8 app[2] <Notice>: kept\n"
        );
        for ios in [true, false] {
            let out = redact_device_log(&cut, ios);
            assert!(!out.contains("hunter2"), "leaked:\n{out}");
            assert!(out.contains("kept"));
            assert_eq!(out.lines().count(), 3);
        }
        let typed = "Dec 8 testmanagerd[1] <Notice>: Typing 'hunter2-a\n\
                     O'Brien hunter2-b\nhunter2-c'\nafter\n";
        let out = redact_device_log(typed, true);
        assert!(!out.contains("hunter2"), "leaked:\n{out}");
        assert!(out.ends_with("after\n"));
    }

    #[test]
    fn masks_a_screen_read_the_android_server_writes_into_logcat() {
        let log = "\
2026-12-07 18:32:35.731 +0000 1 2 I appium : AppiumResponse: {\"sessionId\":\"s\",\"value\":\"hunter2-field\"}
2026-12-07 18:32:36.000 +0000 1 2 I appium : AppiumResponse: {\"sessionId\":\"s\",\"value\":{\"ELEMENT\":\"e7\"}}
2026-12-07 18:32:37.000 +0000 1 2 I MyApp : {\"value\":\"an app's own line\"}
";
        let out = redact_device_log(log, false);
        assert!(!out.contains("hunter2"), "leaked:\n{out}");
        assert!(out.contains("\"value\":\"[hidden]\"}"));
        assert!(out.contains("\"ELEMENT\":\"e7\""));
        assert!(out.contains("an app's own line"));
        assert_eq!(out.lines().count(), 3);
    }

    #[tokio::test]
    async fn a_device_log_is_masked_in_place_and_keeps_bytes_that_are_not_text() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("log.txt");
        let mut raw = b"I other : \xff\xfe kept\n".to_vec();
        raw.extend_from_slice(b"I appium : AppiumResponse: {\"value\":\"hunter2\"}\n");
        std::fs::write(&path, &raw).unwrap();
        mask_device_log_file(&path, false).await.unwrap();
        let masked = std::fs::read(&path).unwrap();
        assert!(!String::from_utf8_lossy(&masked).contains("hunter2"));
        assert!(masked.starts_with(b"I other : \xff\xfe kept\n"));
    }

    #[test]
    fn masks_credentials_wherever_they_appear() {
        let out = redact_appium_log(
            "[HTTP] {\"capabilities\":{\"appium:password\":\"s3cret!\",\"appium:app\":\"a.apk\"}}\n\
             curl -H 'Authorization: Bearer abcdefghijkl' url\n\
             login password=hunter2 token: tok-123456 ok\n\
             key xk_live.abcdefghijk and xne_abcdefghijklm\n",
        );
        for leaked in [
            "s3cret!",
            "abcdefghijkl",
            "hunter2",
            "tok-123456",
            "xk_live",
            "xne_abc",
        ] {
            assert!(!out.contains(leaked), "{leaked} leaked:\n{out}");
        }
        assert!(out.contains("\"appium:app\":\"a.apk\""));
        assert!(out.contains("login password=[secret]"));
        assert!(out.contains(" ok"));
    }

    #[test]
    fn does_not_mangle_a_log_without_secrets() {
        let log = "[Appium] Appium REST http interface listener started on http://127.0.0.1:4724\n\
                   [HTTP] <-- GET /status 200 3 ms - 120\n\
                   unicode \u{e9}\u{e8} and emoji \u{1f4f1} kept\n";
        assert_eq!(redact_appium_log(log), log);
    }

    #[tokio::test]
    async fn reads_the_tail_of_a_log_from_a_whole_line() {
        let path = std::env::temp_dir().join(format!("xenon-test-tail-{}.log", std::process::id()));
        tokio::fs::write(&path, "first line\nsecond line\nthird line\n")
            .await
            .unwrap();
        assert_eq!(
            read_tail(&path, 1_000).await.unwrap(),
            "first line\nsecond line\nthird line\n"
        );
        // 14 bytes from the end starts inside "second line": the part line goes.
        assert_eq!(read_tail(&path, 14).await.unwrap(), "third line\n");
        let _ = tokio::fs::remove_file(&path).await;
    }

    #[test]
    fn names_a_failure_screenshot_as_the_hubs_timeline_expects() {
        assert_eq!(failure_request_id("tn", 2), "failure:tn:2");
    }

    #[test]
    fn screenshots_only_real_failures() {
        assert!(wants_shot(
            "POST",
            "/session/a/element",
            404,
            r#"{"value":{"error":"no such element"}}"#
        ));
        assert!(!wants_shot("POST", "/session/a/element", 200, "{}"));
        assert!(!wants_shot("DELETE", "/session/a", 500, "{}"));
        assert!(!wants_shot("GET", "/session/a/screenshot", 500, "{}"));
        assert!(!wants_shot("POST", "/session", 500, "{}"));
        assert!(!wants_shot(
            "GET",
            "/session/a/source",
            404,
            r#"{"value":{"error":"invalid session id"}}"#
        ));
    }

    #[test]
    fn a_polling_wait_costs_one_screenshot_and_later_failures_still_get_theirs() {
        let shots = FailureShots::new(
            "d",
            "s",
            "t",
            Capture::Ios { wda_port: 1 },
            Arc::new(Uploads::new().unwrap()),
        );
        let t0 = Instant::now();
        let at = |ms: u64| t0 + Duration::from_millis(ms);
        let find = failure_signature(
            "POST",
            "/session/a/element",
            Some(r#"{"using":"id","value":"x"}"#),
        );
        let other = failure_signature(
            "POST",
            "/session/a/element",
            Some(r#"{"using":"id","value":"y"}"#),
        );
        // A 10-minute explicit wait polling every 200 ms: one screenshot.
        assert!(shots.claim(at(0), find));
        assert!((1..3000).all(|i| !shots.claim(at(i * 200), find)));
        // A different failure right after it is captured at once.
        assert!(shots.claim(at(600_000), other));
        // The same request failing again after a quiet spell is a new failure.
        assert!(shots.claim(at(700_000), find));
        // Many distinct failures in a burst spend the budget: full again by now (it refills to 20),
        // less the one just taken...
        let distinct =
            |i: u64| failure_signature("GET", &format!("/session/a/element/{i}/text"), None);
        let granted = (0..40)
            .filter(|i| shots.claim(at(700_001 + i), distinct(*i)))
            .count();
        assert_eq!(granted, SHOT_BUDGET as usize - 1);
        assert!(!shots.claim(at(700_100), distinct(99)));
        // ...and it refills: the session's last failure, a minute later, still gets one.
        assert!(shots.claim(at(760_100), distinct(100)));
    }

    #[test]
    fn streams_logcat_from_now_in_utc_and_the_syslog_without_colours() {
        let logs = DeviceLogs {
            adb: "adb".into(),
            idevicesyslog: "idevicesyslog".into(),
            spool: PathBuf::from("/tmp"),
            max_bytes: 10,
            clears: Arc::default(),
        };
        let args = |c: Process| {
            c.as_std()
                .get_args()
                .map(|a| a.to_string_lossy().into_owned())
                .collect::<Vec<_>>()
                .join(" ")
        };
        assert_eq!(
            args(logs.command(false, "SER")),
            "-s SER logcat -v threadtime -v year -v UTC -T 1"
        );
        assert_eq!(args(logs.command(true, "U1")), "-u U1 --no-colors");
    }

    #[tokio::test]
    async fn keeps_the_end_of_a_long_log_and_says_what_was_dropped() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("log.txt");
        // Within the limit: kept whole, no note.
        let (written, truncated) = spool(&b"short"[..], path.clone(), 10, None::<CrashTee>)
            .await
            .unwrap();
        assert_eq!((written, truncated), (5, false));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "short");
        // Over it: halves of 5 bytes; the last full half and the partial one are kept.
        let input: &[u8] = b"0123456789abcdefghijKLM";
        let (written, truncated) = spool(input, path.clone(), 10, None::<CrashTee>)
            .await
            .unwrap();
        assert_eq!((written, truncated), (8, true));
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(
            text.starts_with("[xenon: the first 15 bytes of this log were dropped"),
            "{text}"
        );
        assert!(text.ends_with("]\nfghijKLM"), "{text}");
        assert!(!dir.path().join("log.previous").exists());
    }

    /// A fake logcat that prints and keeps running, like the real one.
    #[cfg(unix)]
    #[tokio::test]
    async fn captures_until_the_session_ends_and_stops_the_reader() {
        let dir = tempfile::tempdir().unwrap();
        let adb = dir.path().join("adb");
        crate::test_support::write_script(
            &adb,
            "#!/bin/sh\necho 'I ActivityManager: start'\nexec sleep 30\n",
        );
        let logs = DeviceLogs {
            adb: adb.display().to_string(),
            idevicesyslog: "idevicesyslog".into(),
            spool: dir.path().join("spool"),
            max_bytes: 1024,
            clears: Arc::default(),
        };
        let capture = logs.start(false, "SER", "sess-1", None).await.unwrap();
        let path = capture.path.clone();
        for _ in 0..200 {
            if std::fs::metadata(&path).is_ok_and(|m| m.len() > 0) {
                break;
            }
            sleep(Duration::from_millis(25)).await;
        }
        let started = Instant::now();
        // The fake keeps running, like logcat: stopping kills it rather than waiting.
        let spec = capture.stop().await.unwrap();
        assert!(started.elapsed() < Duration::from_secs(3));
        assert_eq!(spec.path, path);
        assert_eq!(spec.name.as_deref(), Some("logcat.txt"));
        assert_eq!(spec.request_id, "device-log:sess-1:SER");
        assert!(std::fs::read_to_string(&path)
            .unwrap()
            .contains("ActivityManager: start"));
    }

    /// A fake logcat printing a crash: reported only when the Hub asked for crashes.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_session_log_reports_crashes_only_when_asked() {
        let dir = tempfile::tempdir().unwrap();
        let adb = dir.path().join("adb");
        let lines = logcat_crash(4242);
        crate::test_support::write_script(
            &adb,
            &format!("#!/bin/sh\nprintf '%s' '{lines}'\nexec sleep 30\n"),
        );
        let logs = DeviceLogs {
            adb: adb.display().to_string(),
            idevicesyslog: "idevicesyslog".into(),
            spool: dir.path().join("spool"),
            max_bytes: 1 << 20,
            clears: Arc::default(),
        };
        let (uploads, mut rx) = crash_outbox();
        for asked in [false, true] {
            // A spool of its own per round: never one round's file read as the next one's.
            let logs = DeviceLogs {
                spool: dir.path().join(format!("spool-{asked}")),
                ..logs.clone()
            };
            let sink = asked.then(|| CrashSink::new("sess-1", uploads.clone()));
            let capture = logs.start(false, "SER", "sess-1", sink).await.unwrap();
            let path = capture.path.clone();
            if asked {
                // The quiet log's tick sends it (idle 2 s, ticked every 1 s) while it runs.
                let got = tokio::time::timeout(Duration::from_secs(10), rx.recv())
                    .await
                    .expect("a crash within 10 s")
                    .expect("the outbox is open");
                let xenon_proto::Body::SessionCrash(crash) = got else {
                    panic!("not a crash: {got:?}");
                };
                assert_eq!(crash.process, "com.example.app");
                assert_eq!(crash.pid, Some(4242));
            } else {
                // Off: wait until the log has the whole crash, so nothing sent means not asked.
                let mut whole = false;
                for _ in 0..400 {
                    whole = std::fs::read_to_string(&path).is_ok_and(|t| t.contains("Main.java"));
                    if whole {
                        break;
                    }
                    sleep(Duration::from_millis(25)).await;
                }
                assert!(whole, "the fake logcat printed the crash");
            }
            capture.stop().await.expect("the log caught the crash");
            let sent = crashes_sent(&mut rx);
            assert!(sent.is_empty(), "nothing more sent: {sent:?}");
        }
    }

    /// The race seen on a Galaxy S9: the grant's `logcat -c` is slow, and a reader attached
    /// meanwhile would stay silent. The capture must start only once the clear is over.
    #[cfg(unix)]
    #[tokio::test]
    async fn starts_the_session_log_only_after_the_grants_slow_clear() {
        use crate::live_logs::LiveLogs;
        use crate::tls::HubTls;
        use std::io::Write;
        use xenon_proto::Platform;
        let dir = tempfile::tempdir().unwrap();
        let adb = dir.path().join("adb");
        let (begun, gate) = (dir.path().join("clear-begun"), dir.path().join("gate"));
        let marker = dir.path().join("cleared");
        // `logcat -c` says it has begun, then runs until the test opens a FIFO gate and leaves a
        // marker; the reader says whether it saw it. The test, not a `sleep`, decides when the
        // clear ends, with nothing but shell builtins in between.
        crate::test_support::write_script(
            &adb,
            &format!(
                "#!/bin/sh\n\
                 case \"$*\" in\n  *'logcat -c'*) : > {b}; read go < {g}; : > {m}; exit 0;;\nesac\n\
                 if [ -f {m} ]; then echo 'after the clear'; else echo 'during the clear'; fi\n\
                 exec sleep 30\n",
                b = begun.display(),
                g = gate.display(),
                m = marker.display()
            ),
        );
        let mkfifo = std::process::Command::new("mkfifo")
            .arg(&gate)
            .status()
            .unwrap();
        assert!(mkfifo.success());
        // Held open for reading too, so the clear's open never waits and our write never blocks.
        let mut gate = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&gate)
            .unwrap();
        let adb = adb.display().to_string();
        let clears: Arc<LogClears> = Arc::default();
        let live = Arc::new(
            LiveLogs::new(&adb, "ws://h/ws/nodes", HubTls::default()).with_clears(clears.clone()),
        );
        let logs = DeviceLogs {
            adb: adb.clone(),
            idevicesyslog: "idevicesyslog".into(),
            spool: dir.path().join("spool"),
            max_bytes: 1024,
            clears,
        };
        // As at a grant: marked before the grant is answered, cleared on a task of its own.
        let clearing = live.begin_clear("SER");
        let grant = {
            let live = live.clone();
            tokio::spawn(async move {
                live.clear_for_grant(Some(Platform::Android), "SER", 1, clearing)
                    .await
            })
        };
        let deadline = Instant::now() + Duration::from_secs(10);
        while !begun.exists() {
            assert!(Instant::now() < deadline, "the clear never began");
            sleep(Duration::from_millis(10)).await;
        }
        let start = logs.start(false, "SER", "sess-1", None);
        tokio::pin!(start);
        // For as long as the clear runs (a second, like the slow clear seen), the capture waits.
        assert!(timeout(Duration::from_secs(1), &mut start).await.is_err());
        assert!(!marker.exists());
        gate.write_all(b"go\n").unwrap();
        let capture = timeout(Duration::from_secs(10), start)
            .await
            .expect("the capture never started")
            .unwrap();
        assert!(marker.exists());
        grant.await.unwrap();
        assert!(live.replays("SER", 1));
        drop(gate);
        let path = capture.path.clone();
        // A whole line, not just a file that exists, before the reader is stopped.
        let deadline = Instant::now() + Duration::from_secs(10);
        while !std::fs::read_to_string(&path).is_ok_and(|t| t.ends_with('\n')) {
            assert!(Instant::now() < deadline, "the reader wrote no line");
            sleep(Duration::from_millis(25)).await;
        }
        capture.stop().await.unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        assert_eq!(text.trim(), "after the clear");
    }

    #[tokio::test]
    async fn waits_for_a_hung_clear_only_so_long() {
        let clears: Arc<LogClears> = Arc::default();
        assert!(clears.settled("SER", Duration::from_secs(5)).await);
        let hung = clears.begin("SER");
        let started = Instant::now();
        assert!(!clears.settled("SER", Duration::from_millis(100)).await);
        assert!(started.elapsed() < Duration::from_secs(2));
        // Another device is not held up, and a newer clear outlives an older one's end.
        assert!(clears.settled("OTHER", Duration::from_secs(5)).await);
        let newer = clears.begin("SER");
        drop(hung);
        assert!(!clears.settled("SER", Duration::from_millis(50)).await);
        drop(newer);
        assert!(clears.settled("SER", Duration::from_secs(5)).await);
    }
}
