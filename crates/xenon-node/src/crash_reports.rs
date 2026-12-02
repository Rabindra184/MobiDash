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
use xenon_proto::ArtifactKind;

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
}
