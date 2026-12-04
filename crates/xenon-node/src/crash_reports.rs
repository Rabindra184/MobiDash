//! An iPhone's crash reports from a session's span (DBG-006, docs/adr/0026): every report the
//! phone wrote between the session's start and its end, uploaded as `device_log` artifacts of the
//! session next to its syslog.
//!
//! Through `com.apple.crashreportcopymobile` (AFC over lockdown, like `idevicecrashreport -k`):
//! no developer disk image and never `devicectl` (ADR-0006). The folder is the whole phone's, so
//! only files changed since the session started are read, each is placed by the time inside it
//! (the `timestamp` of an `.ips` header, else the file's own time) and kept only inside the
//! session's span, never after its end, so the next lease's crash never lands on this session.
//! Nothing is removed from the phone.
//!
//! Measured on an iPhone 17 Pro Max (iOS 27.2.1): the folder held 175 reports (40 MB) after a few
//! weeks of use, which `idevicecrashreport` takes 27 s to copy whole. Listing it (one stat per
//! file) took 10 s and reading the two reports of the last two days 0.2 s more. It runs after the
//! session's log upload, on that task, so it never delays a cleanup or the next session.

use crate::artifacts::UploadSpec;
use anyhow::{anyhow, Context, Result};
use chrono::{DateTime, Utc};
use futures_util::future::BoxFuture;
use std::path::Path;
use std::time::Duration;
use xenon_proto::{ArtifactKind, CrashKind};

/// At most this many reports per session; a crash loop must not fill the bucket.
pub const MAX_REPORTS: usize = 20;
/// A larger file (a spindump with every thread's stack) is left on the phone.
pub const MAX_REPORT_BYTES: u64 = 8 * 1024 * 1024;
/// The whole collection, listing included, on a phone that answers slowly or not at all.
pub const COLLECT_TIMEOUT: Duration = Duration::from_secs(90);

/// One entry of the phone's crash-report folder.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Entry {
    pub name: String,
    pub size: u64,
    /// When the phone last wrote it, UTC.
    pub modified: DateTime<Utc>,
    pub is_file: bool,
}

/// The phone's crash-report folder (a fake in tests).
pub trait CrashFolder: Send {
    /// Move pending reports into the folder, then list its top level.
    fn list(&mut self) -> BoxFuture<'_, Result<Vec<Entry>>>;
    fn read<'a>(&'a mut self, name: &'a str) -> BoxFuture<'a, Result<Vec<u8>>>;
}

/// When the report says the event happened: the `timestamp` of an `.ips` file's first line,
/// a JSON header such as `{"bug_type":"309","timestamp":"2026-11-29 16:17:22.00 +0530",...}`.
pub fn header_time(bytes: &[u8]) -> Option<DateTime<Utc>> {
    let first = bytes.split(|b| *b == b'\n').next()?;
    let header: serde_json::Value = serde_json::from_slice(first).ok()?;
    let stamp = header.get("timestamp")?.as_str()?;
    DateTime::parse_from_str(stamp, "%Y-%m-%d %H:%M:%S%.f %z")
        .ok()
        .map(|t| t.with_timezone(&Utc))
}

/// The phone's clock may differ from the Node's by a few seconds; the exact check is the time in
/// the report, so the file's time only needs to be roughly right.
const CLOCK_SLACK_S: i64 = 10;

/// How long after a session ends the phone gets to finish writing a crash report.
pub const SETTLE: std::time::Duration = std::time::Duration::from_secs(4);

/// The files worth reading: changed since `from` (a report is written after its event, so one
/// written earlier cannot be from the session), small enough, newest first.
pub fn candidates(entries: Vec<Entry>, from: DateTime<Utc>) -> Vec<Entry> {
    let from = from - chrono::Duration::seconds(CLOCK_SLACK_S);
    let mut wanted: Vec<Entry> = entries
        .into_iter()
        .filter(|e| e.is_file && e.modified >= from && e.size <= MAX_REPORT_BYTES)
        .filter(|e| e.name != "." && e.name != ".." && !e.name.starts_with('.'))
        .collect();
    wanted.sort_by(|a, b| b.modified.cmp(&a.modified).then(a.name.cmp(&b.name)));
    wanted
}

/// A report read from the phone, kept for the session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Report {
    pub name: String,
    pub at: DateTime<Utc>,
    pub bytes: Vec<u8>,
}

/// Whether a read failed because the phone was re-enumerated under it (`ios_usb.rs`): usbmuxd
/// refusing the old id ("bad device", "device not found") or the connection to it cut. Only
/// these are worth reading again once the phone has settled.
pub fn cut_by_re_enumeration(e: &anyhow::Error) -> bool {
    let text = format!("{e:#}").to_lowercase();
    [
        "bad device",
        "device not found",
        "does not list the device",
        "device socket io failed",
        "connection reset",
        "broken pipe",
        "unexpectedeof",
    ]
    .iter()
    .any(|cut| text.contains(cut))
}

/// The reports of the span `from..=to`, at most [`MAX_REPORTS`], oldest first.
pub async fn collect(
    folder: &mut dyn CrashFolder,
    from: DateTime<Utc>,
    to: DateTime<Utc>,
) -> Result<Vec<Report>> {
    let mut kept = Vec::new();
    for entry in candidates(folder.list().await?, from) {
        if kept.len() == MAX_REPORTS {
            break;
        }
        let bytes = match folder.read(&entry.name).await {
            Ok(bytes) => bytes,
            // Rotated away between the listing and the read; the others still count.
            Err(e) => {
                tracing::debug!(report = entry.name, error = %e, "crash report not read");
                continue;
            }
        };
        let at = header_time(&bytes).unwrap_or(entry.modified);
        if at >= from && at <= to {
            kept.push(Report {
                name: entry.name,
                at,
                bytes,
            });
        }
    }
    kept.sort_by(|a, b| a.at.cmp(&b.at).then(a.name.cmp(&b.name)));
    Ok(kept)
}

/// Write each report into `dir` and describe its upload. The request id is stable for a session
/// and file, so a retried upload is the same artifact.
pub fn specs(
    reports: &[Report],
    dir: &Path,
    session_id: &str,
    udid: &str,
) -> Result<Vec<UploadSpec>> {
    std::fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
    let mut specs = Vec::new();
    for report in reports {
        let key = name_key(&report.name);
        let id = session_token(session_id);
        let path = dir.join(format!("{}-{key:016x}.ips", safe(&id)));
        std::fs::write(&path, &report.bytes)
            .with_context(|| format!("writing {}", path.display()))?;
        specs.push(UploadSpec {
            request_id: format!("crash:{id}:{key:016x}"),
            device_udid: udid.to_string(),
            session_id: Some(session_id.to_string()),
            kind: ArtifactKind::DeviceLog,
            // Text, so the session page's log viewer shows it as it is.
            content_type: "text/plain; charset=utf-8".into(),
            name: Some(display_name(&report.name)),
            path,
            media_started_at: None,
        });
    }
    Ok(specs)
}

/// The name a tester sees: the phone's, which says the process and the kind of report, with
/// anything that is not a plain file-name character replaced.
pub fn display_name(name: &str) -> String {
    let clean: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || "._-".contains(c) {
                c
            } else {
                '_'
            }
        })
        .collect();
    if clean.ends_with(".ips") {
        clean
    } else {
        format!("{clean}.ips")
    }
}

fn name_key(name: &str) -> u64 {
    // FNV-1a: stable across Node versions, unlike the standard library's hasher.
    name.bytes().fold(0xcbf29ce484222325u64, |h, b| {
        (h ^ b as u64).wrapping_mul(0x100000001b3)
    })
}

/// The session id as it appears in a request id: itself when short, else a hash of it, so the
/// id stays within the protocol's length whatever a client names its session.
fn session_token(session_id: &str) -> String {
    if session_id.len() <= 64 {
        session_id.to_string()
    } else {
        format!("h{:016x}", name_key(session_id))
    }
}

fn safe(id: &str) -> String {
    id.chars()
        .take(64)
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

/// The termination code of a watchdog kill: the app did not answer in time (an ANR).
const WATCHDOG_CODE: u64 = 0x8badf00d;
/// Frames of the crashed thread kept in a summary.
const SUMMARY_FRAMES: usize = 30;

/// The `bug_type`s of a crash report (309; 109 on older iOS). A watchdog kill (an ANR) is one.
const CRASH_BUG_TYPES: [&str; 2] = ["309", "109"];

/// Whether a stored report is a crash worth telling the Hub of: its header names a crash report,
/// or, with no readable header, it is an `.ips` whose body has an `exception` or `termination`.
/// Spindumps, jetsam and resource reports are stored as before but are not crashes.
pub fn is_crash_report(report: &Report) -> bool {
    let (first, rest) = match report.bytes.iter().position(|b| *b == b'\n') {
        Some(i) => (&report.bytes[..i], &report.bytes[i + 1..]),
        None => (&report.bytes[..], &[][..]),
    };
    let header: serde_json::Value = serde_json::from_slice(first).unwrap_or_default();
    match header.get("bug_type") {
        Some(serde_json::Value::String(t)) => CRASH_BUG_TYPES.contains(&t.trim()),
        Some(serde_json::Value::Number(n)) => CRASH_BUG_TYPES.contains(&n.to_string().as_str()),
        _ => {
            let body: serde_json::Value = serde_json::from_slice(rest).unwrap_or_default();
            report.name.ends_with(".ips")
                && ["exception", "termination"]
                    .iter()
                    .any(|key| body.get(key).is_some_and(|v| v.is_object()))
        }
    }
}

/// What a stored report says happened (XEN-137): the crash or ANR the Hub is told of.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReportedCrash {
    pub kind: CrashKind,
    pub process: String,
    pub pid: Option<i64>,
    /// Epoch ms, UTC.
    pub at: u64,
    pub summary: String,
}

/// Read a report's process (header `bundleID`, else `app_name`, else body `procName`, else the
/// file name), time, kind and a short summary. Never fails: a report that does not
/// parse is still a crash, named by its file.
pub fn crash_of(report: &Report) -> ReportedCrash {
    let (first, rest) = match report.bytes.iter().position(|b| *b == b'\n') {
        Some(i) => (&report.bytes[..i], &report.bytes[i + 1..]),
        None => (&report.bytes[..], &[][..]),
    };
    let header: serde_json::Value = serde_json::from_slice(first).unwrap_or_default();
    let body: serde_json::Value = serde_json::from_slice(rest).unwrap_or_default();
    let text = |v: &serde_json::Value, key: &str| {
        v.get(key)
            .and_then(|s| s.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    // The bundle id first: the Hub knows a session's app by it (`appium:bundleId`).
    let process = text(&header, "bundleID")
        .or_else(|| text(&header, "app_name"))
        .or_else(|| text(&body, "procName"))
        .unwrap_or_else(|| file_process(&report.name));
    let code = body
        .get("termination")
        .and_then(|t| t.get("code"))
        .and_then(code_value);
    let kind = if code == Some(WATCHDOG_CODE) {
        CrashKind::Anr
    } else {
        CrashKind::Crash
    };
    let mut summary = summary_of(&body, code);
    if summary.is_empty() {
        summary = format!("Crash report {}", display_name(&report.name));
    }
    ReportedCrash {
        kind,
        process,
        pid: body.get("pid").and_then(|p| p.as_i64()),
        at: report.at.timestamp_millis().max(0) as u64,
        summary: crate::crash_watch::cut_at_line(&summary, crate::crash_watch::MAX_SUMMARY),
    }
}

/// A termination code as a number, or as a hex (`0x…`) or decimal string.
fn code_value(v: &serde_json::Value) -> Option<u64> {
    if let Some(n) = v.as_u64() {
        return Some(n);
    }
    let s = v.as_str()?.trim();
    match s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")) {
        Some(hex) => u64::from_str_radix(hex, 16).ok(),
        None => s.parse().ok(),
    }
}

/// The process a report's file names: what comes before its date (`Shop-2026-12-02-153512.ips`,
/// `XCTestTesting.2026-12-02-10:10:00.spindump.txt`), else before its first dot.
fn file_process(name: &str) -> String {
    let bytes = name.as_bytes();
    let dated = (0..bytes.len()).find(|&i| {
        let digits = |from: usize, n: usize| {
            bytes.len() >= from + n && bytes[from..from + n].iter().all(u8::is_ascii_digit)
        };
        (bytes[i] == b'-' || bytes[i] == b'.')
            && digits(i + 1, 4)
            && bytes.get(i + 5) == Some(&b'-')
            && digits(i + 6, 2)
            && bytes.get(i + 8) == Some(&b'-')
            && digits(i + 9, 2)
    });
    let prefix = match dated {
        Some(i) => &name[..i],
        None => name.split('.').next().unwrap_or(""),
    };
    let prefix: String = prefix.chars().take(256).collect();
    if prefix.trim().is_empty() {
        "unknown".into()
    } else {
        prefix
    }
}

/// Exception, termination and the crashed thread's first frames, as text.
fn summary_of(body: &serde_json::Value, code: Option<u64>) -> String {
    let field = |v: Option<&serde_json::Value>, key: &str| {
        v.and_then(|v| v.get(key))
            .and_then(|s| s.as_str())
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    let mut lines = Vec::new();
    let exception = body.get("exception");
    if let Some(kind) = field(exception, "type") {
        match field(exception, "signal") {
            Some(signal) => lines.push(format!("Exception: {kind} ({signal})")),
            None => lines.push(format!("Exception: {kind}")),
        }
    }
    let termination = body.get("termination");
    if termination.is_some() {
        let mut parts = vec!["Termination:".to_string()];
        parts.extend(field(termination, "namespace"));
        parts.extend(code.map(|c| format!("{c:#x}")));
        parts.extend(field(termination, "indicator"));
        if parts.len() > 1 {
            lines.push(parts.join(" "));
        }
        let reasons = termination
            .and_then(|t| t.get("reasons"))
            .and_then(|r| r.as_array());
        for reason in reasons.into_iter().flatten().filter_map(|r| r.as_str()) {
            lines.push(reason.to_string());
        }
    }
    let threads = body.get("threads").and_then(|t| t.as_array());
    let faulting = body
        .get("faultingThread")
        .and_then(|f| f.as_u64())
        .map(|f| f as usize)
        .or_else(|| {
            threads?
                .iter()
                .position(|t| t.get("triggered").and_then(|b| b.as_bool()) == Some(true))
        });
    let images = body.get("usedImages").and_then(|i| i.as_array());
    let thread = faulting.and_then(|f| Some((f, threads?.get(f)?)));
    if let Some((index, thread)) = thread {
        lines.push(format!("Thread {index} crashed:"));
        let frames = thread.get("frames").and_then(|f| f.as_array());
        for (i, frame) in frames
            .into_iter()
            .flatten()
            .take(SUMMARY_FRAMES)
            .enumerate()
        {
            let image = frame
                .get("imageIndex")
                .and_then(|n| n.as_u64())
                .and_then(|n| images?.get(n as usize))
                .and_then(|image| image.get("name"))
                .and_then(|n| n.as_str())
                .unwrap_or("???");
            let place = match (field(Some(frame), "symbol"), frame.get("symbolLocation")) {
                (Some(symbol), Some(at)) => format!("{symbol} + {at}"),
                (Some(symbol), None) => symbol,
                (None, _) => format!(
                    "{:#x}",
                    frame
                        .get("imageOffset")
                        .and_then(|o| o.as_u64())
                        .unwrap_or(0)
                ),
            };
            lines.push(format!("{i}  {image}  {place}"));
        }
    }
    lines.join("\n")
}

/// The attached iPhone's folder, through usbmuxd.
pub struct UsbFolder {
    udid: String,
    client: Option<idevice::crashreportcopymobile::CrashReportCopyMobileClient>,
}

impl UsbFolder {
    pub fn new(udid: &str) -> Self {
        UsbFolder {
            udid: udid.to_string(),
            client: None,
        }
    }

    async fn client(
        &mut self,
    ) -> Result<&mut idevice::crashreportcopymobile::CrashReportCopyMobileClient> {
        use idevice::IdeviceService;
        if self.client.is_none() {
            let provider = crate::ios_device::provider(&self.udid).await?;
            // Reports the phone has not moved into the folder yet (a crash just before the end).
            if let Err(e) = idevice::crashreportcopymobile::flush_reports(&provider).await {
                tracing::debug!(device = self.udid, error = %e, "crash reports not flushed");
            }
            let client =
                idevice::crashreportcopymobile::CrashReportCopyMobileClient::connect(&provider)
                    .await
                    .map_err(|e| anyhow!("crash report service: {e}"))?;
            self.client = Some(client);
        }
        Ok(self.client.as_mut().expect("just connected"))
    }
}

impl CrashFolder for UsbFolder {
    fn list(&mut self) -> BoxFuture<'_, Result<Vec<Entry>>> {
        Box::pin(async move {
            let client = self.client().await?;
            let names = client
                .afc_client
                .list_dir("/")
                .await
                .map_err(|e| anyhow!("listing crash reports: {e}"))?;
            let mut entries = Vec::new();
            for name in names {
                if name == "." || name == ".." {
                    continue;
                }
                let Ok(info) = client
                    .afc_client
                    .get_file_info_raw(format!("/{name}"))
                    .await
                else {
                    continue;
                };
                let number = |key: &str| info.get(key).and_then(|v| v.parse::<i64>().ok());
                let (Some(size), Some(mtime)) = (number("st_size"), number("st_mtime")) else {
                    continue;
                };
                entries.push(Entry {
                    name,
                    size: size.max(0) as u64,
                    modified: DateTime::from_timestamp_nanos(mtime),
                    is_file: info.get("st_ifmt").map(String::as_str) == Some("S_IFREG"),
                });
            }
            Ok(entries)
        })
    }

    fn read<'a>(&'a mut self, name: &'a str) -> BoxFuture<'a, Result<Vec<u8>>> {
        Box::pin(async move {
            self.client()
                .await?
                .pull(name)
                .await
                .map_err(|e| anyhow!("reading {name}: {e}"))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    fn at(s: &str) -> DateTime<Utc> {
        DateTime::parse_from_rfc3339(s).unwrap().with_timezone(&Utc)
    }

    fn ips(stamp: &str, body: &str) -> Vec<u8> {
        format!("{{\"bug_type\":\"309\",\"timestamp\":\"{stamp}\",\"name\":\"Shop\"}}\n{body}")
            .into_bytes()
    }

    struct Fake {
        files: BTreeMap<String, (DateTime<Utc>, Vec<u8>)>,
        dirs: Vec<String>,
        reads: Vec<String>,
    }

    impl CrashFolder for Fake {
        fn list(&mut self) -> BoxFuture<'_, Result<Vec<Entry>>> {
            let mut all: Vec<Entry> = self
                .files
                .iter()
                .map(|(name, (modified, bytes))| Entry {
                    name: name.clone(),
                    size: bytes.len() as u64,
                    modified: *modified,
                    is_file: true,
                })
                .collect();
            all.extend(self.dirs.iter().map(|d| Entry {
                name: d.clone(),
                size: 0,
                modified: at("2026-12-02T10:30:00Z"),
                is_file: false,
            }));
            Box::pin(async move { Ok(all) })
        }

        fn read<'a>(&'a mut self, name: &'a str) -> BoxFuture<'a, Result<Vec<u8>>> {
            self.reads.push(name.to_string());
            let found = self.files.get(name).map(|(_, b)| b.clone());
            Box::pin(async move { found.ok_or_else(|| anyhow!("gone")) })
        }
    }

    #[test]
    fn reads_the_event_time_from_an_ips_header_in_any_offset() {
        assert_eq!(
            header_time(&ips("2026-11-29 16:17:22.00 +0530", "{}")),
            Some(at("2026-11-29T10:47:22Z"))
        );
        assert_eq!(
            header_time(&ips("2026-11-29 10:47:22.50 +0000", "{}")).map(|t| t.timestamp_millis()),
            Some(at("2026-11-29T10:47:22.5Z").timestamp_millis())
        );
        assert_eq!(header_time(b"Incident Identifier: 1\nfoo"), None);
        assert_eq!(header_time(b"{\"bug_type\":\"309\"}\n"), None);
    }

    #[tokio::test]
    async fn keeps_only_reports_from_the_sessions_span_and_reads_only_new_files() {
        let from = at("2026-12-02T10:00:00Z");
        let to = at("2026-12-02T10:20:00Z");
        let mut folder = Fake {
            files: BTreeMap::from([
                // Weeks old: never read.
                (
                    "backupd.cpu_resource-2026-11-25-222313.ips".into(),
                    (
                        at("2026-11-25T16:53:13Z"),
                        ips("2026-11-25 22:23:13.00 +0530", ""),
                    ),
                ),
                // The app crashed during the session.
                (
                    "Shop-2026-12-02-153512.ips".into(),
                    (
                        at("2026-12-02T10:05:13Z"),
                        ips("2026-12-02 15:35:12.00 +0530", "crash"),
                    ),
                ),
                // Written during the session about an event before it (a late flush).
                (
                    "OTAUpdate-2026-12-02-152000.ips".into(),
                    (
                        at("2026-12-02T10:01:00Z"),
                        ips("2026-12-02 09:55:00.00 +0000", ""),
                    ),
                ),
                // The next lease's crash, after this session ended.
                (
                    "Shop-2026-12-02-155500.ips".into(),
                    (
                        at("2026-12-02T10:25:01Z"),
                        ips("2026-12-02 15:55:00.00 +0530", ""),
                    ),
                ),
                // No header: placed by the file's own time.
                (
                    "XCTestTesting.2026-12-02-10:10:00.spindump.txt".into(),
                    (at("2026-12-02T10:10:00Z"), b"spindump".to_vec()),
                ),
            ]),
            dirs: vec!["Assistant".into()],
            reads: vec![],
        };
        let kept = collect(&mut folder, from, to).await.unwrap();
        let names: Vec<&str> = kept.iter().map(|r| r.name.as_str()).collect();
        assert_eq!(
            names,
            [
                "Shop-2026-12-02-153512.ips",
                "XCTestTesting.2026-12-02-10:10:00.spindump.txt"
            ]
        );
        assert!(!folder.reads.iter().any(|r| r.starts_with("backupd")));
        assert!(!folder.reads.iter().any(|r| r == "Assistant"));
    }

    #[tokio::test]
    async fn a_crash_loop_is_cut_at_the_limit_and_too_large_files_stay_on_the_phone() {
        let from = at("2026-12-02T10:00:00Z");
        let mut files = BTreeMap::new();
        for i in 0..(MAX_REPORTS + 5) {
            let t = from + chrono::Duration::seconds(10 + i as i64);
            files.insert(format!("Shop-{i:03}.ips"), (t, b"x".to_vec()));
        }
        let big = vec![b'x'; MAX_REPORT_BYTES as usize + 1];
        files.insert("huge.spindump.txt".into(), (from, big));
        let mut folder = Fake {
            files,
            dirs: vec![],
            reads: vec![],
        };
        let kept = collect(&mut folder, from, from + chrono::Duration::hours(1))
            .await
            .unwrap();
        assert_eq!(kept.len(), MAX_REPORTS);
        // The newest are kept: the last crash of a loop is the one a tester reads.
        assert_eq!(
            kept.last().unwrap().name,
            format!("Shop-{:03}.ips", MAX_REPORTS + 4)
        );
        assert!(!folder.reads.contains(&"huge.spindump.txt".to_string()));
    }

    #[test]
    fn names_each_upload_stably_and_safely() {
        let dir = tempfile::tempdir().unwrap();
        let report = Report {
            name: "XCTestTesting.2026-11-21-09:42:02.spindump.txt".into(),
            at: at("2026-11-21T04:12:02Z"),
            bytes: b"spindump".to_vec(),
        };
        let a = specs(std::slice::from_ref(&report), dir.path(), "sess-1", "U1").unwrap();
        let b = specs(&[report], dir.path(), "sess-1", "U1").unwrap();
        assert_eq!(a[0].request_id, b[0].request_id);
        assert!(a[0].request_id.len() <= 128);
        assert_eq!(
            a[0].name.as_deref(),
            Some("XCTestTesting.2026-11-21-09_42_02.spindump.txt.ips")
        );
        assert_eq!(std::fs::read(&a[0].path).unwrap(), b"spindump");
        assert_eq!(a[0].kind, ArtifactKind::DeviceLog);
    }

    /// A small synthetic report in the shape iOS writes (header line, then a JSON body); no
    /// real device's report.
    const WATCHDOG_IPS: &str = concat!(
        r#"{"app_name":"Shop","timestamp":"2026-12-02 00:57:59.00 +0000","bug_type":"309","name":"Shop"}"#,
        "\n",
        r#"{"procName":"ShopBody","pid":412,"exception":{"type":"EXC_CRASH","signal":"SIGKILL"},"#,
        r#""termination":{"namespace":"FRONTBOARD","code":2343432205,"indicator":"scene-update watchdog","reasons":["Shop failed to respond in time"]},"#,
        r#""faultingThread":1,"threads":[{"frames":[{"imageIndex":0,"imageOffset":16}]},"#,
        r#"{"triggered":true,"frames":[{"imageIndex":1,"imageOffset":4096,"symbol":"mach_msg2_trap","symbolLocation":8},{"imageIndex":0,"imageOffset":512}]}],"#,
        r#""usedImages":[{"name":"Shop"},{"name":"libsystem_kernel.dylib"}]}"#
    );

    fn report(name: &str, bytes: &[u8]) -> Report {
        Report {
            name: name.into(),
            at: header_time(bytes).unwrap_or(at("2026-12-02T01:00:00Z")),
            bytes: bytes.to_vec(),
        }
    }

    #[test]
    fn reads_a_watchdog_kill_as_an_anr_of_the_app_at_its_time() {
        let found = crash_of(&report(
            "Shop-2026-12-02-005759.ips",
            WATCHDOG_IPS.as_bytes(),
        ));
        assert_eq!(found.kind, CrashKind::Anr);
        assert_eq!(found.process, "Shop");
        assert_eq!(found.pid, Some(412));
        assert_eq!(
            found.at,
            at("2026-12-02T00:57:59Z").timestamp_millis() as u64
        );
        let lines: Vec<&str> = found.summary.lines().collect();
        assert_eq!(lines[0], "Exception: EXC_CRASH (SIGKILL)");
        assert!(lines[1].contains("0x8badf00d"), "{}", found.summary);
        assert!(lines[1].contains("scene-update watchdog"));
        assert!(found.summary.contains("Shop failed to respond in time"));
        assert!(found.summary.contains("Thread 1 crashed:"));
        assert!(found
            .summary
            .contains("0  libsystem_kernel.dylib  mach_msg2_trap + 8"));
        assert!(found.summary.contains("1  Shop  0x200"));
    }

    #[test]
    fn names_an_iphone_crash_by_its_bundle_id_when_the_header_has_one() {
        let with_id = WATCHDOG_IPS.replace(
            r#""app_name":"Shop","#,
            r#""app_name":"Shop","bundleID":"com.example.shop","#,
        );
        assert_eq!(
            crash_of(&report("Shop-2026-12-02-005759.ips", with_id.as_bytes())).process,
            "com.example.shop"
        );
        let empty_id = WATCHDOG_IPS.replace(
            r#""app_name":"Shop","#,
            r#""app_name":"Shop","bundleID":" ","#,
        );
        assert_eq!(
            crash_of(&report("Shop-2026-12-02-005759.ips", empty_id.as_bytes())).process,
            "Shop"
        );
        // Without one: the app's name, as before.
        assert_eq!(
            crash_of(&report(
                "Shop-2026-12-02-005759.ips",
                WATCHDOG_IPS.as_bytes()
            ))
            .process,
            "Shop"
        );
    }

    #[test]
    fn any_other_termination_is_a_crash_and_the_body_names_a_headerless_process() {
        let body = WATCHDOG_IPS
            .replace("2343432205", "\"0xdead10cc\"")
            .replace(r#""app_name":"Shop","#, "");
        let found = crash_of(&report("Shop-2026-12-02-005759.ips", body.as_bytes()));
        assert_eq!(found.kind, CrashKind::Crash);
        assert_eq!(found.process, "ShopBody");
        let hex = WATCHDOG_IPS.replace("2343432205", "\"0x8BADF00D\"");
        assert_eq!(
            crash_of(&report("x.ips", hex.as_bytes())).kind,
            CrashKind::Anr
        );
    }

    #[test]
    fn a_report_that_does_not_parse_is_still_a_crash_named_by_its_file() {
        let found = crash_of(&report(
            "XCTestTesting.2026-12-02-10:10:00.spindump.txt",
            b"spindump \xff not json",
        ));
        assert_eq!(found.kind, CrashKind::Crash);
        assert_eq!(found.process, "XCTestTesting");
        assert_eq!(found.pid, None);
        assert_eq!(
            found.at,
            at("2026-12-02T01:00:00Z").timestamp_millis() as u64
        );
        assert!(!found.summary.is_empty() && found.summary.len() < 200);
        assert_eq!(
            crash_of(&report("My-App.v2-2026-12-02-153512.ips", b"")).process,
            "My-App.v2"
        );
        assert_eq!(crash_of(&report("", b"")).process, "unknown");
    }

    #[test]
    fn a_huge_crashed_thread_is_cut_at_a_line_within_the_limit() {
        let frames: Vec<String> = (0..5000)
            .map(|i| {
                format!(
                    r#"{{"imageIndex":0,"imageOffset":{i},"symbol":"{}"}}"#,
                    "f".repeat(400)
                )
            })
            .collect();
        let body = format!(
            r#"{{"faultingThread":0,"threads":[{{"frames":[{}]}}],"usedImages":[{{"name":"Shop"}}]}}"#,
            frames.join(",")
        );
        let bytes = format!("{{\"app_name\":\"Shop\"}}\n{body}");
        let found = crash_of(&report("Shop.ips", bytes.as_bytes()));
        assert!(found.summary.len() <= crate::crash_watch::MAX_SUMMARY);
        assert!(found.summary.lines().last().unwrap().ends_with('f'));
    }

    #[test]
    fn a_very_long_session_id_still_gives_short_names_and_ids() {
        let dir = tempfile::tempdir().unwrap();
        let long = "s".repeat(400);
        let report = Report {
            name: "A.ips".into(),
            at: at("2026-11-21T04:12:02Z"),
            bytes: b"x".to_vec(),
        };
        let other = Report {
            name: "A.ips".into(),
            at: at("2026-11-21T04:12:02Z"),
            bytes: b"x".to_vec(),
        };
        let a = specs(&[report], dir.path(), &long, "U1").unwrap();
        let b = specs(&[other], dir.path(), &format!("{long}x"), "U1").unwrap();
        assert!(a[0].request_id.len() <= 128);
        assert_ne!(a[0].request_id, b[0].request_id);
        assert!(a[0].path.file_name().unwrap().len() < 128);
        assert!(a[0].path.exists());
    }
}

/// On a real iPhone: `XENON_TEST_IOS_UDID=<udid> cargo test -p xenon-node --lib crash_reports -- --ignored`.
#[cfg(test)]
mod real_device {
    use super::*;

    #[tokio::test]
    #[ignore]
    async fn lists_and_reads_a_real_phones_recent_reports() {
        let udid = std::env::var("XENON_TEST_IOS_UDID").expect("XENON_TEST_IOS_UDID");
        let mut folder = UsbFolder::new(&udid);
        let started = std::time::Instant::now();
        let entries = folder.list().await.unwrap();
        let listed = started.elapsed();
        let to = Utc::now();
        let from = to - chrono::Duration::days(2);
        let kept = collect(&mut folder, from, to).await.unwrap();
        eprintln!(
            "{} entries listed in {listed:?}; {} reports of the last two days in {:?}: {:?}",
            entries.len(),
            kept.len(),
            started.elapsed(),
            kept.iter()
                .map(|r| (&r.name, r.at, r.bytes.len()))
                .collect::<Vec<_>>()
        );
        assert!(!entries.is_empty());
    }

    #[test]
    fn only_a_cut_connection_or_a_vanished_device_counts_as_a_re_enumeration() {
        let cut = |m: &str| cut_by_re_enumeration(&anyhow::anyhow!("{m}"));
        assert!(cut("crash report service: bad device"));
        assert!(cut("device socket io failed"));
        assert!(cut("usbmuxd does not list the device: device not found"));
        assert!(cut("Connection reset by peer (os error 54)"));
        assert!(!cut("crash report service: invalid pairing record"));
        assert!(!cut("afc: object not found"));
    }
}
