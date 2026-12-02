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
use tracing::{info, warn, Instrument};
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
        Some(EvidenceRequest {
            session_id: session_id.to_string(),
            failure_screenshots: on("failure_screenshots"),
            device_logs: on("device_logs"),
            debug_log: evidence
                .and_then(|e| e.get("debug_log"))
                .and_then(Value::as_bool)
                .unwrap_or(false),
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
    pub async fn start(&self, ios: bool, udid: &str, session_id: &str) -> Result<LogCapture> {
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
        let writer = tokio::spawn(spool(stdout, path.clone(), self.max_bytes));
        // A real iPhone's crash reports of the session's span go with its log (DBG-006).
        let crashes = (ios && !crate::simulator::is_simulator(udid)).then(|| CrashSpan {
            from: chrono::Utc::now(),
            dir: self.spool.join("crash-reports"),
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

/// Copy the log into the spool file, keeping its **end**: a failure is usually near the end of a
/// session, and an iPhone's syslog runs at about 1 MB/s (measured, iOS 27), so keeping the start
/// would lose it within a minute. The log is written in two halves of `max_bytes / 2`: when the
/// current half is full it replaces the previous one. At the end the two are joined, behind a note
/// saying how much was dropped, so the file holds the last `max_bytes / 2` to `max_bytes` bytes.
async fn spool(
    mut from: impl tokio::io::AsyncRead + Unpin,
    path: PathBuf,
    max_bytes: u64,
) -> Result<(u64, bool)> {
    let half = (max_bytes / 2).max(1);
    let previous = path.with_extension("previous");
    let mut file = tokio::fs::File::create(&path).await?;
    let mut buf = vec![0u8; 64 * 1024];
    let mut current = 0u64;
    let mut kept_before = 0u64;
    let mut dropped = 0u64;
    loop {
        let n = from.read(&mut buf).await?;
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
    }
    file.flush().await?;
    drop(file);
    if kept_before == 0 {
        return Ok((current, false));
    }
    // Join: note, the previous half, then the current one.
    let joined = path.with_extension("joined");
    let mut out = tokio::fs::File::create(&joined).await?;
    let note = format!(
        "[xenon: the first {dropped} bytes of this log were dropped to stay within {max_bytes} bytes; it starts mid-line]\n"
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
            )
        });
        let log = self.stop().await;
        // Still under the session's end span (docs/adr/0040). Two tasks: the crash reports never
        // wait behind a log upload that is retrying.
        if let Some(spec) = log {
            tokio::spawn(upload_patiently(uploads.clone(), spec).in_current_span());
        }
        if let Some((from, dir, udid, session_id)) = crashes {
            tokio::spawn(
                async move {
                    upload_crash_reports(uploads, from, ended, &dir, &udid, &session_id).await;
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

/// Upload, retrying while the Hub is away, until it is stored, refused for good, or too old.
async fn upload_patiently(uploads: Arc<Uploads>, spec: UploadSpec) {
    let started = Instant::now();
    let mut wait = Duration::from_secs(2);
    loop {
        match uploads.upload(&spec).await {
            Ok(artifact) => {
                info!(
                    device = spec.device_udid,
                    session = spec.session_id.as_deref().unwrap_or(""),
                    artifact,
                    "device log stored"
                );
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
}

/// Read the iPhone's crash reports of `from..=to` and upload each; never fails the session.
async fn upload_crash_reports(
    uploads: Arc<Uploads>,
    from: chrono::DateTime<chrono::Utc>,
    to: chrono::DateTime<chrono::Utc>,
    dir: &Path,
    udid: &str,
    session_id: &str,
) {
    use crate::crash_reports;
    // A crash in the session's last moments is written (and flushed by the phone) a few seconds
    // late; this runs on a task of its own, so waiting costs the session nothing.
    tokio::time::sleep(crash_reports::SETTLE).await;
    let mut folder = crash_reports::UsbFolder::new(udid);
    let reports = match timeout(
        crash_reports::COLLECT_TIMEOUT,
        crash_reports::collect(&mut folder, from, to),
    )
    .await
    {
        Ok(Ok(reports)) => reports,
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
    };
    drop(folder);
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
            for spec in specs {
                upload_patiently(uploads.clone(), spec).await;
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
const BODY_HIDDEN_PATHS: [&str; 8] = [
    "/value",
    "/keys",
    "/replace_value",
    "/actions",
    "/execute/",
    "/alert/text",
    "/clipboard",
    "/set_value",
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
/// replaced. Works line by line, with one bit of memory: the body that follows a typing request.
pub fn redact_appium_log(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut hiding_body = false;
    for raw in text.lines() {
        // Appium colours its lines; the colour codes would split every pattern below.
        let plain = strip_ansi(raw);
        let line = plain.as_str();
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
            hiding_body = request && BODY_HIDDEN_PATHS.iter().any(|p| line.contains(p));
            out.push_str(&mask_secrets(line));
        } else if hiding_body && line.trim_start().starts_with("[HTTP] ") {
            out.push_str("[HTTP] [request body hidden: it may hold typed text]");
        } else {
            hiding_body = false;
            out.push_str(&mask_secrets(&mask_command(line)));
        }
        out.push('\n');
    }
    out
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
        if RESULT_HIDDEN.contains(&name) {
            if let Some(result) = line.find("result:") {
                return format!("{}result: [hidden]", &line[..result]);
            }
        }
    }
    line.to_string()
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
                debug_log: false
            })
        );
        let off = EvidenceRequest::from_params(&params(
            json!({ "session_id": "s", "evidence": { "device_logs": false } }),
        ))
        .unwrap();
        assert!(off.failure_screenshots && !off.device_logs);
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
        let (written, truncated) = spool(&b"short"[..], path.clone(), 10).await.unwrap();
        assert_eq!((written, truncated), (5, false));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "short");
        // Over it: halves of 5 bytes; the last full half and the partial one are kept.
        let input: &[u8] = b"0123456789abcdefghijKLM";
        let (written, truncated) = spool(input, path.clone(), 10).await.unwrap();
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
        let capture = logs.start(false, "SER", "sess-1").await.unwrap();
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
        let start = logs.start(false, "SER", "sess-1");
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
