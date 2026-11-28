//! What an Appium session leaves behind for a tester (XEN-123, docs/adr/0026): a screenshot when
//! a command fails, and the device's log (logcat, or the iOS syslog) for the session's span.
//!
//! Both are collected only when the Hub names the session in `automation.start` (`session_id`),
//! and either can be turned off there (`evidence`). Neither ever delays a cleanup or the next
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
use tracing::{info, warn};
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
        Ok(LogCapture {
            child,
            writer,
            path,
            name: format!("{name}.txt"),
            udid: udid.to_string(),
            session_id: session_id.to_string(),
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
}

impl LogCapture {
    /// Stop capturing (quickly: this runs while a cleanup may be waiting), then upload the file
    /// as a `device_log` artifact of the session on a task of its own.
    pub async fn finish(self, uploads: Arc<Uploads>) {
        if let Some(spec) = self.stop().await {
            tokio::spawn(upload_patiently(uploads, spec));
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
                device_logs: true
            })
        );
        let off = EvidenceRequest::from_params(&params(
            json!({ "session_id": "s", "evidence": { "device_logs": false } }),
        ))
        .unwrap();
        assert!(off.failure_screenshots && !off.device_logs);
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
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let adb = dir.path().join("adb");
        std::fs::write(
            &adb,
            "#!/bin/sh\necho 'I ActivityManager: start'\nexec sleep 30\n",
        )
        .unwrap();
        std::fs::set_permissions(&adb, std::fs::Permissions::from_mode(0o755)).unwrap();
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
        use xenon_proto::Platform;
        let dir = tempfile::tempdir().unwrap();
        let (draft, adb) = (dir.path().join("adb.draft"), dir.path().join("adb"));
        let marker = dir.path().join("cleared");
        // `logcat -c` takes a second, then leaves a marker; the reader says whether it saw it.
        std::fs::write(
            &draft,
            format!(
                "#!/bin/sh\ncase \"$*\" in\n  *'logcat -c'*) sleep 1; touch {m}; exit 0;;\nesac\n\
                 if [ -f {m} ]; then echo 'after the clear'; else echo 'during the clear'; fi\n\
                 exec sleep 30\n",
                m = marker.display()
            ),
        )
        .unwrap();
        // Copied, not written in place, so no writer still holds it open at exec (ETXTBSY).
        let copied = std::process::Command::new("cp")
            .arg(&draft)
            .arg(&adb)
            .status()
            .unwrap();
        assert!(copied.success());
        let chmod = std::process::Command::new("chmod")
            .arg("0755")
            .arg(&adb)
            .status()
            .unwrap();
        assert!(chmod.success());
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
        let started = Instant::now();
        let capture = logs.start(false, "SER", "sess-1").await.unwrap();
        assert!(started.elapsed() >= Duration::from_millis(900));
        assert!(marker.exists());
        grant.await.unwrap();
        assert!(live.replays("SER", 1));
        let path = capture.path.clone();
        for _ in 0..200 {
            if std::fs::metadata(&path).is_ok_and(|m| m.len() > 0) {
                break;
            }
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
