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

/// Unit tests' stand-in for `xcrun`, used only for udids starting `FAKESIM` (`tests::fake`), so
/// an opt-in test on a real simulator in the same run still reaches the real tool.
#[cfg(test)]
pub(crate) static FAKE_XCRUN: std::sync::OnceLock<String> = std::sync::OnceLock::new();

fn xcrun(args: &[&str]) -> String {
    #[cfg(test)]
    if let Some(fake) = FAKE_XCRUN.get() {
        if args.iter().any(|a| a.starts_with("FAKESIM")) {
            return fake.clone();
        }
    }
    let _ = args;
    "xcrun".into()
}

/// Run `xcrun simctl <args>`; stdout on success, the tool's own words otherwise.
pub async fn simctl(args: &[&str], limit: Duration) -> Result<Vec<u8>> {
    let output = timeout(
        limit,
        Command::new(xcrun(args))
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

/// Whether the simulator is running: `spawn` is refused ("device is not booted") otherwise.
pub async fn is_running(udid: &str) -> bool {
    simctl(&["spawn", udid, "/usr/bin/true"], TOOL_TIMEOUT)
        .await
        .is_ok()
}

/// After a cold boot `listapps` answers at once but lists no user app for a while: 20–40 s
/// after `bootstatus` returned on an iOS 18.2 simulator (docs/adr/0039), with no other sign
/// of when the list is whole (`bootstatus -d`'s data migration and an app launch are both
/// done before it).
const USER_APPS_AFTER_BOOT: Duration = Duration::from_secs(60);

/// The user apps, booting the simulator if it is not running. After a boot this call made, it
/// waits until a user app is listed, for at most `USER_APPS_AFTER_BOOT`: a list taken too early
/// is empty, and as a baseline would get every app on the simulator uninstalled by cleanup. A
/// simulator with no user apps at all costs that wait at every cold boot.
pub async fn user_apps_booting(udid: &str) -> Result<BTreeSet<String>> {
    if is_running(udid).await {
        return user_apps(udid).await;
    }
    boot(udid).await?;
    let booted = tokio::time::Instant::now();
    loop {
        let apps = user_apps(udid).await?;
        if !apps.is_empty() || booted.elapsed() >= USER_APPS_AFTER_BOOT {
            return Ok(apps);
        }
        sleep(Duration::from_secs(2)).await;
    }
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

// ── Settings recorded at the grant and put back by cleanup ──────────────────

/// Names under which a simulator's settings are recorded at a grant, in the Cleaner's settings
/// file beside the Node state, so a Node restart keeps them. Each is `None` when not set.
pub const APPEARANCE_SETTING: &str = "simulator/appearance";
pub const LANGUAGES_SETTING: &str = "simulator/AppleLanguages";
pub const REGION_SETTING: &str = "simulator/AppleLocale";

/// The language list and region format in a simulator's global preferences (`AppleLanguages`,
/// `AppleLocale`); `None` where the key is not set.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SimLocale {
    pub languages: Option<Vec<String>>,
    pub region: Option<String>,
}

impl SimLocale {
    /// One language and its region format, as `device.configure` sets them.
    pub fn of(locale: &crate::device_config::Locale) -> SimLocale {
        SimLocale {
            languages: Some(vec![locale.tag()]),
            region: Some(locale.underscored()),
        }
    }
}

/// Whether a preference value may be written: the values a simulator holds (`en-IN`,
/// `zh-Hans-CN`, `en_US@calendar=gregorian`), nothing that could read as an option or carry a
/// separator. Every value is passed as one argument, never through a shell, and checked anyway.
pub fn valid_pref_value(value: &str) -> bool {
    (1..=64).contains(&value.len())
        && value.starts_with(|c: char| c.is_ascii_alphanumeric())
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '@' | '=' | ';' | '.'))
}

/// The array `defaults read` prints, `(\n    en,\n    "de-DE"\n)`: simple strings bare, the
/// rest quoted. None when it is not one or holds a value `valid_pref_value` refuses.
pub fn parse_defaults_array(out: &str) -> Option<Vec<String>> {
    let inner = out.trim().strip_prefix('(')?.strip_suffix(')')?;
    inner
        .split(',')
        .map(|item| item.trim().trim_matches('"').to_string())
        .filter(|item| !item.is_empty())
        .map(|item| valid_pref_value(&item).then_some(item))
        .collect()
}

/// `simctl spawn <udid> defaults <verb> -g <key> [rest...]`.
pub fn defaults_args<'a>(
    udid: &'a str,
    verb: &'a str,
    key: &'a str,
    rest: &[&'a str],
) -> Vec<&'a str> {
    let mut args = vec!["spawn", udid, "defaults", verb, "-g", key];
    args.extend_from_slice(rest);
    args
}

/// What `defaults` says for a key or domain that is not there: "does not exist" on a read, and
/// "Domain (kCFPreferencesAnyApplication) not found. Defaults have not been changed." on a
/// delete (measured on an iOS 18.2 simulator, docs/adr/0039).
fn is_missing(e: &anyhow::Error) -> bool {
    let text = e.to_string();
    ["does not exist", "not found", "have not been changed"]
        .iter()
        .any(|m| text.contains(m))
}

/// One global preference; None when it is not set.
async fn read_default(udid: &str, key: &str) -> Result<Option<String>> {
    match simctl(&defaults_args(udid, "read", key, &[]), TOOL_TIMEOUT).await {
        Ok(out) => Ok(Some(String::from_utf8_lossy(&out).trim().to_string())),
        Err(e) if is_missing(&e) => Ok(None),
        Err(e) => Err(e),
    }
}

/// Remove a global preference; one that is not there is not an error.
async fn delete_default(udid: &str, key: &str) -> Result<()> {
    match simctl(&defaults_args(udid, "delete", key, &[]), TOOL_TIMEOUT).await {
        Err(e) if !is_missing(&e) => Err(e),
        _ => Ok(()),
    }
}

/// The simulator's language list and region format. It must be booted.
pub async fn locale(udid: &str) -> Result<SimLocale> {
    let languages = match read_default(udid, "AppleLanguages").await? {
        Some(out) => Some(
            parse_defaults_array(&out)
                .ok_or_else(|| anyhow!("cannot read the simulator's AppleLanguages: {out}"))?,
        ),
        None => None,
    };
    let region = read_default(udid, "AppleLocale").await?;
    if let Some(r) = &region {
        if !valid_pref_value(r) {
            bail!("cannot read the simulator's AppleLocale: {r}");
        }
    }
    Ok(SimLocale { languages, region })
}

/// Whether `locale` may be written: every value usable, and a list never empty.
pub fn writable(locale: &SimLocale) -> bool {
    locale
        .languages
        .as_ref()
        .is_none_or(|l| !l.is_empty() && l.iter().all(|v| valid_pref_value(v)))
        && locale.region.as_deref().is_none_or(valid_pref_value)
}

/// Write the language list and region format and check they read back. A key to be unset is
/// deleted only if `current` does not already show it unset. Nothing takes effect until the
/// home screen restarts (`respring`).
async fn write_locale(udid: &str, wanted: &SimLocale, current: Option<&SimLocale>) -> Result<()> {
    if !writable(wanted) {
        bail!("refusing to write an unusable locale: {wanted:?}");
    }
    match &wanted.languages {
        Some(list) => {
            let mut rest = vec!["-array"];
            rest.extend(list.iter().map(String::as_str));
            simctl(
                &defaults_args(udid, "write", "AppleLanguages", &rest),
                TOOL_TIMEOUT,
            )
            .await?;
        }
        None if current.is_some_and(|c| c.languages.is_none()) => {}
        None => delete_default(udid, "AppleLanguages").await?,
    }
    match &wanted.region {
        Some(region) => {
            simctl(
                &defaults_args(udid, "write", "AppleLocale", &["-string", region]),
                TOOL_TIMEOUT,
            )
            .await?;
        }
        None if current.is_some_and(|c| c.region.is_none()) => {}
        None => delete_default(udid, "AppleLocale").await?,
    }
    let now = locale(udid).await?;
    if &now != wanted {
        bail!("the simulator's locale reads {now:?} after writing {wanted:?}");
    }
    Ok(())
}

/// Set in a simulator's settings record from just before its locale is written until the home
/// screen restart after it has finished, so a write whose restart never happened (a timeout, a
/// Node restart) is restarted next time even though the preferences already match.
pub const RESPRING_PENDING: &str = "simulator/respring_pending";

/// What it takes to bring a simulator to a locale.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocaleWork {
    /// The locale now; None when it cannot be read (then it is written regardless).
    pub current: Option<SimLocale>,
    /// The preferences differ (or cannot be read) and are written before the restart.
    pub write: bool,
}

/// None when the simulator already has `wanted` and no restart is owed; else the work to do.
pub async fn locale_work(
    udid: &str,
    wanted: &SimLocale,
    store: &crate::cleanup::SettingsStore,
) -> Option<LocaleWork> {
    let current = match locale(udid).await {
        Ok(now) => Some(now),
        Err(e) => {
            warn!(device = udid, error = %e, "cannot read the simulator's locale");
            None
        }
    };
    plan_locale(wanted, current, respring_pending(udid, store))
}

/// `locale_work` without the simulator: what to do given what it has now.
pub fn plan_locale(
    wanted: &SimLocale,
    current: Option<SimLocale>,
    pending: bool,
) -> Option<LocaleWork> {
    let write = current.as_ref() != Some(wanted);
    (write || pending).then_some(LocaleWork { current, write })
}

pub fn respring_pending(udid: &str, store: &crate::cleanup::SettingsStore) -> bool {
    store
        .get(udid)
        .is_some_and(|r| r.contains_key(RESPRING_PENDING))
}

/// Do `work`: mark the restart owed (persisted) before anything is written, write if needed,
/// restart the home screen, and only then clear the mark.
pub async fn apply_locale(
    udid: &str,
    wanted: &SimLocale,
    work: &LocaleWork,
    store: &crate::cleanup::SettingsStore,
) -> Result<()> {
    store.update(udid, |r| {
        r.insert(RESPRING_PENDING.into(), Some("1".into()));
    });
    if work.write {
        write_locale(udid, wanted, work.current.as_ref()).await?;
    }
    respring(udid).await?;
    store.update(udid, |r| {
        r.remove(RESPRING_PENDING);
    });
    Ok(())
}

/// How long SpringBoard may take to come back after a restart. Measured 5–30 s (ADR-0039);
/// bounded so a cleanup restoring the locale stays inside the Hub's 180 s.
const RESPRING_TIMEOUT: Duration = Duration::from_secs(60);
/// An app the readiness probe can always launch; it is stopped again at once.
const PROBE_APP: &str = "com.apple.Preferences";

/// Restart SpringBoard, which applies a language or region change in seconds where a reboot
/// takes half a minute or more, and wait until apps can be launched again. `bootstatus`
/// returns at once after a restart; a launch fails or blocks until SpringBoard is back.
pub async fn respring(udid: &str) -> Result<()> {
    simctl(
        &[
            "spawn",
            udid,
            "launchctl",
            "kickstart",
            "-k",
            "user/foreground/com.apple.SpringBoard",
        ],
        TOOL_TIMEOUT,
    )
    .await
    .context("restarting the simulator's home screen")?;
    let started = tokio::time::Instant::now();
    loop {
        if simctl(&["launch", udid, PROBE_APP], TOOL_TIMEOUT)
            .await
            .is_ok()
        {
            // Leave the home screen in front.
            return terminate(udid, PROBE_APP).await;
        }
        if started.elapsed() > RESPRING_TIMEOUT {
            bail!("the simulator's home screen did not come back after a restart");
        }
        sleep(Duration::from_millis(500)).await;
    }
}

/// What a grant records for cleanup to put back. The simulator must be booted.
pub async fn settings(udid: &str) -> Result<crate::cleanup::Settings> {
    let mut all = crate::cleanup::Settings::new();
    all.insert(APPEARANCE_SETTING.into(), appearance(udid).await?);
    // A locale that cannot be read is left out, so the appearance is still put back.
    match locale(udid).await {
        Ok(now) => insert_locale(&mut all, now),
        Err(e) => warn!(device = udid, error = %e, "cannot record the simulator's locale"),
    }
    Ok(all)
}

/// Put a locale into a record under its names.
pub fn insert_locale(record: &mut crate::cleanup::Settings, locale: SimLocale) {
    record.insert(
        LANGUAGES_SETTING.into(),
        locale.languages.map(|l| l.join(",")),
    );
    record.insert(REGION_SETTING.into(), locale.region);
}

/// The locale a record holds; None for a record without one (written by an older Node).
pub fn recorded_locale(record: &crate::cleanup::Settings) -> Option<SimLocale> {
    let languages = record.get(LANGUAGES_SETTING)?.as_ref().map(|l| {
        l.split(',')
            .filter(|s| !s.is_empty())
            .map(String::from)
            .collect()
    });
    let region = record.get(REGION_SETTING)?.clone();
    Some(SimLocale { languages, region })
}

/// Put back what `record` holds where it differs now; what was changed, in words. A value that
/// cannot be read now counts as different and is written, so an unreadable setting never fails
/// every cleanup in turn. A restart still owed (`RESPRING_PENDING`) is done.
pub async fn restore_settings(
    udid: &str,
    record: &crate::cleanup::Settings,
    store: &crate::cleanup::SettingsStore,
) -> Result<Vec<String>> {
    let mut changed = Vec::new();
    if let Some(Some(mode)) = record.get(APPEARANCE_SETTING) {
        let now = appearance(udid).await.unwrap_or_else(|e| {
            warn!(device = udid, error = %e, "cannot read the simulator's appearance");
            None
        });
        if now.as_deref() != Some(mode.as_str()) {
            set_appearance(udid, mode).await?;
            changed.push(format!("appearance {mode}"));
        }
    }
    match recorded_locale(record) {
        Some(wanted) => {
            if let Some(work) = locale_work(udid, &wanted, store).await {
                apply_locale(udid, &wanted, &work, store).await?;
                changed.push(format!(
                    "locale {}",
                    wanted.languages.as_deref().unwrap_or_default().join(",")
                ));
            }
        }
        None if respring_pending(udid, store) => {
            respring(udid).await?;
            store.update(udid, |r| {
                r.remove(RESPRING_PENDING);
            });
            changed.push("home screen restarted".into());
        }
        None => {}
    }
    Ok(changed)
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
pub(crate) mod tests {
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
    fn reads_the_language_array_defaults_prints_bare_or_quoted() {
        // As `defaults read -g AppleLanguages` printed it on an iOS 18.2 simulator.
        let out = "(\n    en,\n    \"de-DE\",\n    \"zh-Hans-CN\"\n)\n";
        assert_eq!(
            parse_defaults_array(out),
            Some(vec!["en".into(), "de-DE".into(), "zh-Hans-CN".into()])
        );
        assert_eq!(parse_defaults_array("(\n)"), Some(vec![]));
        assert_eq!(parse_defaults_array("de_DE"), None);
        // Anything that is not a plain locale value makes the whole array unreadable.
        assert_eq!(parse_defaults_array("(\n    \"-rf\"\n)"), None);
        assert_eq!(parse_defaults_array("(\n    \"de DE\"\n)"), None);
    }

    #[test]
    fn writes_only_plain_locale_values() {
        for good in [
            "en",
            "de-DE",
            "zh-Hans-CN",
            "en_IN",
            "en_US@calendar=gregorian",
            "es-419",
        ] {
            assert!(valid_pref_value(good), "{good}");
        }
        for bad in [
            "",
            "-array",
            "de DE",
            "de\nDE",
            "de;$(x)",
            "a'b",
            "a,b",
            &"x".repeat(65),
        ] {
            assert!(!valid_pref_value(bad), "{bad:?}");
        }
        let de = crate::device_config::Locale::parse("de_de").unwrap();
        let wanted = SimLocale::of(&de);
        assert_eq!(
            wanted.languages.as_deref(),
            Some(&["de-DE".to_string()][..])
        );
        assert_eq!(wanted.region.as_deref(), Some("de_DE"));
        assert!(writable(&wanted));
        // Unset keys are deleted, not written; an empty list is never written.
        assert!(writable(&SimLocale::default()));
        assert!(!writable(&SimLocale {
            languages: Some(vec![]),
            region: None
        }));
        assert!(!writable(&SimLocale {
            languages: Some(vec!["-g".into()]),
            region: None
        }));
    }

    #[test]
    fn builds_defaults_arguments_for_the_global_domain() {
        assert_eq!(
            defaults_args("SIM", "write", "AppleLanguages", &["-array", "de-DE", "en"]),
            [
                "spawn",
                "SIM",
                "defaults",
                "write",
                "-g",
                "AppleLanguages",
                "-array",
                "de-DE",
                "en"
            ]
        );
        assert_eq!(
            defaults_args("SIM", "read", "AppleLocale", &[]),
            ["spawn", "SIM", "defaults", "read", "-g", "AppleLocale"]
        );
    }

    #[test]
    fn a_record_gives_back_the_locale_it_was_made_from() {
        let mut record = crate::cleanup::Settings::new();
        record.insert(APPEARANCE_SETTING.into(), Some("light".into()));
        // A record from before the locale was recorded holds none.
        assert_eq!(recorded_locale(&record), None);
        record.insert(LANGUAGES_SETTING.into(), Some("en-IN,hi-IN".into()));
        record.insert(REGION_SETTING.into(), Some("en_IN".into()));
        assert_eq!(
            recorded_locale(&record),
            Some(SimLocale {
                languages: Some(vec!["en-IN".into(), "hi-IN".into()]),
                region: Some("en_IN".into())
            })
        );
        // Keys that were not set are put back as not set.
        record.insert(LANGUAGES_SETTING.into(), None);
        record.insert(REGION_SETTING.into(), None);
        assert_eq!(recorded_locale(&record), Some(SimLocale::default()));
    }

    /// A fake `xcrun simctl` for one udid (`FAKESIM-...`), its state in a directory of files:
    /// each global default in a file named by its key (an array as `defaults` prints it), the
    /// appearance in `appearance`, every call in `calls.log`. `shutdown` makes it refuse
    /// `spawn` until `bootstatus` boots it, `boot_delay` (seconds) slows that boot,
    /// `respring_fails` fails the home-screen restart, `listapps` is what `listapps` prints and
    /// `apps_late` how many calls first print no apps. `defaults` answers as measured on an iOS 18.2 simulator.
    pub(crate) struct FakeSim {
        pub dir: std::path::PathBuf,
    }

    impl FakeSim {
        pub fn get(&self, file: &str) -> Option<String> {
            std::fs::read_to_string(self.dir.join(file)).ok()
        }
        pub fn set(&self, file: &str, value: &str) {
            std::fs::write(self.dir.join(file), value).unwrap();
        }
        pub fn remove(&self, file: &str) {
            let _ = std::fs::remove_file(self.dir.join(file));
        }
        pub fn calls(&self) -> String {
            self.get("calls.log").unwrap_or_default()
        }
    }

    const FAKE_XCRUN_SCRIPT: &str = r#"#!/bin/bash
ROOT="__ROOT__"
shift # simctl
cmd="$1"; shift
U="$1"; D="$ROOT/$U"; mkdir -p "$D"; shift
log() { echo "$*" >> "$D/calls.log"; }
case "$cmd" in
  bootstatus) log bootstatus; if [ -f "$D/boot_delay" ]; then sleep "$(cat "$D/boot_delay")"; rm "$D/boot_delay"; fi; rm -f "$D/shutdown"; exit 0 ;;
  spawn)
    if [ -f "$D/shutdown" ]; then echo "Process spawn via launchd failed because device is not booted." >&2; exit 149; fi
    if [ "$1" = defaults ]; then
      verb="$2"; key="$4"; shift 4
      log "defaults $verb $key $*"
      case "$verb" in
        read)
          if [ -f "$D/$key" ]; then cat "$D/$key"; exit 0; fi
          echo "The domain/default pair of (kCFPreferencesAnyApplication, $key) does not exist" >&2
          exit 1 ;;
        write)
          if [ "$1" = -array ]; then
            shift; n=$#; i=0
            { echo "("; for v in "$@"; do i=$((i+1)); if [ $i -lt $n ]; then echo "    \"$v\","; else echo "    \"$v\""; fi; done; echo ")"; } > "$D/$key"
          else
            echo "$2" > "$D/$key"
          fi ;;
        delete)
          if [ -f "$D/$key" ]; then rm "$D/$key"; exit 0; fi
          printf 'Domain (kCFPreferencesAnyApplication) not found.\nDefaults have not been changed.\n' >&2
          exit 1 ;;
      esac
    elif [ "$1" = launchctl ]; then
      log respring
      if [ -f "$D/respring_fails" ]; then echo "kickstart failed" >&2; exit 1; fi
    fi ;;
  launch) log "launch $1"; echo "$1: 4242" ;;
  terminate) log "terminate $1" ;;
  ui)
    if [ -n "$2" ]; then log "ui $2"; echo "$2" > "$D/appearance";
    elif [ -f "$D/appearance" ]; then cat "$D/appearance";
    else echo "cannot read the appearance" >&2; exit 1; fi ;;
  listapps)
    log listapps
    if [ -f "$D/apps_late" ] && [ "$(cat "$D/apps_late")" -gt 0 ]; then
      echo $(( $(cat "$D/apps_late") - 1 )) > "$D/apps_late"
      echo '<plist version="1.0"><dict></dict></plist>'
    else
      cat "$D/listapps"
    fi ;;
  *) log "$cmd $*" ;;
esac
"#;

    /// The fake for `udid`, with its state cleared.
    pub(crate) fn fake(udid: &str) -> FakeSim {
        assert!(udid.starts_with("FAKESIM"));
        static ROOT: std::sync::OnceLock<std::path::PathBuf> = std::sync::OnceLock::new();
        let root = ROOT.get_or_init(|| {
            use std::os::unix::fs::PermissionsExt;
            let dir = tempfile::tempdir().unwrap().keep();
            let script = dir.join("xcrun");
            // Written by a separate `cp`: a test thread forking while this process holds the
            // script open for writing would make running it fail with ETXTBSY (see FakeAndroid).
            let draft = dir.join("xcrun.draft");
            std::fs::write(
                &draft,
                FAKE_XCRUN_SCRIPT.replace("__ROOT__", &dir.display().to_string()),
            )
            .unwrap();
            assert!(std::process::Command::new("cp")
                .arg(&draft)
                .arg(&script)
                .status()
                .unwrap()
                .success());
            std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
            let _ = FAKE_XCRUN.set(script.display().to_string());
            dir
        });
        let dir = root.join(udid);
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        mark_for_test(udid);
        FakeSim { dir }
    }

    fn store() -> crate::cleanup::SettingsStore {
        crate::cleanup::SettingsStore::in_memory()
    }

    fn sim_locale(languages: Option<&[&str]>, region: Option<&str>) -> SimLocale {
        SimLocale {
            languages: languages.map(|l| l.iter().map(|s| s.to_string()).collect()),
            region: region.map(String::from),
        }
    }

    #[tokio::test]
    async fn a_missing_key_is_deleted_without_error_or_not_touched_at_all() {
        let sim = fake("FAKESIM-delete");
        sim.set("AppleLanguages", "(\n    \"de-DE\"\n)");
        // AppleLocale is not set: `defaults delete` of it would fail ("Defaults have not been
        // changed."), so it is skipped when the read shows it unset...
        let wanted = SimLocale::default();
        let work = locale_work("FAKESIM-delete", &wanted, &store())
            .await
            .unwrap();
        apply_locale("FAKESIM-delete", &wanted, &work, &store())
            .await
            .unwrap();
        assert_eq!(sim.get("AppleLanguages"), None);
        assert!(!sim.calls().contains("defaults delete AppleLocale"));
        // ...and a delete that finds nothing is not an error either.
        delete_default("FAKESIM-delete", "AppleLocale")
            .await
            .unwrap();
        assert_eq!(
            locale("FAKESIM-delete").await.unwrap(),
            SimLocale::default()
        );
    }

    #[tokio::test]
    async fn an_unreadable_locale_is_written_back_rather_than_failing_the_restore() {
        let sim = fake("FAKESIM-unreadable");
        sim.set("AppleLanguages", "not an array");
        sim.set("appearance", "dark");
        let mut record = crate::cleanup::Settings::new();
        record.insert(APPEARANCE_SETTING.into(), Some("light".into()));
        insert_locale(
            &mut record,
            sim_locale(Some(&["en-IN", "hi-IN"]), Some("en_IN")),
        );
        let changed = restore_settings("FAKESIM-unreadable", &record, &store())
            .await
            .unwrap();
        assert_eq!(changed, ["appearance light", "locale en-IN,hi-IN"]);
        assert_eq!(
            locale("FAKESIM-unreadable").await.unwrap(),
            sim_locale(Some(&["en-IN", "hi-IN"]), Some("en_IN"))
        );
        assert!(sim.calls().contains("respring"));
        // An unreadable appearance is set too, not a failure.
        sim.remove("appearance");
        let changed = restore_settings("FAKESIM-unreadable", &record, &store())
            .await
            .unwrap();
        assert_eq!(changed, ["appearance light"]);
    }

    #[tokio::test]
    async fn a_restart_that_did_not_happen_is_owed_and_done_next_time() {
        let sim = fake("FAKESIM-pending");
        sim.set("AppleLanguages", "(\n    en\n)");
        sim.set("AppleLocale", "en_US");
        let records = store();
        let de = sim_locale(Some(&["de-DE"]), Some("de_DE"));
        sim.set("respring_fails", "");
        let work = locale_work("FAKESIM-pending", &de, &records).await.unwrap();
        assert!(work.write);
        assert!(apply_locale("FAKESIM-pending", &de, &work, &records)
            .await
            .is_err());
        // The preferences were written, so they match now, but the restart is still owed.
        assert_eq!(locale("FAKESIM-pending").await.unwrap(), de);
        assert!(respring_pending("FAKESIM-pending", &records));
        sim.remove("respring_fails");
        let work = locale_work("FAKESIM-pending", &de, &records).await.unwrap();
        assert!(!work.write, "nothing to write, only the restart");
        apply_locale("FAKESIM-pending", &de, &work, &records)
            .await
            .unwrap();
        assert!(!respring_pending("FAKESIM-pending", &records));
        assert_eq!(sim.calls().matches("respring").count(), 2);
        // Nothing owed and nothing different: nothing to do.
        assert_eq!(locale_work("FAKESIM-pending", &de, &records).await, None);
    }

    #[test]
    fn plans_a_write_only_where_the_locale_differs_or_is_unreadable() {
        let de = sim_locale(Some(&["de-DE"]), Some("de_DE"));
        assert_eq!(plan_locale(&de, Some(de.clone()), false), None);
        assert_eq!(
            plan_locale(&de, Some(de.clone()), true),
            Some(LocaleWork {
                current: Some(de.clone()),
                write: false
            })
        );
        assert!(plan_locale(&de, None, false).unwrap().write);
        assert!(
            plan_locale(&de, Some(SimLocale::default()), false)
                .unwrap()
                .write
        );
    }

    #[test]
    fn limits_the_log_stream_to_one_process_without_a_shell() {
        let args = log_stream_args("AAA", Some("My\"App"));
        assert_eq!(args.last().unwrap(), "process == \"MyApp\"");
        assert!(!log_stream_args("AAA", None).contains(&"--predicate".to_string()));
    }
}
