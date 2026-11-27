//! Health sampling (docs/adr/0023): the Node's host resources (NOD-007) and each ready device's
//! battery, storage, memory and temperature (DEV-006), read in the background and handed to the
//! Hub connection, which attaches the newest sample to its next heartbeat.
//!
//! Sampling never runs on the connection's loop: a phone that is slow to answer `adb shell` or
//! lockdown must not hold up a heartbeat, which the Hub needs every few seconds.
//!
//! What each platform gives up (measured on a Galaxy S9+, Android 10, and an iPhone 17 Pro Max,
//! iOS 27.2.1):
//! - Android: everything, from one `adb shell`: `dumpsys battery` (level, charging, power,
//!   temperature, condition), `df -k /data`, `/proc/meminfo`, and the thermal status from
//!   `dumpsys thermalservice` (Android 10 and later).
//! - iOS, through lockdown only (never `devicectl`, ADR-0006): battery level, charging and power
//!   (`com.apple.mobile.battery`) and the data partition (`com.apple.disk_usage`). Memory,
//!   temperature and a thermal status are not readable that way, so they are reported as
//!   `unsupported`. The `diagnostics_relay` battery registry entry of iOS 27 carries no
//!   temperature either.

use crate::ios_device;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;
use tokio::process::Command;
use tokio::sync::watch;
use tokio::time::{interval, timeout, MissedTickBehavior};
use tracing::{debug, info};
use xenon_proto::{
    BatteryCondition, BatteryHealth, DeviceHealth, HostHealth, MemoryHealth, NodeHealth, Platform,
    ReportedDevice, StorageHealth, ThermalStatus, MAX_HEALTH_DEVICES,
};

/// Between samples, unless `XENON_HEALTH_INTERVAL_S` says otherwise.
pub const DEFAULT_INTERVAL: Duration = Duration::from_secs(60);
/// One device's read; a device that takes longer is reported with an error this round.
const DEVICE_TIMEOUT: Duration = Duration::from_secs(15);
const HOST_COMMAND_TIMEOUT: Duration = Duration::from_secs(5);

/// What iOS cannot report through lockdown.
const IOS_UNSUPPORTED: &[&str] = &["memory", "temperature", "thermal"];

/// Longest interval: the Hub calls a Node whose last sample is 5 min old degraded (ADR-0023).
const MAX_INTERVAL: Duration = Duration::from_secs(240);

/// The sampling interval from `XENON_HEALTH_INTERVAL_S` (5 to 240 s); `0` turns sampling off.
pub fn interval_from_env() -> Option<Duration> {
    match std::env::var("XENON_HEALTH_INTERVAL_S") {
        Ok(v) if !v.trim().is_empty() => match v.trim().parse::<u64>() {
            Ok(0) => None,
            Ok(s) => Some(Duration::from_secs(s.max(5)).min(MAX_INTERVAL)),
            Err(_) => Some(DEFAULT_INTERVAL),
        },
        _ => Some(DEFAULT_INTERVAL),
    }
}

/// Sample every `every` for as long as the Node runs, publishing each sample on the returned
/// channel. With `every` `None`, nothing is ever published.
pub fn spawn(
    adb: String,
    state_path: PathBuf,
    inventory: watch::Receiver<Vec<ReportedDevice>>,
    every: Option<Duration>,
) -> watch::Receiver<Option<Arc<NodeHealth>>> {
    let (tx, rx) = watch::channel(None);
    let Some(every) = every else {
        info!("health sampling is off (XENON_HEALTH_INTERVAL_S=0)");
        return rx;
    };
    tokio::spawn(async move {
        let mut tick = interval(every);
        tick.set_missed_tick_behavior(MissedTickBehavior::Delay);
        loop {
            tick.tick().await;
            let devices = inventory.borrow().clone();
            let sample = sample(&adb, &state_path, &devices).await;
            debug!(
                devices = sample.devices.as_ref().map_or(0, Vec::len),
                "health sampled"
            );
            if tx.send(Some(Arc::new(sample))).is_err() {
                return; // nobody listens any more
            }
        }
    });
    rx
}

/// One sample of the host and every ready device, read concurrently.
pub async fn sample(adb: &str, state_path: &Path, devices: &[ReportedDevice]) -> NodeHealth {
    let reads = devices
        .iter()
        .filter(|d| d.ready)
        // A simulator has no battery, storage or thermal state of its own (docs/adr/0039).
        .filter(|d| !crate::simulator::is_simulator(&d.udid))
        .take(MAX_HEALTH_DEVICES)
        .map(|d| device(adb, d));
    let (host, devices) = tokio::join!(host(state_path), futures_util::future::join_all(reads));
    NodeHealth {
        sampled_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        host: Some(host),
        devices: Some(devices),
    }
}

async fn device(adb: &str, device: &ReportedDevice) -> DeviceHealth {
    let udid = device.udid.clone();
    let read = async {
        match device.platform {
            Platform::Android => android(adb, &udid).await,
            Platform::Ios => ios(&udid).await,
        }
    };
    match timeout(DEVICE_TIMEOUT, read).await {
        Ok(Ok(health)) => health,
        Ok(Err(e)) => failed(&udid, &e.to_string()),
        Err(_) => failed(&udid, "the device did not answer in time"),
    }
}

fn failed(udid: &str, why: &str) -> DeviceHealth {
    DeviceHealth {
        udid: udid.to_string(),
        error: Some(why.chars().take(200).collect()),
        ..Default::default()
    }
}

// ───────── Android ─────────

/// Sections of the one shell command, so a missing tool loses only its own metric.
const ANDROID_SCRIPT: &str =
    "dumpsys battery; echo @@df; df -k /data; echo @@mem; cat /proc/meminfo; \
     echo @@thermal; dumpsys thermalservice 2>/dev/null | grep 'Thermal Status'";

async fn android(adb: &str, serial: &str) -> anyhow::Result<DeviceHealth> {
    let output = Command::new(adb)
        .args(["-s", serial, "shell", ANDROID_SCRIPT])
        .stdin(Stdio::null())
        .kill_on_drop(true)
        .output()
        .await?;
    if !output.status.success() && output.stdout.is_empty() {
        anyhow::bail!(
            "adb shell failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        );
    }
    Ok(parse_android(
        serial,
        &String::from_utf8_lossy(&output.stdout),
    ))
}

/// Read the output of `ANDROID_SCRIPT`.
pub fn parse_android(serial: &str, out: &str) -> DeviceHealth {
    let mut sections = std::collections::HashMap::new();
    let mut name = "battery";
    for line in out.lines() {
        match line.trim() {
            "@@df" => name = "df",
            "@@mem" => name = "mem",
            "@@thermal" => name = "thermal",
            _ => {
                let text: &mut String = sections.entry(name).or_default();
                text.push_str(line);
                text.push('\n');
            }
        }
    }
    let section = |n: &str| sections.get(n).map(String::as_str).unwrap_or("");
    DeviceHealth {
        udid: serial.to_string(),
        battery: parse_dumpsys_battery(section("battery")),
        storage: parse_df(section("df")),
        memory: parse_meminfo(section("mem")).map(|(total, available)| MemoryHealth {
            total_bytes: total,
            available_bytes: available,
        }),
        thermal: parse_thermal_status(section("thermal")),
        ..Default::default()
    }
}

/// `dumpsys battery`: the first occurrence of each key, since Samsung appends its own lines.
pub fn parse_dumpsys_battery(text: &str) -> Option<BatteryHealth> {
    let value = |key: &str| {
        text.lines().find_map(|l| {
            let (k, v) = l.trim().split_once(':')?;
            (k.trim() == key).then(|| v.trim().to_string())
        })
    };
    let number = |key: &str| value(key).and_then(|v| v.parse::<i64>().ok());
    let level = number("level")?;
    let scale = number("scale").filter(|s| *s > 0).unwrap_or(100);
    let percent = (level * 100 / scale).clamp(0, 100) as u8;
    let powered = [
        "AC powered",
        "USB powered",
        "Wireless powered",
        "Dock powered",
    ]
    .iter()
    .filter_map(|k| value(k))
    .map(|v| v == "true")
    .reduce(|a, b| a || b);
    // BatteryManager.BATTERY_STATUS_*: 2 charging, 5 full.
    let charging = number("status").map(|s| s == 2);
    // Tenths of a degree; the HAL's "no reading" sentinels are far outside a phone's range.
    let temperature_c = number("temperature")
        .map(|t| t as f64 / 10.0)
        .filter(|t| (-40.0..=100.0).contains(t));
    let condition = number("health").and_then(|h| match h {
        2 => Some(BatteryCondition::Good),
        3 => Some(BatteryCondition::Overheat),
        4 => Some(BatteryCondition::Dead),
        5 => Some(BatteryCondition::OverVoltage),
        6 => Some(BatteryCondition::Failure),
        7 => Some(BatteryCondition::Cold),
        _ => None,
    });
    Some(BatteryHealth {
        level_percent: percent,
        charging,
        powered,
        temperature_c,
        condition,
    })
}

/// `df -k <dir>`: the last line's size and available columns, in KiB.
pub fn parse_df(text: &str) -> Option<StorageHealth> {
    let line = text.lines().rev().find(|l| !l.trim().is_empty())?;
    let fields: Vec<&str> = line.split_whitespace().collect();
    if fields.len() < 4 {
        return None;
    }
    let total: u64 = fields[1].parse().ok()?;
    let free: u64 = fields[3].parse().ok()?;
    Some(StorageHealth {
        total_bytes: total * 1024,
        free_bytes: free.min(total) * 1024,
    })
}

/// `/proc/meminfo`: (MemTotal, MemAvailable) in bytes. Kernels before 3.14 have no MemAvailable;
/// those devices report no memory rather than a guess.
pub fn parse_meminfo(text: &str) -> Option<(u64, u64)> {
    let kib = |key: &str| {
        text.lines().find_map(|l| {
            let rest = l.strip_prefix(key)?.strip_prefix(':')?;
            rest.split_whitespace().next()?.parse::<u64>().ok()
        })
    };
    let total = kib("MemTotal")?;
    let available = kib("MemAvailable")?;
    Some((total * 1024, available.min(total) * 1024))
}

/// `Thermal Status: N` from `dumpsys thermalservice`.
pub fn parse_thermal_status(text: &str) -> Option<ThermalStatus> {
    text.lines().find_map(|l| {
        let n = l
            .trim()
            .strip_prefix("Thermal Status:")?
            .trim()
            .parse()
            .ok()?;
        ThermalStatus::from_android(n)
    })
}

// ───────── iOS ─────────

async fn ios(udid: &str) -> anyhow::Result<DeviceHealth> {
    let values = ios_device::health_values(udid).await?;
    Ok(from_ios(udid, &values))
}

/// From the lockdown battery and disk-usage domains.
pub fn from_ios(udid: &str, values: &ios_device::HealthValues) -> DeviceHealth {
    let battery = values.battery.as_ref().and_then(|b| {
        let level = b.get("BatteryCurrentCapacity")?.as_signed_integer()?;
        Some(BatteryHealth {
            level_percent: level.clamp(0, 100) as u8,
            charging: b
                .get("BatteryIsCharging")
                .and_then(plist::Value::as_boolean),
            powered: b
                .get("ExternalConnected")
                .and_then(plist::Value::as_boolean),
            temperature_c: None,
            condition: None,
        })
    });
    let storage = values.disk.as_ref().and_then(|d| {
        let number = |k: &str| d.get(k)?.as_unsigned_integer();
        let total = number("TotalDataCapacity")?;
        let free = number("AmountDataAvailable")?;
        Some(StorageHealth {
            total_bytes: total,
            free_bytes: free.min(total),
        })
    });
    DeviceHealth {
        udid: udid.to_string(),
        battery,
        storage,
        unsupported: Some(IOS_UNSUPPORTED.iter().map(|s| s.to_string()).collect()),
        ..Default::default()
    }
}

// ───────── Host ─────────

async fn host(state_path: &Path) -> HostHealth {
    let (memory_total_bytes, memory_available_bytes) = host_memory().await.unzip();
    let (disk_total_bytes, disk_free_bytes) = disk_of(state_path).unzip();
    HostHealth {
        cpu_count: std::thread::available_parallelism()
            .ok()
            .map(|n| n.get() as u32),
        load_1m: load_average(),
        memory_total_bytes,
        memory_available_bytes,
        disk_total_bytes,
        disk_free_bytes,
    }
}

#[cfg(unix)]
fn load_average() -> Option<f64> {
    let mut loads = [0f64; 3];
    // SAFETY: getloadavg writes at most `nelem` doubles into the buffer it is given.
    let n = unsafe { libc::getloadavg(loads.as_mut_ptr(), 3) };
    (n >= 1)
        .then_some(loads[0])
        .filter(|l| l.is_finite() && *l >= 0.0)
}

#[cfg(not(unix))]
fn load_average() -> Option<f64> {
    None
}

/// (total, free to unprivileged users) of the file system holding the Node's state: where
/// recordings, downloads and logs are written.
#[cfg(unix)]
fn disk_of(state_path: &Path) -> Option<(u64, u64)> {
    use std::os::unix::ffi::OsStrExt;
    let dir = state_path
        .ancestors()
        .skip(1)
        .find(|p| p.is_dir())
        .unwrap_or(Path::new("/"));
    let path = std::ffi::CString::new(dir.as_os_str().as_bytes()).ok()?;
    // SAFETY: statvfs fills the struct it is given; zeroed is a valid starting value.
    let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(path.as_ptr(), &mut stat) } != 0 {
        return None;
    }
    let unit = stat.f_frsize as u64;
    Some((
        stat.f_blocks as u64 * unit,
        (stat.f_bavail as u64 * unit).min(stat.f_blocks as u64 * unit),
    ))
}

#[cfg(not(unix))]
fn disk_of(_: &Path) -> Option<(u64, u64)> {
    None
}

/// (total, available) bytes of the host's memory.
async fn host_memory() -> Option<(u64, u64)> {
    if cfg!(target_os = "linux") {
        let text = tokio::fs::read_to_string("/proc/meminfo").await.ok()?;
        return parse_meminfo(&text);
    }
    if cfg!(target_os = "macos") {
        let total = command_output("sysctl", &["-n", "hw.memsize"]).await?;
        let vm = command_output("vm_stat", &[]).await?;
        return Some((total.trim().parse().ok()?, parse_vm_stat(&vm)?));
    }
    None
}

async fn command_output(program: &str, args: &[&str]) -> Option<String> {
    let output = timeout(
        HOST_COMMAND_TIMEOUT,
        Command::new(program)
            .args(args)
            .stdin(Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .ok()?
    .ok()?;
    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).into_owned())
}

/// Available memory from macOS `vm_stat`: free, inactive, speculative and purgeable pages, the
/// ones the kernel hands out without swapping (what Activity Monitor counts as not under
/// pressure).
pub fn parse_vm_stat(text: &str) -> Option<u64> {
    let page: u64 = text
        .lines()
        .next()?
        .split("page size of ")
        .nth(1)?
        .split_whitespace()
        .next()?
        .parse()
        .ok()?;
    let pages = |key: &str| -> u64 {
        text.lines()
            .find_map(|l| {
                let rest = l.strip_prefix(key)?.strip_prefix(':')?;
                rest.trim().trim_end_matches('.').parse().ok()
            })
            .unwrap_or(0)
    };
    let free = pages("Pages free");
    if free == 0 && pages("Pages active") == 0 {
        return None;
    }
    Some(
        (free + pages("Pages inactive") + pages("Pages speculative") + pages("Pages purgeable"))
            * page,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A Galaxy S9+ (Android 10) answering ANDROID_SCRIPT, trimmed.
    const S9: &str = "Current Battery Service state:
  AC powered: false
  USB powered: true
  Wireless powered: false
  Max charging current: 0
  status: 5
  health: 2
  present: true
  level: 100
  scale: 100
  voltage: 4249
  temperature: 292
  technology: Li-ion
BatteryInfoBackUp
  mSavedBatteryMaxTemp: 564
@@df
Filesystem      1K-blocks     Used Available Use% Mounted on
/dev/block/dm-3  55098784 14017576  40950136  26% /data
@@mem
MemTotal:        5755748 kB
MemFree:          350168 kB
MemAvailable:    3090432 kB
@@thermal
Thermal Status: 0
";

    #[test]
    fn reads_every_android_metric_from_one_shell() {
        let h = parse_android("381103b720057ece", S9);
        assert_eq!(
            h.battery,
            Some(BatteryHealth {
                level_percent: 100,
                charging: Some(false),
                powered: Some(true),
                temperature_c: Some(29.2),
                condition: Some(BatteryCondition::Good),
            })
        );
        assert_eq!(
            h.storage,
            Some(StorageHealth {
                total_bytes: 55_098_784 * 1024,
                free_bytes: 40_950_136 * 1024
            })
        );
        assert_eq!(
            h.memory,
            Some(MemoryHealth {
                total_bytes: 5_755_748 * 1024,
                available_bytes: 3_090_432 * 1024
            })
        );
        assert_eq!(h.thermal, Some(ThermalStatus::None));
        assert_eq!(h.error, None);
    }

    #[test]
    fn a_missing_section_loses_only_its_own_metric() {
        let without_thermal = S9.split("@@thermal").next().unwrap();
        let h = parse_android("x", without_thermal);
        assert_eq!(h.thermal, None);
        assert!(h.battery.is_some() && h.storage.is_some() && h.memory.is_some());
        let no_meminfo_available = S9.replace("MemAvailable:    3090432 kB\n", "");
        assert_eq!(parse_android("x", &no_meminfo_available).memory, None);
    }

    #[test]
    fn battery_scale_charging_and_sentinels() {
        let b =
            parse_dumpsys_battery("  level: 50\n  scale: 200\n  status: 2\n  temperature: -999\n")
                .unwrap();
        assert_eq!(b.level_percent, 25);
        assert_eq!(b.charging, Some(true));
        assert_eq!(b.temperature_c, None, "an impossible reading is dropped");
        assert_eq!(b.powered, None, "not said, not guessed");
        assert!(parse_dumpsys_battery("Can't find service: battery").is_none());
    }

    #[test]
    fn thermal_statuses_follow_power_manager() {
        assert_eq!(
            parse_thermal_status("Thermal Status: 3"),
            Some(ThermalStatus::Severe)
        );
        assert_eq!(parse_thermal_status("Thermal Status: 9"), None);
        assert_eq!(parse_thermal_status(""), None);
    }

    #[test]
    fn df_without_sizes_is_not_a_reading() {
        assert_eq!(parse_df("df: /data: Permission denied"), None);
        assert_eq!(parse_df(""), None);
    }

    #[test]
    fn ios_reads_battery_and_storage_and_says_what_it_cannot() {
        // As an iPhone 17 Pro Max (iOS 27.2.1) answers lockdown.
        let mut battery = plist::Dictionary::new();
        battery.insert("BatteryCurrentCapacity".into(), 65.into());
        battery.insert("BatteryIsCharging".into(), true.into());
        battery.insert("ExternalConnected".into(), true.into());
        let mut disk = plist::Dictionary::new();
        disk.insert("TotalDataCapacity".into(), 246_183_153_664u64.into());
        disk.insert("AmountDataAvailable".into(), 51_949_690_880u64.into());
        let h = from_ios(
            "00008150-000E78612168C01C",
            &ios_device::HealthValues {
                battery: Some(battery),
                disk: Some(disk),
            },
        );
        assert_eq!(h.battery.as_ref().unwrap().level_percent, 65);
        assert_eq!(h.battery.as_ref().unwrap().charging, Some(true));
        assert_eq!(h.storage.as_ref().unwrap().free_bytes, 51_949_690_880);
        assert_eq!(h.memory, None);
        assert_eq!(
            h.unsupported.as_deref(),
            Some(&["memory".to_string(), "temperature".into(), "thermal".into()][..])
        );
        let empty = from_ios("x", &ios_device::HealthValues::default());
        assert_eq!((empty.battery, empty.storage), (None, None));
    }

    #[test]
    fn vm_stat_counts_reclaimable_pages() {
        let text = "Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                               10000.
Pages active:                            500000.
Pages inactive:                          200000.
Pages speculative:                         5000.
Pages purgeable:                           1000.
";
        assert_eq!(
            parse_vm_stat(text),
            Some((10_000 + 200_000 + 5_000 + 1_000) * 16384)
        );
        assert_eq!(parse_vm_stat("nonsense"), None);
    }

    #[tokio::test]
    async fn samples_the_host_without_devices() {
        let dir = tempfile::tempdir().unwrap();
        let health = sample("adb", &dir.path().join("node.json"), &[]).await;
        let host = health.host.unwrap();
        assert!(host.cpu_count.unwrap() >= 1);
        let (total, free) = (
            host.disk_total_bytes.unwrap(),
            host.disk_free_bytes.unwrap(),
        );
        assert!(total > 0 && free <= total);
        if cfg!(any(target_os = "macos", target_os = "linux")) {
            assert!(host.memory_available_bytes.unwrap() <= host.memory_total_bytes.unwrap());
        }
        assert_eq!(health.devices, Some(vec![]));
    }
}
