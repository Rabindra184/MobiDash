//! CPU and memory of an Appium session (docs/adr/0035), the plugin's sampler ported.
//!
//! Android: one `adb shell` call every 2 s reads `/proc/stat`, `/proc/meminfo` and, for the app
//! under test, `/proc/<pid>/stat` (its CPU ticks) and `VmRSS`. CPU is a share of the whole
//! device between two samples; an app that restarted (a new pid) gives no CPU for that sample,
//! never a spike. The app is the session's `appPackage`, else the foreground app, read every
//! 10 s; a package name only ever reaches the shell after a strict check.
//!
//! Samples go to the Hub in batches (`session.metrics`) every 10 s and once more when the
//! session ends; only for a session whose `automation.start` asked, so an older Hub never gets a
//! message it does not know. Sampling takes no device lock and never fails the session.

use crate::artifacts::Uploads;
use anyhow::{anyhow, bail, Result};
use serde_json::{Map, Value};
use std::collections::VecDeque;
use std::sync::Arc;
use std::time::Duration;
use tokio::process::Command as Process;
use tokio::sync::watch;
use tokio::time::timeout;
use tracing::{info, warn};
use xenon_proto::{Body, MetricSample, SessionMetrics};

/// Listed in `supported_commands` by a Node that samples sessions.
pub const CAPABILITY: &str = "session.metrics";
pub const SAMPLE_INTERVAL: Duration = Duration::from_secs(2);
const SAMPLES_PER_BATCH: usize = 5;
const FOREGROUND_REFRESH: Duration = Duration::from_secs(10);
const SHELL_TIMEOUT: Duration = Duration::from_secs(5);
/// Kept while the Hub is unreachable: 30 minutes at 2 s.
const MAX_BUFFERED: usize = 900;
const MAX_FAILURES: u32 = 5;

/// What `automation.start` asked for in `metrics`.
#[derive(Debug, Clone, Default)]
pub struct MetricsRequest {
    pub app_package: Option<String>,
}

/// A Java package name, as Android allows: nothing else reaches the device's shell.
pub fn valid_package(name: &str) -> bool {
    let parts: Vec<&str> = name.split('.').collect();
    name.len() <= 255
        && parts.len() >= 2
        && parts.iter().all(|p| {
            let mut chars = p.chars();
            matches!(chars.next(), Some(c) if c.is_ascii_alphabetic())
                && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
        })
}

pub fn parse_request(params: &Map<String, Value>) -> Result<Option<MetricsRequest>> {
    let Some(metrics) = params.get("metrics") else {
        return Ok(None);
    };
    let metrics = metrics
        .as_object()
        .ok_or_else(|| anyhow!("metrics must be an object"))?;
    let app_package = match metrics.get("app_package") {
        None | Some(Value::Null) => None,
        Some(Value::String(p)) if valid_package(p) => Some(p.clone()),
        Some(_) => bail!("metrics.app_package must be an Android package name"),
    };
    Ok(Some(MetricsRequest { app_package }))
}

/// The one shell script a sample runs; `package` has passed [`valid_package`].
pub fn android_script(package: Option<&str>) -> String {
    let mut script =
        String::from("head -1 /proc/stat; grep -e ^MemTotal: -e ^MemAvailable: /proc/meminfo");
    if let Some(p) = package.filter(|p| valid_package(p)) {
        script.push_str(&format!(
            "; p=$(pidof {p} | cut -d' ' -f1); echo \"pid=$p\"; if [ -n \"$p\" ]; then echo \"stat=$(cut -d' ' -f14,15 /proc/$p/stat)\"; grep VmRSS /proc/$p/status; fi"
        ));
    }
    script
}

/// One reading of the counters.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Raw {
    pub cpu_total: u64,
    pub cpu_idle: u64,
    pub mem_total_kb: Option<u64>,
    pub mem_available_kb: Option<u64>,
    pub pid: Option<u32>,
    pub app_jiffies: Option<u64>,
    pub app_rss_kb: Option<u64>,
}

/// The output of [`android_script`]; None without a CPU line.
pub fn parse_android(output: &str) -> Option<Raw> {
    let mut raw = Raw::default();
    let mut cpu = false;
    for line in output.lines().map(|l| l.trim_end_matches('\r').trim()) {
        if let Some(rest) = line.strip_prefix("cpu ") {
            let fields: Vec<u64> = rest
                .split_whitespace()
                .filter_map(|f| f.parse().ok())
                .collect();
            if fields.len() < 4 {
                return None;
            }
            raw.cpu_total = fields.iter().take(8).sum();
            raw.cpu_idle = fields[3] + fields.get(4).copied().unwrap_or(0);
            cpu = true;
        } else if let Some(rest) = line.strip_prefix("MemTotal:") {
            raw.mem_total_kb = rest.split_whitespace().next().and_then(|v| v.parse().ok());
        } else if let Some(rest) = line.strip_prefix("MemAvailable:") {
            raw.mem_available_kb = rest.split_whitespace().next().and_then(|v| v.parse().ok());
        } else if let Some(rest) = line.strip_prefix("pid=") {
            raw.pid = rest.trim().parse().ok();
        } else if let Some(rest) = line.strip_prefix("stat=") {
            let ticks: Vec<u64> = rest
                .split_whitespace()
                .filter_map(|f| f.parse().ok())
                .collect();
            if ticks.len() == 2 {
                raw.app_jiffies = Some(ticks[0] + ticks[1]);
            }
        } else if let Some(rest) = line.strip_prefix("VmRSS:") {
            raw.app_rss_kb = rest.split_whitespace().next().and_then(|v| v.parse().ok());
        }
    }
    cpu.then_some(raw)
}

fn round1(x: f64) -> f64 {
    (x * 10.0).round() / 10.0
}

fn pct(x: f64) -> f64 {
    round1((x * 100.0).clamp(0.0, 100.0))
}

/// A sample from two readings; the first reading has no CPU.
pub fn derive(prev: Option<&Raw>, now: &Raw, at: u64, app: Option<&str>) -> MetricSample {
    let mut sample = MetricSample {
        at,
        ..Default::default()
    };
    if let Some(prev) = prev {
        let total = now.cpu_total.saturating_sub(prev.cpu_total);
        if total > 0 {
            let idle = now.cpu_idle.saturating_sub(prev.cpu_idle);
            sample.device_cpu_pct = Some(pct(1.0 - idle as f64 / total as f64));
            // The same process only: a restarted app has no CPU for this sample, not a spike.
            if let (Some(a), Some(b), true) = (
                prev.app_jiffies,
                now.app_jiffies,
                prev.pid == now.pid && now.pid.is_some(),
            ) {
                sample.app_cpu_pct = Some(pct(b.saturating_sub(a) as f64 / total as f64));
            }
        }
    }
    if let (Some(total), Some(available)) = (now.mem_total_kb, now.mem_available_kb) {
        sample.device_mem_mb = Some(round1(total.saturating_sub(available) as f64 / 1024.0));
        sample.device_mem_total_mb = Some(round1(total as f64 / 1024.0));
    }
    if now.pid.is_some() {
        sample.app_mem_mb = now.app_rss_kb.map(|kb| round1(kb as f64 / 1024.0));
        sample.app_id = app.map(String::from);
    }
    sample
}

/// The foreground app from `dumpsys activity activities`, if its name is a valid package.
pub fn foreground_package(dumpsys: &str) -> Option<String> {
    for line in dumpsys.lines() {
        let line = line.trim();
        let Some(rest) = ["topResumedActivity", "mResumedActivity"]
            .iter()
            .find_map(|k| line.strip_prefix(k))
        else {
            continue;
        };
        // `=ActivityRecord{1a2b u0 com.example/.Main t12}` or `: ActivityRecord{...}`
        // `=null` on a display with nothing resumed: look further.
        let record = rest.trim_start_matches([':', '=', ' ']);
        let Some(package) = record
            .strip_prefix("ActivityRecord{")
            .and_then(|inner| inner.split_whitespace().nth(2))
            .and_then(|component| component.split('/').next())
        else {
            continue;
        };
        if valid_package(package) {
            return Some(package.to_string());
        }
    }
    None
}

async fn shell(adb: &str, udid: &str, script: &str) -> Result<String> {
    let out = timeout(
        SHELL_TIMEOUT,
        Process::new(adb)
            .args(["-s", udid, "shell", script])
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(|_| anyhow!("adb shell timed out"))??;
    if !out.status.success() {
        bail!("adb shell failed");
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Sends batches to the Hub, keeping what could not be sent (bounded) for the next try.
struct Outbox {
    session_id: String,
    udid: String,
    uploads: Arc<Uploads>,
    pending: VecDeque<MetricSample>,
}

impl Outbox {
    fn push(&mut self, sample: MetricSample) {
        if self.pending.len() >= MAX_BUFFERED {
            self.pending.pop_front();
        }
        self.pending.push_back(sample);
    }

    fn flush(&mut self, last: bool) {
        loop {
            if self.pending.is_empty() && !last {
                return;
            }
            let take = self.pending.len().min(120);
            let samples: Vec<MetricSample> = self.pending.iter().take(take).cloned().collect();
            let end = last && take == self.pending.len();
            let body = Body::SessionMetrics(SessionMetrics {
                session_id: self.session_id.clone(),
                device_udid: self.udid.clone(),
                sent_at: now_ms(),
                samples,
                r#final: end.then_some(true),
            });
            if !self.uploads.send(body) {
                return; // not connected: kept for the next flush
            }
            self.pending.drain(..take);
            if end || self.pending.is_empty() && !last {
                return;
            }
        }
    }
}

/// A running sampler; stopping it sends the last batch.
pub struct Sampler {
    stop: watch::Sender<bool>,
    done: tokio::task::JoinHandle<()>,
}

impl Sampler {
    pub async fn stop(self) {
        let _ = self.stop.send(true);
        let _ = timeout(Duration::from_secs(5), self.done).await;
    }

    /// Sample an Android device until stopped.
    pub fn android(
        adb: String,
        udid: String,
        session_id: String,
        request: MetricsRequest,
        uploads: Arc<Uploads>,
    ) -> Self {
        let (stop, mut stopped) = watch::channel(false);
        let done = tokio::spawn(async move {
            let mut outbox = Outbox {
                session_id: session_id.clone(),
                udid: udid.clone(),
                uploads,
                pending: VecDeque::new(),
            };
            let mut prev: Option<Raw> = None;
            let mut foreground: Option<(String, tokio::time::Instant)> = None;
            let mut failures = 0u32;
            let mut since_flush = 0usize;
            let mut tick = tokio::time::interval(SAMPLE_INTERVAL);
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            info!(
                device = udid,
                session = session_id,
                "sampling CPU and memory"
            );
            loop {
                tokio::select! {
                    _ = stopped.changed() => break,
                    _ = tick.tick() => {}
                }
                if failures >= MAX_FAILURES {
                    continue;
                }
                let package = match &request.app_package {
                    Some(p) => Some(p.clone()),
                    None => {
                        let stale = foreground
                            .as_ref()
                            .is_none_or(|(_, at)| at.elapsed() >= FOREGROUND_REFRESH);
                        if stale {
                            let found = shell(&adb, &udid, "dumpsys activity activities | grep -E 'topResumedActivity|mResumedActivity'")
                                .await
                                .ok()
                                .and_then(|out| foreground_package(&out));
                            foreground = found.map(|p| (p, tokio::time::Instant::now()));
                        }
                        foreground.as_ref().map(|(p, _)| p.clone())
                    }
                };
                match shell(&adb, &udid, &android_script(package.as_deref()))
                    .await
                    .ok()
                    .and_then(|o| parse_android(&o))
                {
                    Some(raw) => {
                        failures = 0;
                        outbox.push(derive(prev.as_ref(), &raw, now_ms(), package.as_deref()));
                        prev = Some(raw);
                    }
                    None => {
                        failures += 1;
                        if failures >= MAX_FAILURES {
                            warn!(
                                device = udid,
                                "CPU and memory sampling stopped: the device did not answer"
                            );
                        }
                    }
                }
                since_flush += 1;
                if since_flush >= SAMPLES_PER_BATCH {
                    since_flush = 0;
                    outbox.flush(false);
                }
            }
            outbox.flush(true);
        });
        Sampler { stop, done }
    }
}

fn plist_number(dict: &plist::Dictionary, keys: &[&str]) -> Option<f64> {
    keys.iter()
        .find_map(|k| dict.get(k))
        .and_then(|v| {
            v.as_real()
                .or_else(|| v.as_signed_integer().map(|i| i as f64))
        })
        .filter(|n| n.is_finite())
}

/// The cores a sysmontap row's load is summed over: the row's own count (`EnabledCPUs`,
/// `CPUCount`), else the phone's hardware information.
fn ios_cores(row: &plist::Dictionary, hardware: Option<f64>) -> Option<f64> {
    plist_number(row, &["EnabledCPUs", "CPUCount"])
        .or(hardware)
        .filter(|c| *c >= 1.0)
}

/// Device CPU % from a sysmontap row: `SystemCPUUsage.CPU_TotalLoad` is summed over the cores, so
/// it is divided by them. None without a load or a core count: never a guess.
pub fn ios_cpu(row: &plist::Dictionary, hardware_cores: Option<f64>) -> Option<f64> {
    let usage = row.get("SystemCPUUsage")?.as_dictionary()?;
    let load = plist_number(usage, &["CPU_TotalLoad"])?;
    let cores = ios_cores(row, hardware_cores)?;
    Some(round1((load / cores).clamp(0.0, 100.0)))
}

impl Sampler {
    /// Sample an iPhone's device CPU through the instruments `sysmontap` service until stopped.
    /// Memory and app figures are not read on iOS (the plugin reads none either).
    pub fn ios(
        udid: String,
        session_id: String,
        _request: MetricsRequest,
        uploads: Arc<Uploads>,
    ) -> Self {
        let (stop, stopped) = watch::channel(false);
        let (finished, done_rx) = tokio::sync::oneshot::channel::<()>();
        let thread_udid = udid.clone();
        let spawned = std::thread::Builder::new()
            .name(format!("metrics-{udid}"))
            .spawn(move || {
                let runtime = match tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                {
                    Ok(r) => r,
                    Err(e) => {
                        warn!(error = %e, "CPU sampling not started");
                        return;
                    }
                };
                runtime.block_on(ios_loop(thread_udid, session_id, uploads, stopped));
                let _ = finished.send(());
            });
        if let Err(e) = spawned {
            warn!(device = udid, error = %e, "CPU sampling not started");
        }
        let done = tokio::spawn(async move {
            let _ = done_rx.await;
        });
        Sampler { stop, done }
    }
}

async fn ios_loop(
    udid: String,
    session_id: String,
    uploads: Arc<Uploads>,
    mut stopped: watch::Receiver<bool>,
) {
    let mut outbox = Outbox {
        session_id: session_id.clone(),
        udid: udid.clone(),
        uploads,
        pending: VecDeque::new(),
    };
    let mut failures = 0u32;
    info!(device = udid, session = session_id, "sampling CPU");
    while failures < MAX_FAILURES && !*stopped.borrow() {
        let outcome = tokio::select! {
            _ = stopped.changed() => break,
            r = ios_tap(&udid, &mut outbox) => r,
        };
        if let Err(e) = outcome {
            failures += 1;
            warn!(device = udid, error = %e, "CPU sampling interrupted");
            tokio::select! {
                _ = stopped.changed() => break,
                _ = tokio::time::sleep(SAMPLE_INTERVAL) => {}
            }
        }
    }
    if failures >= MAX_FAILURES {
        warn!(
            device = udid,
            "CPU sampling stopped: the phone did not answer"
        );
    }
    outbox.flush(true);
}

/// One sysmontap connection, pushing samples into the outbox until it fails. Its messages are read
/// here rather than through idevice's `next_sample`, which keeps one row of each message and drops
/// the rest (on the test phone the CPU row was usually among those dropped) and the row-level core
/// count with them.
async fn ios_tap(udid: &str, outbox: &mut Outbox) -> Result<()> {
    use idevice::core_device_proxy::CoreDeviceProxy;
    use idevice::dvt::device_info::DeviceInfoClient;
    use idevice::dvt::message::AuxValue;
    use idevice::dvt::remote_server::RemoteServerClient;
    use idevice::provider::RsdProvider;
    use idevice::rsd::RsdHandshake;
    use idevice::{IdeviceService, RsdService};
    use plist::Value;

    let provider = crate::ios_device::provider(udid).await?;
    let proxy = CoreDeviceProxy::connect(&provider).await.map_err(|e| {
        anyhow!("CoreDeviceProxy (is Developer Mode on and the phone unlocked?): {e}")
    })?;
    let port = proxy.tunnel_info().server_rsd_port;
    let mut handle = proxy
        .create_software_tunnel()
        .map_err(|e| anyhow!("tunnel: {e}"))?
        .to_async_handle();
    let stream = handle
        .connect_to_service_port(port)
        .await
        .map_err(|e| anyhow!("RSD: {e}"))?;
    let mut handshake = RsdHandshake::new(stream)
        .await
        .map_err(|e| anyhow!("RSD handshake: {e}"))?;
    let mut server = RemoteServerClient::connect_rsd(&mut handle, &mut handshake)
        .await
        .map_err(|e| anyhow!("instruments service: {e}"))?;
    server
        .read_message(0)
        .await
        .map_err(|e| anyhow!("instruments service: {e}"))?;

    // The core count, in case the rows do not carry one.
    let hardware_cores = match DeviceInfoClient::new(&mut server).await {
        Ok(mut info) => match info.hardware_information().await {
            Ok(hw) => {
                let keys: Vec<&str> = hw.keys().map(String::as_str).collect();
                info!(device = udid, ?keys, "instruments hardware fields");
                plist_number(&hw, &["numberOfCpus", "numberOfPhysicalCpus"])
            }
            Err(e) => {
                warn!(device = udid, error = %e, "no hardware information");
                None
            }
        },
        Err(e) => {
            warn!(device = udid, error = %e, "no device information service");
            None
        }
    };

    let mut tap = server
        .make_channel("com.apple.instruments.server.services.sysmontap")
        .await
        .map_err(|e| anyhow!("sysmontap: {e}"))?;
    let interval = SAMPLE_INTERVAL.as_millis() as i64;
    let mut config = plist::Dictionary::new();
    config.insert("ur".into(), Value::Integer(interval.into()));
    config.insert("bm".into(), Value::Integer(0.into()));
    config.insert(
        "procAttrs".into(),
        Value::Array(vec![Value::String("pid".into())]),
    );
    // As idevice's own client sends it: the phone closes the connection on an empty list.
    config.insert(
        "sysAttrs".into(),
        Value::Array(vec![Value::String("vmFreeCount".into())]),
    );
    config.insert("cpuUsage".into(), Value::Boolean(true));
    config.insert("physFootprint".into(), Value::Boolean(true));
    config.insert(
        "sampleInterval".into(),
        Value::Integer((interval * 1_000_000).into()),
    );
    tap.call_method(
        Some(Value::String("setConfig:".into())),
        Some(vec![AuxValue::archived_value(Value::Dictionary(config))]),
        false,
    )
    .await
    .map_err(|e| anyhow!("sysmontap config: {e}"))?;
    tap.call_method(Some(Value::String("start".into())), None, false)
        .await
        .map_err(|e| anyhow!("sysmontap start: {e}"))?;

    let mut since_flush = 0usize;
    let mut logged = false;
    loop {
        let message = timeout(Duration::from_secs(10), tap.read_message())
            .await
            .map_err(|_| anyhow!("sysmontap sent nothing for 10 s"))?
            .map_err(|e| anyhow!("sysmontap: {e}"))?;
        let rows = match message.data {
            Some(Value::Array(rows)) => rows,
            Some(Value::Dictionary(row)) => vec![Value::Dictionary(row)],
            _ => continue,
        };
        for row in rows {
            let Some(row) = row.into_dictionary() else {
                continue;
            };
            if !row.contains_key("SystemCPUUsage") {
                continue;
            }
            if !logged {
                logged = true;
                // Names only, to tell which fields this iOS version sends.
                let keys: Vec<&str> = row.keys().map(String::as_str).collect();
                info!(
                    device = udid,
                    ?keys,
                    ?hardware_cores,
                    "sysmontap row fields"
                );
            }
            let Some(cpu) = ios_cpu(&row, hardware_cores) else {
                continue;
            };
            outbox.push(MetricSample {
                at: now_ms(),
                device_cpu_pct: Some(cpu),
                ..Default::default()
            });
            since_flush += 1;
            if since_flush >= SAMPLES_PER_BATCH {
                since_flush = 0;
                outbox.flush(false);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const OUT: &str = "cpu  1000 0 500 8000 500 0 0 0 0 0\r\nMemTotal:        5778528 kB\nMemAvailable:    2850000 kB\npid=4321\nstat=300 100\nVmRSS:\t  185600 kB\n";

    #[test]
    fn checks_package_names_before_the_shell() {
        assert!(valid_package("com.example.app"));
        assert!(valid_package("com.android.settings"));
        assert!(!valid_package("settings"));
        assert!(!valid_package("com.example;reboot"));
        assert!(!valid_package("com.$(id).x"));
        assert!(!valid_package("com..x"));
        assert!(!android_script(Some("a;b.c")).contains("pidof"));
        assert!(android_script(Some("com.example.app")).contains("pidof com.example.app"));
        let params = serde_json::json!({"metrics": {"app_package": "x; rm -rf /"}});
        assert!(parse_request(params.as_object().unwrap()).is_err());
    }

    #[test]
    fn reads_proc_and_derives_shares_of_the_device() {
        let first = parse_android(OUT).unwrap();
        assert_eq!(first.cpu_total, 10_000);
        assert_eq!(first.cpu_idle, 8_500);
        assert_eq!(first.pid, Some(4321));
        assert_eq!(first.app_jiffies, Some(400));
        let s0 = derive(None, &first, 1, Some("com.example.app"));
        assert_eq!(s0.device_cpu_pct, None, "no CPU on the first sample");
        assert_eq!(s0.device_mem_total_mb, Some(5643.1));
        assert_eq!(s0.app_mem_mb, Some(181.3));
        let mut next = first.clone();
        next.cpu_total += 1000;
        next.cpu_idle += 600;
        next.app_jiffies = Some(450);
        let s1 = derive(Some(&first), &next, 2, Some("com.example.app"));
        assert_eq!(s1.device_cpu_pct, Some(40.0));
        assert_eq!(s1.app_cpu_pct, Some(5.0));
        // The app restarted: no app CPU, not a spike.
        let mut restarted = next.clone();
        restarted.cpu_total += 1000;
        restarted.pid = Some(9999);
        restarted.app_jiffies = Some(10);
        assert_eq!(derive(Some(&next), &restarted, 3, None).app_cpu_pct, None);
        assert!(parse_android("nothing").is_none());
    }

    fn outbox(uploads: Arc<Uploads>) -> Outbox {
        Outbox {
            session_id: "s1".into(),
            udid: "pixel".into(),
            uploads,
            pending: VecDeque::new(),
        }
    }

    fn sent(rx: &mut tokio::sync::mpsc::Receiver<Body>) -> Vec<SessionMetrics> {
        let mut out = vec![];
        while let Ok(Body::SessionMetrics(m)) = rx.try_recv() {
            out.push(m);
        }
        out
    }

    #[tokio::test]
    async fn keeps_samples_while_disconnected_and_marks_the_last_batch() {
        let uploads = Arc::new(Uploads::new().unwrap());
        let mut pending = outbox(uploads.clone());
        for at in 0..(MAX_BUFFERED as u64 + 10) {
            pending.push(MetricSample {
                at,
                ..Default::default()
            });
        }
        pending.flush(false);
        assert_eq!(
            pending.pending.len(),
            MAX_BUFFERED,
            "bounded, kept for later"
        );
        assert_eq!(
            pending.pending.front().unwrap().at,
            10,
            "oldest dropped first"
        );

        let (tx, mut rx) = tokio::sync::mpsc::channel(64);
        uploads.attach(tx);
        pending.flush(false);
        let batches = sent(&mut rx);
        assert_eq!(
            batches.iter().map(|b| b.samples.len()).sum::<usize>(),
            MAX_BUFFERED
        );
        assert!(batches
            .iter()
            .all(|b| b.samples.len() <= 120 && b.r#final.is_none()));
        assert!(pending.pending.is_empty());

        pending.push(MetricSample {
            at: 5_000,
            ..Default::default()
        });
        pending.flush(true);
        let last = sent(&mut rx);
        assert_eq!(last.len(), 1);
        assert_eq!(last[0].r#final, Some(true));
        assert_eq!(last[0].samples.len(), 1);
        // Nothing left: the end still says so, with an empty batch.
        pending.flush(true);
        assert_eq!(sent(&mut rx)[0].samples.len(), 0);
    }

    #[test]
    fn reads_ios_cpu_as_a_share_of_all_cores() {
        let mut usage = plist::Dictionary::new();
        usage.insert("CPU_TotalLoad".into(), plist::Value::Real(150.0));
        let mut row = plist::Dictionary::new();
        row.insert("SystemCPUUsage".into(), plist::Value::Dictionary(usage));
        // No count anywhere: no figure, rather than one six times too high.
        assert_eq!(ios_cpu(&row, None), None);
        assert_eq!(ios_cpu(&row, Some(6.0)), Some(25.0));
        row.insert("EnabledCPUs".into(), plist::Value::Integer(3.into()));
        assert_eq!(
            ios_cpu(&row, Some(6.0)),
            Some(50.0),
            "the row's own count first"
        );
        assert_eq!(ios_cpu(&plist::Dictionary::new(), Some(6.0)), None);
    }

    #[test]
    fn finds_the_foreground_app() {
        let a =
            "  topResumedActivity=ActivityRecord{1a2b3c u0 com.android.settings/.Settings t25}\n";
        assert_eq!(
            foreground_package(a).as_deref(),
            Some("com.android.settings")
        );
        let b = "    mResumedActivity: ActivityRecord{9f u0 com.sec.android.app.launcher/.activities.LauncherActivity t1}";
        assert_eq!(
            foreground_package(b).as_deref(),
            Some("com.sec.android.app.launcher")
        );
        assert_eq!(foreground_package("nothing here"), None);
    }
}
