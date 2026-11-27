//! iOS simulators as lab devices (docs/adr/0039): on a macOS Node, the simulators
//! `XENON_IOS_SIMULATORS` names are offered beside USB phones, and everything done to them goes
//! through `xcrun simctl` rather than usbmuxd, lockdown or the capture helper, none of which can
//! reach a simulator.
//!
//! Appium's XCUITest driver boots a simulator and builds WebDriverAgent for it; the Node boots
//! one itself only to clean it. Which udids are simulators is kept in one process-wide set, so
//! the code paths keyed on a udid (screenshots, apps, logs, cleanup) can ask.

use anyhow::{anyhow, bail, Context, Result};
use serde_json::Value;
use std::collections::{BTreeSet, HashSet};
use std::process::Stdio;
use std::sync::{LazyLock, RwLock};
use std::time::Duration;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use tokio::sync::watch;
use tokio::time::{sleep, timeout};
use tracing::{info, warn};
use xenon_proto::{DeviceType, Platform, ReportedDevice};

static SIMULATORS: LazyLock<RwLock<HashSet<String>>> = LazyLock::new(Default::default);

/// Whether `udid` is a simulator this Node offers.
pub fn is_simulator(udid: &str) -> bool {
    SIMULATORS.read().unwrap().contains(udid)
}

fn set_simulators(udids: impl IntoIterator<Item = String>) {
    *SIMULATORS.write().unwrap() = udids.into_iter().collect();
}

/// For tests elsewhere in the crate: treat `udid` as a simulator.
#[cfg(test)]
pub fn mark_for_test(udid: &str) {
    SIMULATORS.write().unwrap().insert(udid.to_string());
}

/// Which simulators to offer, from `XENON_IOS_SIMULATORS`: `all`, or names and udids separated
/// by commas. Unset or empty offers none.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Selection {
    All,
    Named(Vec<String>),
}

impl Selection {
    pub fn parse(value: &str) -> Option<Selection> {
        let value = value.trim();
        if value.is_empty() {
            return None;
        }
        if value.eq_ignore_ascii_case("all") {
            return Some(Selection::All);
        }
        let names: Vec<String> = value
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .collect();
        (!names.is_empty()).then_some(Selection::Named(names))
    }

    fn admits(&self, sim: &Listed) -> bool {
        match self {
            Selection::All => true,
            Selection::Named(names) => names
                .iter()
                .any(|n| n.eq_ignore_ascii_case(&sim.udid) || n == &sim.name),
        }
    }
}

/// One available iOS simulator, as `simctl list` says.
#[derive(Debug, Clone, PartialEq)]
pub struct Listed {
    pub udid: String,
    pub name: String,
    pub os_version: String,
    pub booted: bool,
}

/// `com.apple.CoreSimulator.SimRuntime.iOS-17-5` → `17.5`; None for other platforms.
pub fn ios_version_of_runtime(key: &str) -> Option<String> {
    let version = key.rsplit('.').next()?.strip_prefix("iOS-")?;
    let parts: Vec<&str> = version.split('-').collect();
    (!parts.is_empty()
        && parts
            .iter()
            .all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_digit())))
    .then(|| parts.join("."))
}

/// The available iOS simulators in `xcrun simctl list devices available -j`.
pub fn parse_list(json: &str) -> Result<Vec<Listed>> {
    let value: Value = serde_json::from_str(json).context("simctl list is not JSON")?;
    let runtimes = value
        .get("devices")
        .and_then(Value::as_object)
        .ok_or_else(|| anyhow!("simctl list has no devices"))?;
    let mut out = Vec::new();
    for (runtime, devices) in runtimes {
        let Some(os_version) = ios_version_of_runtime(runtime) else {
            continue;
        };
        for d in devices.as_array().into_iter().flatten() {
            let available = d.get("isAvailable").and_then(Value::as_bool) != Some(false);
            let (Some(udid), Some(name)) = (
                d.get("udid").and_then(Value::as_str),
                d.get("name").and_then(Value::as_str),
            ) else {
                continue;
            };
            if !available {
                continue;
            }
            out.push(Listed {
                udid: udid.to_string(),
                name: name.to_string(),
                os_version: os_version.clone(),
                booted: d.get("state").and_then(Value::as_str) == Some("Booted"),
            });
        }
    }
    out.sort_by(|a, b| a.udid.cmp(&b.udid));
    Ok(out)
}

pub fn to_reported(sim: &Listed) -> ReportedDevice {
    ReportedDevice {
        udid: sim.udid.clone(),
        platform: Platform::Ios,
        os_version: sim.os_version.clone(),
        // The name ("iPhone 15 Pro", "iPad Air 11-inch (M2)") is the model: it says phone or
        // tablet the way xenon:deviceClass reads a real device's model.
        model: Some(sim.name.clone()),
        manufacturer: Some("Apple".into()),
        name: Some(sim.name.clone()),
        device_type: Some(DeviceType::Simulator),
        // Shut down is still ready: Appium boots it for a session, the Node for a cleanup.
        ready: true,
        audio: None,
        capabilities: None,
    }
}

const LIST_TIMEOUT: Duration = Duration::from_secs(20);
const TOOL_TIMEOUT: Duration = Duration::from_secs(30);
/// A cold boot of a large simulator on a busy Mac.
pub const BOOT_TIMEOUT: Duration = Duration::from_secs(240);

/// Run `xcrun simctl <args>`; stdout on success, the tool's own words otherwise.
pub async fn simctl(args: &[&str], limit: Duration) -> Result<Vec<u8>> {
    let output = timeout(
        limit,
        Command::new("xcrun")
            .arg("simctl")
            .args(args)
            .stdin(Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(|_| anyhow!("simctl {} timed out", args.first().unwrap_or(&"")))?
    .context("running xcrun simctl (is Xcode installed?)")?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        bail!(
            "simctl {} failed: {}",
            args.first().unwrap_or(&""),
            stderr.trim().lines().last().unwrap_or("no message")
        );
    }
    Ok(output.stdout)
}

/// Keep `inventory` equal to the selected simulators, for as long as the Node runs.
pub async fn discover(selection: Selection, inventory: watch::Sender<Vec<ReportedDevice>>) {
    let mut warned = false;
    let mut announced = false;
    loop {
        match simctl(&["list", "devices", "available", "-j"], LIST_TIMEOUT)
            .await
            .and_then(|out| parse_list(&String::from_utf8_lossy(&out)))
        {
            Ok(listed) => {
                warned = false;
                let chosen: Vec<&Listed> = listed.iter().filter(|s| selection.admits(s)).collect();
                if !announced {
                    info!(simulators = chosen.len(), "iOS simulators offered");
                    if chosen.is_empty() {
                        warn!("XENON_IOS_SIMULATORS names no available iOS simulator");
                    }
                    announced = true;
                }
                set_simulators(chosen.iter().map(|s| s.udid.clone()));
                let devices: Vec<ReportedDevice> = chosen.into_iter().map(to_reported).collect();
                inventory.send_if_modified(|current| {
                    let changed = *current != devices;
                    *current = devices;
                    changed
                });
            }
            Err(e) if !warned => {
                warn!(error = %e, "cannot list iOS simulators");
                warned = true;
            }
            Err(_) => {}
        }
        sleep(Duration::from_secs(5)).await;
    }
}

/// Boot the simulator if it is not running, and wait until it has finished booting.
pub async fn boot(udid: &str) -> Result<()> {
    simctl(&["bootstatus", udid, "-b"], BOOT_TIMEOUT)
        .await
        .map(|_| ())
}

pub async fn is_booted(udid: &str) -> bool {
    match simctl(&["list", "devices", "-j"], LIST_TIMEOUT).await {
        Ok(out) => parse_list(&String::from_utf8_lossy(&out))
            .map(|all| all.iter().any(|s| s.udid == udid && s.booted))
            .unwrap_or(false),
        Err(_) => false,
    }
}

/// The screen as PNG. The simulator must be booted. Written to a file and read back: simctl
/// takes `-` as a file name, not standard output (Xcode 26).
pub async fn screenshot(udid: &str) -> Result<Vec<u8>> {
    let path = std::env::temp_dir().join(format!(
        "xenon-sim-shot-{}-{}.png",
        udid.chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
            .collect::<String>(),
        std::process::id()
    ));
    let path_text = path.to_string_lossy().to_string();
    let taken = simctl(
        &["io", udid, "screenshot", "--type=png", &path_text],
        TOOL_TIMEOUT,
    )
    .await;
    let png = taken.and_then(|_| std::fs::read(&path).context("reading the screenshot"));
    let _ = std::fs::remove_file(&path);
    let png = png?;
    if !png.starts_with(b"\x89PNG") {
        bail!("simctl did not write a PNG");
    }
    Ok(png)
}

/// Bundle ids of the apps a person or test installed (`ApplicationType` User).
pub fn parse_user_apps(json: &str) -> Result<BTreeSet<String>> {
    let value: Value = serde_json::from_str(json).context("listapps is not JSON")?;
    let apps = value
        .as_object()
        .ok_or_else(|| anyhow!("listapps is not a dictionary"))?;
    Ok(apps
        .iter()
        .filter(|(_, app)| app.get("ApplicationType").and_then(Value::as_str) == Some("User"))
        .map(|(id, _)| id.clone())
        .collect())
}

/// The user apps on a booted simulator. `listapps` prints an old-style plist; `plutil` turns
/// it into JSON.
pub async fn user_apps(udid: &str) -> Result<BTreeSet<String>> {
    let plist = simctl(&["listapps", udid], TOOL_TIMEOUT).await?;
    let mut child = Command::new("plutil")
        .args(["-convert", "json", "-o", "-", "-"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .context("running plutil")?;
    let mut stdin = child.stdin.take().expect("piped stdin");
    stdin.write_all(&plist).await?;
    drop(stdin);
    let output = timeout(TOOL_TIMEOUT, child.wait_with_output())
        .await
        .map_err(|_| anyhow!("plutil timed out"))??;
    if !output.status.success() {
        bail!("plutil could not read the app list");
    }
    parse_user_apps(&String::from_utf8_lossy(&output.stdout))
}

pub async fn uninstall(udid: &str, bundle: &str) -> Result<()> {
    simctl(&["uninstall", udid, bundle], TOOL_TIMEOUT)
        .await
        .map(|_| ())
}

pub async fn launch(udid: &str, bundle: &str) -> Result<()> {
    simctl(&["launch", udid, bundle], TOOL_TIMEOUT)
        .await
        .map(|_| ())
}

/// Stop the app; one that was not running is not an error.
pub async fn terminate(udid: &str, bundle: &str) -> Result<()> {
    match simctl(&["terminate", udid, bundle], TOOL_TIMEOUT).await {
        Ok(_) => Ok(()),
        Err(e) if e.to_string().contains("found nothing to terminate") => Ok(()),
        Err(e) => Err(e),
    }
}

pub async fn set_location(udid: &str, latitude: f64, longitude: f64) -> Result<()> {
    let at = format!("{latitude},{longitude}");
    simctl(&["location", udid, "set", &at], TOOL_TIMEOUT)
        .await
        .map(|_| ())
}

pub async fn clear_location(udid: &str) -> Result<()> {
    simctl(&["location", udid, "clear"], TOOL_TIMEOUT)
        .await
        .map(|_| ())
}

/// `light` or `dark`; None when the runtime cannot say (older than iOS 13).
pub async fn appearance(udid: &str) -> Result<Option<String>> {
    let out = simctl(&["ui", udid, "appearance"], TOOL_TIMEOUT).await?;
    let word = String::from_utf8_lossy(&out).trim().to_lowercase();
    Ok(matches!(word.as_str(), "light" | "dark").then_some(word))
}

pub async fn set_appearance(udid: &str, mode: &str) -> Result<()> {
    if !matches!(mode, "light" | "dark") {
        bail!("appearance must be light or dark");
    }
    simctl(&["ui", udid, "appearance", mode], TOOL_TIMEOUT)
        .await
        .map(|_| ())
}

static SESSION_PORTS: LazyLock<std::sync::Mutex<std::collections::HashMap<String, (u16, u16)>>> =
    LazyLock::new(Default::default);

/// The WebDriverAgent and MJPEG ports of the Appium session running on a simulator.
pub fn set_session_ports(udid: &str, wda: u16, mjpeg: u16) {
    SESSION_PORTS
        .lock()
        .unwrap()
        .insert(udid.to_string(), (wda, mjpeg));
}

pub fn clear_session_ports(udid: &str) {
    SESSION_PORTS.lock().unwrap().remove(udid);
}

/// `(wda, mjpeg)` while an Appium session runs on the simulator.
pub fn session_ports(udid: &str) -> Option<(u16, u16)> {
    SESSION_PORTS.lock().unwrap().get(udid).copied()
}

static APPEARANCES: LazyLock<std::sync::Mutex<std::collections::HashMap<String, Option<String>>>> =
    LazyLock::new(Default::default);

/// Keep the appearance a simulator had before a session first changed it (only the first).
pub fn remember_appearance(udid: &str, before: Option<String>) {
    APPEARANCES
        .lock()
        .unwrap()
        .entry(udid.to_string())
        .or_insert(before);
}

/// The appearance to put back, taken: None when no session changed it.
pub fn take_appearance(udid: &str) -> Option<Option<String>> {
    APPEARANCES.lock().unwrap().remove(udid)
}

/// Take back every privacy permission apps were given.
pub async fn reset_privacy(udid: &str) -> Result<()> {
    simctl(&["privacy", udid, "reset", "all"], TOOL_TIMEOUT)
        .await
        .map(|_| ())
}

/// Arguments for `simctl spawn <udid> log stream`, limited to one process when given. The name
/// has been checked by the caller; it is passed as one argument, never through a shell.
pub fn log_stream_args(udid: &str, process: Option<&str>) -> Vec<String> {
    let mut args: Vec<String> = [
        "simctl", "spawn", udid, "log", "stream", "--style", "compact",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    if let Some(p) = process {
        args.push("--predicate".into());
        args.push(format!("process == \"{}\"", p.replace(['"', '\\'], "")));
    }
    args
}

// ── The live picture while a test runs ──────────────────────────────────────

/// The pixel size in a JPEG's frame header (SOF0..SOF15 but not DHT, JPG or DAC).
pub fn jpeg_size(jpeg: &[u8]) -> Option<(u32, u32)> {
    if !jpeg.starts_with(&[0xFF, 0xD8]) {
        return None;
    }
    let mut i = 2;
    while i + 9 < jpeg.len() {
        if jpeg[i] != 0xFF {
            return None;
        }
        let marker = jpeg[i + 1];
        let len = u16::from_be_bytes([jpeg[i + 2], jpeg[i + 3]]) as usize;
        if (0xC0..=0xCF).contains(&marker) && ![0xC4, 0xC8, 0xCC].contains(&marker) {
            let h = u16::from_be_bytes([jpeg[i + 5], jpeg[i + 6]]) as u32;
            let w = u16::from_be_bytes([jpeg[i + 7], jpeg[i + 8]]) as u32;
            return (w > 0 && h > 0).then_some((w, h));
        }
        i += 2 + len;
    }
    None
}

/// Whole JPEGs out of an MJPEG byte stream, by their start and end markers: inside a JPEG's
/// data 0xFF is always followed by a stuffed 0x00, so the end marker appears only at the end.
#[derive(Default)]
pub struct JpegSplitter {
    buf: Vec<u8>,
}

/// Larger than any frame a simulator's WebDriverAgent sends; past it the stream is not MJPEG.
const MAX_JPEG: usize = 16 << 20;

impl JpegSplitter {
    pub fn push(&mut self, bytes: &[u8]) -> Result<Vec<Vec<u8>>> {
        self.buf.extend_from_slice(bytes);
        let mut out = Vec::new();
        loop {
            let Some(start) = self.buf.windows(2).position(|w| w == [0xFF, 0xD8]) else {
                // Keep a trailing 0xFF: it may begin the next start marker.
                let keep = usize::from(self.buf.last() == Some(&0xFF));
                self.buf.drain(..self.buf.len() - keep);
                break;
            };
            match self.buf[start + 2..]
                .windows(2)
                .position(|w| w == [0xFF, 0xD9])
            {
                Some(end) => {
                    let end = start + 2 + end + 2;
                    out.push(self.buf[start..end].to_vec());
                    self.buf.drain(..end);
                }
                None => {
                    self.buf.drain(..start);
                    if self.buf.len() > MAX_JPEG {
                        bail!("the MJPEG stream sent an implausibly large frame");
                    }
                    break;
                }
            }
        }
        Ok(out)
    }
}

/// Read the session's WebDriverAgent MJPEG server on `port` and send each frame to `frames`
/// until the stream or the receiver ends.
pub async fn mjpeg_frames(port: u16, frames: tokio::sync::mpsc::Sender<Result<Vec<u8>>>) {
    use tokio::io::AsyncReadExt;
    let result: Result<()> = async {
        let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .context("connecting to the session's MJPEG server")?;
        stream
            .write_all(b"GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n")
            .await?;
        let mut splitter = JpegSplitter::default();
        let mut chunk = vec![0u8; 64 * 1024];
        loop {
            let n = stream.read(&mut chunk).await?;
            if n == 0 {
                bail!("the MJPEG stream ended");
            }
            for jpeg in splitter.push(&chunk[..n])? {
                if frames.send(Ok(jpeg)).await.is_err() {
                    return Ok(());
                }
            }
        }
    }
    .await;
    if let Err(e) = result {
        let _ = frames.send(Err(e)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LIST: &str = r#"{"devices":{
      "com.apple.CoreSimulator.SimRuntime.iOS-17-5":[
        {"udid":"AAA","name":"iPhone 15 Pro","state":"Booted","isAvailable":true},
        {"udid":"BBB","name":"iPad Air 11-inch (M2)","state":"Shutdown","isAvailable":true},
        {"udid":"CCC","name":"Gone","state":"Shutdown","isAvailable":false}],
      "com.apple.CoreSimulator.SimRuntime.watchOS-10-5":[
        {"udid":"WWW","name":"Apple Watch","state":"Shutdown","isAvailable":true}],
      "com.apple.CoreSimulator.SimRuntime.iOS-26-4":[
        {"udid":"DDD","name":"iPhone 15 Pro","state":"Shutdown","isAvailable":true}]
    }}"#;

    #[test]
    fn lists_available_ios_simulators_only_with_their_version() {
        let all = parse_list(LIST).unwrap();
        let ids: Vec<(&str, &str, bool)> = all
            .iter()
            .map(|s| (s.udid.as_str(), s.os_version.as_str(), s.booted))
            .collect();
        assert_eq!(
            ids,
            [
                ("AAA", "17.5", true),
                ("BBB", "17.5", false),
                ("DDD", "26.4", false)
            ]
        );
        assert_eq!(
            ios_version_of_runtime("com.apple.CoreSimulator.SimRuntime.iOS-18-2"),
            Some("18.2".into())
        );
        assert_eq!(
            ios_version_of_runtime("com.apple.CoreSimulator.SimRuntime.tvOS-17-0"),
            None
        );
    }

    #[test]
    fn offers_what_the_selection_names_and_nothing_when_unset() {
        let all = parse_list(LIST).unwrap();
        assert_eq!(Selection::parse(""), None);
        assert_eq!(Selection::parse("  "), None);
        let all_sel = Selection::parse("ALL").unwrap();
        assert_eq!(all.iter().filter(|s| all_sel.admits(s)).count(), 3);
        // A name matches every runtime's simulator of that name; a udid exactly one.
        let named = Selection::parse("iPhone 15 Pro, bbb").unwrap();
        let ids: Vec<&str> = all
            .iter()
            .filter(|s| named.admits(s))
            .map(|s| s.udid.as_str())
            .collect();
        assert_eq!(ids, ["AAA", "BBB", "DDD"]);
        assert_eq!(
            Selection::parse("iphone 15 pro").map(|s| all.iter().filter(|x| s.admits(x)).count()),
            Some(0)
        );
    }

    #[test]
    fn reports_a_simulator_as_a_ready_apple_device_named_by_its_model() {
        let all = parse_list(LIST).unwrap();
        let d = to_reported(&all[1]);
        assert_eq!(d.device_type, Some(DeviceType::Simulator));
        assert_eq!(d.platform, Platform::Ios);
        assert_eq!(d.model.as_deref(), Some("iPad Air 11-inch (M2)"));
        assert!(d.ready);
    }

    #[test]
    fn reads_user_apps_from_listapps() {
        let json = r#"{"com.apple.Preferences":{"ApplicationType":"System"},
                       "com.example.app":{"ApplicationType":"User"},
                       "dev.xenon.Thing":{"ApplicationType":"User"}}"#;
        let apps = parse_user_apps(json).unwrap();
        assert_eq!(
            apps.into_iter().collect::<Vec<_>>(),
            ["com.example.app", "dev.xenon.Thing"]
        );
    }

    #[test]
    fn splits_an_mjpeg_stream_into_whole_jpegs_across_reads() {
        // SOI, an APP0 segment, SOF0 with 1170x2532, then data with a stuffed 0xFF 0x00, EOI.
        let mut jpeg = vec![0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x04, 0x00, 0x00];
        jpeg.extend([0xFF, 0xC0, 0x00, 0x11, 0x08, 0x09, 0xE4, 0x04, 0x92, 0x03]);
        jpeg.extend([0u8; 14]);
        jpeg.extend([0x12, 0xFF, 0x00, 0x34, 0xFF, 0xD9]);
        assert_eq!(jpeg_size(&jpeg), Some((1170, 2532)));
        let mut stream = b"--BoundaryString\r\nContent-type: image/jpg\r\n\r\n".to_vec();
        stream.extend(&jpeg);
        stream.extend(b"\r\n--BoundaryString\r\n\r\n");
        stream.extend(&jpeg);
        let mut splitter = JpegSplitter::default();
        let mut got = Vec::new();
        for piece in stream.chunks(7) {
            got.extend(splitter.push(piece).unwrap());
        }
        assert_eq!(got, vec![jpeg.clone(), jpeg]);
    }

    #[test]
    fn limits_the_log_stream_to_one_process_without_a_shell() {
        let args = log_stream_args("AAA", Some("My\"App"));
        assert_eq!(args.last().unwrap(), "process == \"MyApp\"");
        assert!(!log_stream_args("AAA", None).contains(&"--predicate".to_string()));
    }
}
