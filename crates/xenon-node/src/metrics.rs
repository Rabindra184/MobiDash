//! CPU and memory of an Appium session (docs/adr/0035), the plugin's sampler ported.
//!
//! Android: one `adb shell` call every 2 s reads `/proc/stat`, `/proc/meminfo` and, for the app
//! under test, `/proc/<pid>/stat` (its CPU ticks) and `VmRSS`. CPU is a share of the whole
//! device between two samples; an app that restarted (a new pid) gives no CPU for that sample,
//! never a spike. The app is the session's `appPackage`, else the foreground app, read every
//! 10 s; a package name only ever reaches the shell after a strict check.
//!
//! iOS: the instruments `sysmontap` service, the device's CPU and, when the session names its app
//! (`metrics.app_bundle_id`), that app's CPU and memory (its pid from process control).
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
    /// The iOS app whose CPU and memory are sampled (`appium:bundleId`).
    pub app_bundle_id: Option<String>,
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
    let app_bundle_id = match metrics.get("app_bundle_id") {
        None | Some(Value::Null) => None,
        Some(Value::String(b)) if crate::apps::valid_package_id(xenon_proto::Platform::Ios, b) => {
            Some(b.clone())
        }
        Some(_) => bail!("metrics.app_bundle_id must be an iOS bundle id"),
    };
    Ok(Some(MetricsRequest {
        app_package,
        app_bundle_id,
    }))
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

/// The app's CPU % (a share of the whole device, as on Android) and memory in MB from a
/// sysmontap `Processes` row read with `APP_PROC_ATTRS`: `cpuUsage` is summed over the cores like
/// the device's load, `physFootprint` is bytes (what Xcode's memory gauge shows). None when the
/// pid is not in the row; a figure the phone left null (a process's first sample) is None.
pub fn ios_app_figures(
    processes: &plist::Dictionary,
    pid: i64,
    cores: Option<f64>,
) -> Option<(Option<f64>, Option<f64>)> {
    let entry = processes.get(&pid.to_string())?.as_array()?;
    let number = |v: Option<&plist::Value>| {
        v.and_then(|v| {
            v.as_real()
                .or_else(|| v.as_signed_integer().map(|i| i as f64))
                .or_else(|| v.as_unsigned_integer().map(|i| i as f64))
        })
        .filter(|n| n.is_finite() && *n >= 0.0)
    };
    let cpu = number(entry.get(1))
        .zip(cores.filter(|c| *c >= 1.0))
        .map(|(load, cores)| round1((load / cores).clamp(0.0, 100.0)));
    let mem = number(entry.get(2)).map(|bytes| round1(bytes / 1_048_576.0));
    Some((cpu, mem))
}

/// What sysmontap is asked for per process when an app is followed, in this order.
const APP_PROC_ATTRS: [&str; 3] = ["pid", "cpuUsage", "physFootprint"];
const PROCESS_CONTROL: &str = "com.apple.instruments.server.services.processcontrol";
/// How often the app's pid is asked again while it runs (it may restart); every sample until then.
const PID_REFRESH: Duration = Duration::from_secs(10);

/// A channel's number, from its debug form (idevice keeps it private). A channel handle borrows
/// its connection, so two channels on one connection are addressed by number.
fn channel_code(debug: &str) -> Option<i32> {
    let tail = debug.rsplit("channel: ").next()?;
    let digits: String = tail.chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse().ok()
}

/// The pid of a running app from process control's answer; None when it is not running (0).
fn pid_from(reply: Option<plist::Value>) -> Option<i64> {
    reply?.as_signed_integer().filter(|pid| *pid > 0)
}

/// The app an iOS sampler follows.
struct AppTrack {
    bundle: String,
    /// Its pid while it runs, from process control.
    pid: Option<i64>,
    /// Its last memory figure, with the pid it was read for.
    last_mem: Option<(i64, f64)>,
    /// A pid process control confirmed after it went missing from a row: still running, so
    /// suspended. Until confirmed a missing pid may be a process that died.
    idle_pid: Option<i64>,
    /// Ask process control again before the next row: the pid went missing.
    recheck: bool,
}

impl AppTrack {
    fn new(bundle: String) -> Self {
        AppTrack {
            bundle,
            pid: None,
            last_mem: None,
            idle_pid: None,
            recheck: false,
        }
    }
}

/// A row's interval in Mach time, when it carries one.
fn row_interval(row: &plist::Dictionary) -> Option<(u64, u64)> {
    let at = |k: &str| row.get(k).and_then(|v| v.as_unsigned_integer());
    Some((at("StartMachAbsTime")?, at("EndMachAbsTime")?))
}

/// Whether a processes row belongs with a load row. On iOS 27 each load row's end falls inside
/// its processes row's interval, which ends a few tens of milliseconds later. Without stamps on
/// both, they are taken in the order they came.
fn same_interval(load: Option<(u64, u64)>, processes: Option<(u64, u64)>) -> bool {
    match (load, processes) {
        (Some((_, end)), Some((p_start, p_end))) => p_start <= end && end <= p_end,
        _ => true,
    }
}

/// A load sample waiting for its processes row.
struct PendingLoad {
    sample: MetricSample,
    cores: Option<f64>,
    interval: Option<(u64, u64)>,
}

/// The rows of a sysmontap connection made into samples. On iOS 27 the device's load and the
/// processes come in separate rows, so when an app is followed a load row and its processes row
/// are paired by their intervals, whichever comes first. Kept across reconnections, so a sample
/// still waiting is sent rather than lost.
struct IosRows {
    hardware_cores: Option<f64>,
    since_flush: usize,
    logged: bool,
    /// The first load row of a connection is not a load over an interval (on iOS 27 it read 100%,
    /// or 0 over one core): skipped, as the first Android sample has no CPU.
    started: bool,
    /// The app the session names; followed on each connection that can.
    bundle: Option<String>,
    app: Option<AppTrack>,
    load: Option<PendingLoad>,
    processes: Option<(plist::Dictionary, Option<(u64, u64)>)>,
}

impl IosRows {
    fn new(bundle: Option<String>) -> Self {
        IosRows {
            hardware_cores: None,
            since_flush: 0,
            logged: false,
            started: false,
            app: bundle.clone().map(AppTrack::new),
            bundle,
            load: None,
            processes: None,
        }
    }

    /// A new connection: what was waiting is sent without app figures, and its first load row is
    /// skipped again. `following` is false when this connection could not follow the app.
    fn reconnect(&mut self, hardware_cores: Option<f64>, following: bool, outbox: &mut Outbox) {
        self.finish(outbox);
        self.hardware_cores = hardware_cores;
        self.started = false;
        // A pid is asked again on every connection; the last footprint is kept for its pid.
        let last_mem = self.app.as_ref().and_then(|a| a.last_mem);
        self.app = following
            .then(|| self.bundle.clone())
            .flatten()
            .map(|bundle| AppTrack {
                last_mem,
                ..AppTrack::new(bundle)
            });
    }

    /// Sends a load sample still waiting for its processes row, without app figures.
    fn finish(&mut self, outbox: &mut Outbox) {
        if let Some(load) = self.load.take() {
            self.push(load.sample, outbox);
        }
        self.processes = None;
    }

    fn push(&mut self, sample: MetricSample, outbox: &mut Outbox) {
        outbox.push(sample);
        self.since_flush += 1;
        if self.since_flush >= SAMPLES_PER_BATCH {
            self.since_flush = 0;
            outbox.flush(false);
        }
    }

    /// A load sample with the followed app's figures from its processes row.
    fn with_app(&mut self, load: PendingLoad, processes: &plist::Dictionary) -> MetricSample {
        let mut sample = load.sample;
        let Some(app) = self.app.as_mut() else {
            return sample;
        };
        let Some(pid) = app.pid else {
            return sample;
        };
        match ios_app_figures(processes, pid, load.cores) {
            Some((cpu, mem)) => {
                sample.app_cpu_pct = cpu;
                sample.app_mem_mb = mem;
                if let Some(mem) = mem {
                    app.last_mem = Some((pid, mem));
                }
                app.idle_pid = None;
                sample.app_id = Some(app.bundle.clone());
            }
            // A row lists only the processes that ran in its interval. Once process control has
            // said the pid still runs (suspended in the background), it used no CPU and its
            // footprint is the last read for this same pid. Until then it may have died: no
            // figure, and process control is asked again.
            None if app.idle_pid == Some(pid) => {
                sample.app_cpu_pct = Some(0.0);
                sample.app_mem_mb = app.last_mem.filter(|(p, _)| *p == pid).map(|(_, m)| m);
                sample.app_id = Some(app.bundle.clone());
            }
            None => app.recheck = true,
        }
        sample
    }

    /// Process control's answer for the followed app.
    fn on_pid(&mut self, pid: Option<i64>) {
        if let Some(app) = self.app.as_mut() {
            if app.recheck && pid.is_some() && pid == app.pid {
                app.idle_pid = pid;
            }
            app.recheck = false;
            app.pid = pid;
        }
    }

    fn on_message(&mut self, data: Option<plist::Value>, udid: &str, outbox: &mut Outbox) {
        let rows = match data {
            Some(plist::Value::Array(rows)) => rows,
            Some(plist::Value::Dictionary(row)) => vec![plist::Value::Dictionary(row)],
            _ => return,
        };
        for row in rows {
            let Some(row) = row.into_dictionary() else {
                continue;
            };
            if row.contains_key("SystemCPUUsage") {
                if let Some(waiting) = self.load.take() {
                    self.push(waiting.sample, outbox); // no processes row came for it
                }
                if !self.logged {
                    self.logged = true;
                    // Names only, to tell which fields this iOS version sends.
                    let keys: Vec<&str> = row.keys().map(String::as_str).collect();
                    info!(
                        device = udid,
                        ?keys,
                        hardware_cores = ?self.hardware_cores,
                        "sysmontap row fields"
                    );
                }
                if !self.started {
                    self.started = true;
                    continue;
                }
                let Some(cpu) = ios_cpu(&row, self.hardware_cores) else {
                    continue;
                };
                let load = PendingLoad {
                    sample: MetricSample {
                        at: now_ms(),
                        device_cpu_pct: Some(cpu),
                        ..Default::default()
                    },
                    cores: ios_cores(&row, self.hardware_cores),
                    interval: row_interval(&row),
                };
                if self.app.is_none() {
                    self.push(load.sample, outbox);
                    continue;
                }
                // Its processes row may have come first.
                match self.processes.take() {
                    Some((processes, interval)) if same_interval(load.interval, interval) => {
                        let sample = self.with_app(load, &processes);
                        self.push(sample, outbox);
                    }
                    _ => self.load = Some(load),
                }
            } else if let Some(processes) = row.get("Processes").and_then(|p| p.as_dictionary()) {
                if self.app.is_none() {
                    continue;
                }
                let interval = row_interval(&row);
                match self.load.take() {
                    Some(load) if same_interval(load.interval, interval) => {
                        let sample = self.with_app(load, processes);
                        self.push(sample, outbox);
                    }
                    other => {
                        // A later interval than the waiting load: that one gets no app figures,
                        // and this row waits for its own load row.
                        if let Some(load) = other {
                            self.push(load.sample, outbox);
                        }
                        self.processes = Some((processes.clone(), interval));
                    }
                }
            }
        }
    }
}

impl Sampler {
    /// Sample an iPhone through the instruments `sysmontap` service until stopped: the device's
    /// CPU, and with `app_bundle_id` that app's CPU and memory. Device memory is not read on iOS.
    pub fn ios(
        udid: String,
        session_id: String,
        request: MetricsRequest,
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
                runtime.block_on(ios_loop(
                    thread_udid,
                    session_id,
                    request.app_bundle_id,
                    uploads,
                    stopped,
                ));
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
    bundle: Option<String>,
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
    let mut rows = IosRows::new(bundle.clone());
    info!(device = udid, session = session_id, "sampling CPU");
    while failures < MAX_FAILURES && !*stopped.borrow() {
        let outcome = tokio::select! {
            _ = stopped.changed() => break,
            r = ios_tap(&udid, bundle.as_deref(), &mut rows, &mut outbox) => r,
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
    rows.finish(&mut outbox);
    outbox.flush(true);
}

/// One sysmontap connection, pushing samples into the outbox until it fails. Its messages are read
/// here rather than through idevice's `next_sample`, which keeps one row of each message and drops
/// the rest (on the test phone the CPU row was usually among those dropped) and the row-level core
/// count with them.
async fn ios_tap(
    udid: &str,
    bundle: Option<&str>,
    rows: &mut IosRows,
    outbox: &mut Outbox,
) -> Result<()> {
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

    // The followed app's pid comes from process control on this same connection; a second
    // connection over the tunnel fails. Without it the app is not followed, the device still is.
    let control = match bundle {
        None => None,
        Some(bundle) => match server.make_channel(PROCESS_CONTROL).await {
            Ok(channel) => channel_code(&format!("{channel:?}"))
                .filter(|code| *code > 0)
                .map(|code| (bundle, code)),
            Err(e) => {
                warn!(device = udid, error = %e, "app figures off: no process control");
                None
            }
        },
    };

    let mut tap = server
        .make_channel("com.apple.instruments.server.services.sysmontap")
        .await
        .map_err(|e| anyhow!("sysmontap: {e}"))?;
    let tap_code = channel_code(&format!("{tap:?}")).filter(|code| *code > 0);
    let control = control.filter(|(_, code)| tap_code.is_some_and(|t| t != *code));
    if bundle.is_some() && control.is_none() {
        warn!(
            device = udid,
            "app figures off: channels could not be addressed"
        );
    }
    let interval = SAMPLE_INTERVAL.as_millis() as i64;
    let proc_attrs: &[&str] = if control.is_some() {
        &APP_PROC_ATTRS
    } else {
        &["pid"]
    };
    let mut config = plist::Dictionary::new();
    config.insert("ur".into(), Value::Integer(interval.into()));
    config.insert("bm".into(), Value::Integer(0.into()));
    config.insert(
        "procAttrs".into(),
        Value::Array(
            proc_attrs
                .iter()
                .map(|a| Value::String((*a).into()))
                .collect(),
        ),
    );
    // As idevice's own client sends it: the phone closes the connection on an empty list. Never
    // `vmPageSize`: on iOS 27 asking for it stops the tap.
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

    rows.reconnect(hardware_cores, control.is_some(), outbox);
    let silent = |_| anyhow!("sysmontap sent nothing for 10 s");
    match (control, tap_code) {
        (Some((bundle, control_code)), Some(tap_code)) => {
            // `tap` is not used again: the connection is read by channel number from here.
            let mut asked: Option<std::time::Instant> = None;
            // Process control failing turns app figures off for this connection, never the
            // device's CPU.
            let mut control_ok = true;
            loop {
                let (known, recheck) = rows
                    .app
                    .as_ref()
                    .map_or((false, false), |a| (a.pid.is_some(), a.recheck));
                let due = control_ok
                    && (recheck
                        || asked.is_none_or(|at| {
                            at.elapsed() >= if known { PID_REFRESH } else { SAMPLE_INTERVAL }
                        }));
                if due {
                    asked = Some(std::time::Instant::now());
                    let answer = async {
                        server
                            .call_method(
                                control_code,
                                Some(Value::String(
                                    "processIdentifierForBundleIdentifier:".into(),
                                )),
                                Some(vec![AuxValue::archived_value(Value::String(bundle.into()))]),
                                true,
                            )
                            .await
                            .map_err(|e| anyhow!("{e}"))?;
                        timeout(Duration::from_secs(10), server.read_message(control_code))
                            .await
                            .map_err(|_| anyhow!("no answer in 10 s"))?
                            .map_err(|e| anyhow!("{e}"))
                    }
                    .await;
                    match answer {
                        Ok(reply) => rows.on_pid(pid_from(reply.data)),
                        Err(e) => {
                            warn!(device = udid, error = %e, "app figures off: process control");
                            control_ok = false;
                            rows.on_pid(None);
                        }
                    }
                }
                let message = timeout(Duration::from_secs(10), server.read_message(tap_code))
                    .await
                    .map_err(silent)?
                    .map_err(|e| anyhow!("sysmontap: {e}"))?;
                rows.on_message(message.data, udid, outbox);
            }
        }
        _ => loop {
            let message = timeout(Duration::from_secs(10), tap.read_message())
                .await
                .map_err(silent)?
                .map_err(|e| anyhow!("sysmontap: {e}"))?;
            rows.on_message(message.data, udid, outbox);
        },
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
    fn takes_an_ios_bundle_id_only_when_it_is_one() {
        let ok = serde_json::json!({"metrics": {"app_bundle_id": "com.example.App-1"}});
        let request = parse_request(ok.as_object().unwrap()).unwrap().unwrap();
        assert_eq!(request.app_bundle_id.as_deref(), Some("com.example.App-1"));
        let bad = serde_json::json!({"metrics": {"app_bundle_id": "com.x; reboot"}});
        assert!(parse_request(bad.as_object().unwrap()).is_err());
        let none = serde_json::json!({"metrics": {}});
        let request = parse_request(none.as_object().unwrap()).unwrap().unwrap();
        assert!(request.app_bundle_id.is_none());
    }

    #[test]
    fn reads_an_ios_apps_cpu_over_the_cores_and_its_footprint() {
        use plist::Value;
        let mut processes = plist::Dictionary::new();
        // As iOS 27 sends it for pid, cpuUsage, physFootprint.
        processes.insert(
            "6093".into(),
            Value::Array(vec![
                Value::Integer(6093.into()),
                Value::Real(30.0),
                Value::Integer(14_042_592.into()),
            ]),
        );
        // A process's first sample: its CPU is an archived null.
        let mut null = plist::Dictionary::new();
        null.insert("$class".into(), Value::Uid(plist::Uid::new(793)));
        processes.insert(
            "7".into(),
            Value::Array(vec![
                Value::Integer(7.into()),
                Value::Dictionary(null),
                Value::Integer(1_048_576.into()),
            ]),
        );
        assert_eq!(
            ios_app_figures(&processes, 6093, Some(6.0)),
            Some((Some(5.0), Some(13.4)))
        );
        assert_eq!(
            ios_app_figures(&processes, 6093, None),
            Some((None, Some(13.4))),
            "no core count, no CPU"
        );
        assert_eq!(
            ios_app_figures(&processes, 7, Some(6.0)),
            Some((None, Some(1.0)))
        );
        assert_eq!(ios_app_figures(&processes, 42, Some(6.0)), None);
    }

    #[test]
    fn finds_a_channels_number_and_an_apps_pid() {
        assert_eq!(
            channel_code("Channel { client: RemoteServerClient { label: \"x\" }, channel: 3 }"),
            Some(3)
        );
        assert_eq!(channel_code("something else"), None);
        assert_eq!(
            pid_from(Some(plist::Value::Integer(6093.into()))),
            Some(6093)
        );
        assert_eq!(
            pid_from(Some(plist::Value::Integer(0.into()))),
            None,
            "not running"
        );
        assert_eq!(pid_from(None), None);
    }

    /// A load row and a processes row as iOS 27 sends them, with their Mach intervals.
    fn load_row(total: f64, start: u64, end: u64) -> plist::Value {
        use plist::Value;
        let mut usage = plist::Dictionary::new();
        usage.insert("CPU_TotalLoad".into(), Value::Real(total));
        let mut row = plist::Dictionary::new();
        row.insert("SystemCPUUsage".into(), Value::Dictionary(usage));
        row.insert("EnabledCPUs".into(), Value::Integer(6.into()));
        row.insert("StartMachAbsTime".into(), Value::Integer(start.into()));
        row.insert("EndMachAbsTime".into(), Value::Integer(end.into()));
        Value::Dictionary(row)
    }

    fn procs_row(app: Option<f64>, start: u64, end: u64) -> plist::Value {
        use plist::Value;
        let mut processes = plist::Dictionary::new();
        if let Some(cpu) = app {
            processes.insert(
                "50".into(),
                Value::Array(vec![
                    Value::Integer(50.into()),
                    Value::Real(cpu),
                    Value::Integer(209_715_200.into()),
                ]),
            );
        }
        let mut row = plist::Dictionary::new();
        row.insert("Processes".into(), Value::Dictionary(processes));
        row.insert("StartMachAbsTime".into(), Value::Integer(start.into()));
        row.insert("EndMachAbsTime".into(), Value::Integer(end.into()));
        Value::Dictionary(row)
    }

    fn following(pid: i64) -> IosRows {
        let mut rows = IosRows::new(Some("com.example.App".into()));
        rows.logged = true;
        rows.started = true;
        rows.on_pid(Some(pid));
        rows
    }

    /// Pins `channel_code` to idevice's own `Channel` debug form: an upgrade that changes it fails
    /// here rather than turning iOS app figures off on every phone.
    #[tokio::test]
    async fn reads_the_channel_number_from_idevices_own_debug_form() {
        let (ours, _theirs) = tokio::io::duplex(64);
        let mut client = idevice::dvt::remote_server::RemoteServerClient::new(ours);
        let root = client.root_channel();
        assert_eq!(channel_code(&format!("{root:?}")), Some(0));
    }

    #[tokio::test]
    async fn pairs_an_ios_load_row_with_the_processes_row_of_its_interval() {
        let mut out = outbox(Arc::new(Uploads::new().unwrap()));
        let mut rows = IosRows::new(Some("com.example.App".into()));
        rows.logged = true;
        rows.on_pid(Some(50));
        // The connection's first load row is skipped, with the processes row after it.
        rows.on_message(Some(load_row(600.0, 0, 10)), "iphone", &mut out);
        rows.on_message(Some(procs_row(Some(1.0), 0, 12)), "iphone", &mut out);
        assert!(out.pending.is_empty(), "first load row skipped");

        // In the order iOS 27 sends them: the load row, then its processes row.
        rows.on_message(Some(load_row(60.0, 10, 20)), "iphone", &mut out);
        assert!(out.pending.is_empty(), "waits for its processes row");
        rows.on_message(Some(procs_row(Some(12.0), 12, 21)), "iphone", &mut out);
        // The other order pairs too.
        rows.on_message(Some(procs_row(Some(6.0), 21, 31)), "iphone", &mut out);
        rows.on_message(Some(load_row(30.0, 20, 30)), "iphone", &mut out);
        let s: Vec<_> = out.pending.iter().cloned().collect();
        assert_eq!(s.len(), 2);
        assert_eq!(
            (s[0].device_cpu_pct, s[0].app_cpu_pct, s[0].app_mem_mb),
            (Some(10.0), Some(2.0), Some(200.0))
        );
        assert_eq!(s[0].app_id.as_deref(), Some("com.example.App"));
        assert_eq!(
            (s[1].device_cpu_pct, s[1].app_cpu_pct),
            (Some(5.0), Some(1.0))
        );

        // A processes row of a later interval: the waiting load is sent without app figures.
        rows.on_message(Some(load_row(6.0, 30, 40)), "iphone", &mut out);
        rows.on_message(Some(procs_row(Some(6.0), 41, 51)), "iphone", &mut out);
        assert_eq!(out.pending.len(), 3);
        assert_eq!(out.pending[2].app_cpu_pct, None);

        // A load still waiting when the session ends is sent, not lost.
        out.pending.clear();
        let mut rows = following(50);
        rows.on_message(Some(load_row(12.0, 50, 60)), "iphone", &mut out);
        rows.finish(&mut out);
        assert_eq!(out.pending.len(), 1);
        assert_eq!(out.pending[0].device_cpu_pct, Some(2.0));
    }

    #[tokio::test]
    async fn calls_a_missing_ios_app_idle_only_once_process_control_says_it_runs() {
        let mut out = outbox(Arc::new(Uploads::new().unwrap()));
        let mut rows = following(50);
        rows.on_message(Some(load_row(6.0, 0, 10)), "iphone", &mut out);
        rows.on_message(Some(procs_row(Some(12.0), 0, 11)), "iphone", &mut out);
        // Missing: it may have died, so no figure, and process control is asked again.
        rows.on_message(Some(load_row(6.0, 10, 20)), "iphone", &mut out);
        rows.on_message(Some(procs_row(None, 11, 21)), "iphone", &mut out);
        assert_eq!(out.pending[1].app_cpu_pct, None);
        assert!(out.pending[1].app_id.is_none());
        assert!(rows.app.as_ref().unwrap().recheck);
        // Still running with the same pid: suspended, so 0 % and its last footprint.
        rows.on_pid(Some(50));
        rows.on_message(Some(load_row(6.0, 20, 30)), "iphone", &mut out);
        rows.on_message(Some(procs_row(None, 21, 31)), "iphone", &mut out);
        assert_eq!(out.pending[2].app_cpu_pct, Some(0.0));
        assert_eq!(out.pending[2].app_mem_mb, Some(200.0));
        // It restarted: a new pid never inherits the old one's footprint, nor its idleness.
        rows.on_pid(Some(51));
        rows.on_message(Some(load_row(6.0, 30, 40)), "iphone", &mut out);
        rows.on_message(Some(procs_row(None, 31, 41)), "iphone", &mut out);
        assert_eq!(out.pending[3].app_cpu_pct, None);
        assert_eq!(out.pending[3].app_mem_mb, None);
        // Not running: device figures only.
        rows.on_pid(None);
        rows.on_message(Some(load_row(6.0, 40, 50)), "iphone", &mut out);
        rows.on_message(Some(procs_row(Some(12.0), 41, 51)), "iphone", &mut out);
        assert!(out.pending[4].app_id.is_none());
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
