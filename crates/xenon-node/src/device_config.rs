//! `device.configure` (docs/adr/0024): the settings a session may change on its device, applied
//! for the lease the device is under and put back by cleanup (`cleanup.rs`, CFG-020).
//!
//! Each setting is a capability of its own (`capabilities::SETTINGS`): what works differs per
//! setting and platform, measured on real phones. A request naming one the device lacks is refused
//! whole, as `unsupported`, before anything is changed.
//!
//! Android goes through `adb shell`: `cmd alarm` for the clock and time zone, `cmd uimode` for
//! dark mode, `settings` for the font scale, `wm` for the density, and the Appium Settings app
//! (`io.appium.settings`, installed from the APK Appium ships) for the locale and mock location,
//! which `adb shell` cannot set itself. iOS goes through lockdown (language and region) and the
//! developer location service (`ios_location.rs`).

use crate::apps::DeviceLocks;
use crate::capabilities::{self, Features};
use crate::cleanup::{Runner, SettingsStore};
use crate::ios_device::{IosDevice, LANGUAGE, LANGUAGE_SETTLE, REGION};
use crate::ios_location::LocationSim;
use crate::leases::LeaseBook;
use crate::screen_lock::{self, LockState, Pin, ScreenLocks};
use anyhow::{anyhow, bail, Result};
use chrono::{DateTime, Utc};
use serde_json::{json, Map, Value};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::process::Command as Process;
use tokio::time::timeout;
use tracing::{info, warn};
use xenon_proto::{Command, CommandResult, Platform};

/// One adb call; installing the settings app is the slowest.
const STEP_TIMEOUT: Duration = Duration::from_secs(60);
/// How far the device clock may be from the one asked for, once set.
pub const CLOCK_TOLERANCE_S: i64 = 5;
/// A mock location reached the location service in under 4 s on the Galaxy S9+.
const LOCATION_WAIT: Duration = Duration::from_secs(8);

/// A rotation shows in `dumpsys window displays` within a second or so; read every 200 ms for
/// up to 2 s (measured on the Galaxy S9+).
const ROTATION_POLL: Duration = Duration::from_millis(200);
const ROTATION_LIMIT: Duration = Duration::from_secs(2);
/// How long an iPhone's input runner has to turn the phone (the POST and the read-back).
const ROTATION_TIMEOUT: Duration = Duration::from_secs(30);
/// The least a final read is given once the limit has run out, so a zero limit still reads once.
const MIN_READ: Duration = Duration::from_millis(500);

/// Appium Settings: sets the locale (it holds `CHANGE_CONFIGURATION`) and mock locations.
pub const SETTINGS_APP: &str = "io.appium.settings";
const LOCALE_RECEIVER: &str = "io.appium.settings/.receivers.LocaleSettingReceiver";
pub const LOCATION_SERVICE: &str = "io.appium.settings/.LocationService";
/// `Intent.FLAG_RECEIVER_FOREGROUND`.
const FOREGROUND: &str = "0x10000000";

/// Stop the mock location service; `am stopservice` fails when it was not running, which is
/// fine. Checked afterwards: the service must be gone.
pub async fn android_stop_location(adb: &str, udid: &str) -> Result<()> {
    shell(
        adb,
        udid,
        &format!("am stopservice {LOCATION_SERVICE}; true"),
    )
    .await?;
    let running = shell(
        adb,
        udid,
        &format!("dumpsys activity services {LOCATION_SERVICE}"),
    )
    .await?;
    if running.contains("ServiceRecord") {
        bail!("the mock location service is still running");
    }
    Ok(())
}

/// A BCP 47 tag reduced to what phones take: language, optional script and region.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Locale {
    pub language: String,
    pub script: Option<String>,
    pub region: Option<String>,
}

impl Locale {
    /// `de-DE`, `de_DE`, `zh-Hans-CN`, `es-419`, `fr`.
    pub fn parse(tag: &str) -> Option<Locale> {
        let mut parts = tag.split(['-', '_']);
        let language = parts.next()?;
        if !(2..=3).contains(&language.len()) || !language.chars().all(|c| c.is_ascii_alphabetic())
        {
            return None;
        }
        let mut script = None;
        let mut region = None;
        for part in parts {
            let alpha = part.chars().all(|c| c.is_ascii_alphabetic());
            let digits = part.chars().all(|c| c.is_ascii_digit());
            if part.len() == 4 && alpha && script.is_none() && region.is_none() {
                let mut s = part.to_ascii_lowercase();
                s[..1].make_ascii_uppercase();
                script = Some(s);
            } else if ((part.len() == 2 && alpha) || (part.len() == 3 && digits))
                && region.is_none()
            {
                region = Some(part.to_ascii_uppercase());
            } else {
                return None;
            }
        }
        Some(Locale {
            language: language.to_ascii_lowercase(),
            script,
            region,
        })
    }

    /// `de-DE`: Android's `persist.sys.locale` and iOS's language form.
    pub fn tag(&self) -> String {
        let mut tag = self.language.clone();
        for part in [&self.script, &self.region].into_iter().flatten() {
            tag.push('-');
            tag.push_str(part);
        }
        tag
    }

    /// `de_DE`: iOS's region format form.
    pub fn underscored(&self) -> String {
        self.tag().replace('-', "_")
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Location {
    pub latitude: f64,
    pub longitude: f64,
    pub altitude: Option<f64>,
}

/// The way up a screen is held.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Orientation {
    Portrait,
    Landscape,
}

impl Orientation {
    pub fn parse(name: &str) -> Option<Orientation> {
        match name {
            "portrait" => Some(Orientation::Portrait),
            "landscape" => Some(Orientation::Landscape),
            _ => None,
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Orientation::Portrait => "portrait",
            Orientation::Landscape => "landscape",
        }
    }

    /// The name WebDriver's orientation command uses.
    pub fn webdriver(&self) -> &'static str {
        match self {
            Orientation::Portrait => "PORTRAIT",
            Orientation::Landscape => "LANDSCAPE",
        }
    }
}

/// The shape a device reports it shows after a rotation; `Unknown` when it could not be read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Shown {
    Portrait,
    Landscape,
    Unknown,
}

impl Shown {
    pub fn as_str(&self) -> &'static str {
        match self {
            Shown::Portrait => "portrait",
            Shown::Landscape => "landscape",
            Shown::Unknown => "unknown",
        }
    }

    fn of(orientation: Orientation) -> Shown {
        match orientation {
            Orientation::Portrait => Shown::Portrait,
            Orientation::Landscape => Shown::Landscape,
        }
    }
}

/// Android's `user_rotation` for `target`: 0 is the natural way up, which is landscape on a
/// tablet and portrait on a phone, so the display's natural size decides what 1 means.
pub fn user_rotation(target: Orientation, natural: (u32, u32)) -> u8 {
    let natural_landscape = natural.0 > natural.1;
    match (target, natural_landscape) {
        (Orientation::Landscape, true) | (Orientation::Portrait, false) => 0,
        _ => 1,
    }
}

/// The `Physical size: WxH` line of `wm size`, never the `Override size:` one.
pub fn parse_physical_size(wm_size: &str) -> Option<(u32, u32)> {
    let size = wm_size
        .lines()
        .find_map(|l| l.trim().strip_prefix("Physical size:"))?;
    let (w, h) = size.trim().split_once('x')?;
    Some((w.parse().ok()?, h.parse().ok()?))
}

/// The shape of the first `cur=<w>x<h>` in `dumpsys window displays`: what the display shows now,
/// which an app that stays portrait does not change.
pub fn parse_shown(output: &str) -> Shown {
    let Some(at) = output.find("cur=") else {
        return Shown::Unknown;
    };
    let size = output[at + 4..].split_whitespace().next().unwrap_or("");
    let Some((w, h)) = size.split_once('x') else {
        return Shown::Unknown;
    };
    match (w.parse::<u32>(), h.parse::<u32>()) {
        (Ok(w), Ok(h)) if w > h => Shown::Landscape,
        (Ok(_), Ok(_)) => Shown::Portrait,
        _ => Shown::Unknown,
    }
}

/// A validated `device.configure` request; `None` leaves a setting alone.
#[derive(Debug, Default, Clone, PartialEq)]
pub struct Request {
    pub locale: Option<Locale>,
    pub time_zone: Option<String>,
    /// `true`: dark.
    pub dark: Option<bool>,
    pub font_scale: Option<f64>,
    pub display_density: Option<u32>,
    pub time: Option<DateTime<Utc>>,
    /// `Some(None)`: stop simulating.
    pub location: Option<Option<Location>>,
    /// `Some(None)`: remove the PIN this Node set (docs/adr/0055).
    pub screen_lock: Option<Option<Pin>>,
    pub orientation: Option<Orientation>,
}

/// The settings in the order they are applied: the clock's zone before the clock.
pub const ORDER: [&str; 9] = [
    "time_zone",
    "time",
    "locale",
    "appearance",
    "font_scale",
    "display_density",
    "location",
    "screen_lock",
    "orientation",
];

/// An IANA zone id (`Europe/Berlin`, `Etc/GMT+5`); it reaches `adb shell`, so nothing else passes.
pub fn valid_time_zone(zone: &str) -> bool {
    !zone.is_empty()
        && zone.len() <= 64
        && !zone.starts_with('/')
        && !zone.contains("..")
        && zone
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '_' | '+' | '-'))
}

fn number(value: &Value, name: &str) -> Result<f64, String> {
    value
        .as_f64()
        .filter(|n| n.is_finite())
        .ok_or_else(|| format!("{name} must be a number"))
}

impl Request {
    pub fn parse(params: &Map<String, Value>) -> Result<Request, String> {
        let mut request = Request::default();
        for (name, value) in params {
            match name.as_str() {
                "locale" => {
                    let tag = value.as_str().ok_or("locale must be a string")?;
                    request.locale =
                        Some(Locale::parse(tag).ok_or_else(|| format!("not a locale: {tag}"))?);
                }
                "time_zone" => {
                    let zone = value.as_str().ok_or("time_zone must be a string")?;
                    if !valid_time_zone(zone) {
                        return Err(format!("not a time zone: {zone}"));
                    }
                    request.time_zone = Some(zone.to_string());
                }
                "appearance" => {
                    request.dark = Some(match value.as_str() {
                        Some("dark") => true,
                        Some("light") => false,
                        _ => return Err("appearance must be light or dark".into()),
                    });
                }
                "font_scale" => {
                    let scale = number(value, name)?;
                    if !(0.5..=3.0).contains(&scale) {
                        return Err("font_scale must be between 0.5 and 3".into());
                    }
                    request.font_scale = Some(scale);
                }
                "display_density" => {
                    let dpi = value
                        .as_u64()
                        .filter(|d| (72..=1000).contains(d))
                        .ok_or("display_density must be a whole number of dpi from 72 to 1000")?;
                    request.display_density = Some(dpi as u32);
                }
                "time" => {
                    let text = value.as_str().ok_or("time must be an RFC 3339 string")?;
                    let time = DateTime::parse_from_rfc3339(text)
                        .map_err(|_| format!("not an RFC 3339 time: {text}"))?;
                    request.time = Some(time.with_timezone(&Utc));
                }
                "location" => {
                    request.location = Some(if value.is_null() {
                        None
                    } else {
                        let latitude = number(&value["latitude"], "location.latitude")?;
                        let longitude = number(&value["longitude"], "location.longitude")?;
                        if !(-90.0..=90.0).contains(&latitude)
                            || !(-180.0..=180.0).contains(&longitude)
                        {
                            return Err("location is out of range".into());
                        }
                        let altitude = match value.get("altitude") {
                            None | Some(Value::Null) => None,
                            Some(a) => Some(number(a, "location.altitude")?),
                        };
                        Some(Location {
                            latitude,
                            longitude,
                            altitude,
                        })
                    });
                }
                "screen_lock" => {
                    request.screen_lock = Some(if value.is_null() {
                        None
                    } else {
                        // The value is never quoted back: it is the PIN.
                        let pin = value
                            .get("pin")
                            .and_then(Value::as_str)
                            .and_then(Pin::parse)
                            .ok_or("screen_lock must be { pin: 4 to 16 digits } or null")?;
                        Some(pin)
                    });
                }
                "orientation" => {
                    request.orientation = Some(
                        value
                            .as_str()
                            .and_then(Orientation::parse)
                            .ok_or("orientation must be portrait or landscape")?,
                    );
                }
                // A newer Hub asking for a setting this Node does not know: refused whole.
                other => return Err(format!("unknown setting: {other}")),
            }
        }
        if request.names().is_empty() {
            return Err("no setting given".into());
        }
        Ok(request)
    }

    /// The settings asked for, in `ORDER`.
    pub fn names(&self) -> Vec<&'static str> {
        ORDER
            .into_iter()
            .filter(|name| match *name {
                "time_zone" => self.time_zone.is_some(),
                "time" => self.time.is_some(),
                "locale" => self.locale.is_some(),
                "appearance" => self.dark.is_some(),
                "font_scale" => self.font_scale.is_some(),
                "display_density" => self.display_density.is_some(),
                "location" => self.location.is_some(),
                "screen_lock" => self.screen_lock.is_some(),
                "orientation" => self.orientation.is_some(),
                _ => false,
            })
            .collect()
    }
}

/// The capability a setting needs: `device.<name>`.
pub fn capability(name: &str) -> &'static str {
    capabilities::SETTINGS
        .into_iter()
        .find(|c| c.strip_prefix("device.") == Some(name))
        .unwrap_or("device.unknown")
}

/// Settings of `request` the device lacks, by name.
pub fn unsupported(
    request: &Request,
    platform: Platform,
    udid: &str,
    features: Features,
) -> Vec<&'static str> {
    request
        .names()
        .into_iter()
        .filter(|name| !capabilities::supports_on(platform, udid, features, capability(name)))
        .collect()
}

/// `device.configure` on a simulator (docs/adr/0039): appearance, locale and location through
/// simctl. Cleanup puts back the appearance and locale recorded at the grant and always clears
/// a simulated location.
///
/// The locale is written to the simulator's global preferences and the home screen restarted,
/// which kills every running app, WebDriverAgent included: refused with `device_busy` while
/// an Appium session runs or is starting, unless the simulator already has that locale.
///
/// Before the first change of the appearance or locale, the value it replaces is recorded in
/// `store` when the grant's record lacks it (the grant's read failed or timed out), so cleanup
/// always has something to put back; a locale that cannot be read then is refused instead.
pub(crate) async fn simulator_configure(
    udid: &str,
    request: &Request,
    busy: bool,
    store: &crate::cleanup::SettingsStore,
    applied: &mut Vec<&'static str>,
) -> Result<(), Failure> {
    use crate::simulator;
    let failed = |e: anyhow::Error| fail("configure_failed", format!("{e:#}"));
    let recorded = |name: &str| store.get(udid).is_some_and(|r| r.contains_key(name));
    // simctl spawn and ui need a running simulator; a grant can come before Appium boots it.
    if request.locale.is_some() || request.dark.is_some() {
        simulator::boot(udid).await.map_err(failed)?;
    }
    for name in request.names() {
        match name {
            "locale" => {
                let wanted = simulator::SimLocale::of(request.locale.as_ref().unwrap());
                if !simulator::writable(&wanted) {
                    return Err(fail("invalid_params", "not a locale a simulator takes"));
                }
                if let Some(work) = simulator::locale_work(udid, &wanted, store).await {
                    if busy {
                        return Err(fail(
                            "device_busy",
                            "changing a simulator's locale restarts its home screen and every app, including the running WebDriverAgent; set it before starting automation",
                        ));
                    }
                    if !recorded(simulator::LANGUAGES_SETTING) {
                        let Some(before) = work.current.clone() else {
                            return Err(fail(
                                "configure_failed",
                                "the simulator's locale cannot be read, so it could not be put back after the lease",
                            ));
                        };
                        store.update(udid, |r| simulator::insert_locale(r, before));
                    }
                    simulator::apply_locale(udid, &wanted, &work, store)
                        .await
                        .map_err(failed)?;
                }
            }
            "appearance" => {
                let mode = if request.dark.unwrap() {
                    "dark"
                } else {
                    "light"
                };
                if !recorded(simulator::APPEARANCE_SETTING) {
                    let before = simulator::appearance(udid).await.map_err(failed)?;
                    store.update(udid, |r| {
                        r.insert(simulator::APPEARANCE_SETTING.into(), before);
                    });
                }
                simulator::set_appearance(udid, mode)
                    .await
                    .map_err(failed)?;
            }
            "location" => match request.location.unwrap() {
                Some(at) => simulator::set_location(udid, at.latitude, at.longitude)
                    .await
                    .map_err(failed)?,
                None => simulator::clear_location(udid).await.map_err(failed)?,
            },
            // Refused up front by the capability table.
            other => return Err(fail("unsupported", format!("{other} on a simulator"))),
        }
        applied.push(name);
    }
    Ok(())
}

/// A failure with the code the Hub maps to a status.
#[derive(Debug)]
pub struct Failure {
    pub code: &'static str,
    pub message: String,
}

fn fail(code: &'static str, message: impl Into<String>) -> Failure {
    Failure {
        code,
        message: message.into(),
    }
}

/// Run a program with a time limit; stdout and stderr together.
pub async fn run_tool(program: &str, args: &[&str], limit: Duration) -> Result<String> {
    let mut child = Process::new(program);
    child
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let output = timeout(limit, child.output())
        .await
        .map_err(|_| anyhow!("{program} {} timed out", args.join(" ")))?
        .map_err(|e| anyhow!("running {program}: {e}"))?;
    let mut text = String::from_utf8_lossy(&output.stdout).into_owned();
    text.push_str(&String::from_utf8_lossy(&output.stderr));
    if !output.status.success() {
        bail!("{program} {} failed: {}", args.join(" "), text.trim());
    }
    Ok(text)
}

/// `adb shell` on one device; the script runs in the device's shell.
pub async fn shell(adb: &str, udid: &str, script: &str) -> Result<String> {
    run_tool(adb, &["-s", udid, "shell", script], STEP_TIMEOUT).await
}

/// The density `wm density` reports in effect: the override if there is one, else the physical.
pub fn parse_density(output: &str) -> Option<u32> {
    let value = |prefix: &str| {
        output
            .lines()
            .find_map(|l| l.trim().strip_prefix(prefix))
            .and_then(|v| v.trim().parse().ok())
    };
    value("Override density:").or_else(|| value("Physical density:"))
}

/// `yes`, `no` or `auto` from `cmd uimode night`.
pub fn parse_night(output: &str) -> Option<String> {
    output
        .lines()
        .find_map(|l| l.trim().strip_prefix("Night mode:"))
        .map(|v| v.trim().to_string())
}

/// Make sure Appium Settings is on the device with the grant the request needs. Its permission
/// and app-op are Appium's normal state for it, so cleanup leaves them.
pub async fn ensure_settings_app(
    adb: &str,
    apk: Option<&PathBuf>,
    udid: &str,
    locale: bool,
    location: bool,
) -> Result<(), Failure> {
    let path = shell(adb, udid, &format!("pm path {SETTINGS_APP}"))
        .await
        .unwrap_or_default();
    if !path.contains("package:") {
        let Some(apk) = apk else {
            return Err(fail(
                "unsupported",
                "Appium Settings is not installed and this Node has no APK for it",
            ));
        };
        let apk = apk.display().to_string();
        let out = run_tool(
            adb,
            &["-s", udid, "install", "-r", "-g", &apk],
            STEP_TIMEOUT,
        )
        .await
        .map_err(|e| {
            fail(
                "configure_failed",
                format!("installing Appium Settings: {e:#}"),
            )
        })?;
        if !out.contains("Success") {
            return Err(fail(
                "configure_failed",
                format!("installing Appium Settings: {}", out.trim()),
            ));
        }
        info!(device = udid, "Appium Settings installed");
    }
    let mut script = Vec::new();
    if locale {
        script.push(format!(
            "pm grant {SETTINGS_APP} android.permission.CHANGE_CONFIGURATION"
        ));
    }
    if location {
        script.push(format!(
            "appops set {SETTINGS_APP} android:mock_location allow"
        ));
    }
    if !script.is_empty() {
        shell(adb, udid, &script.join(" && ")).await.map_err(|e| {
            fail(
                "configure_failed",
                format!("granting Appium Settings: {e:#}"),
            )
        })?;
    }
    Ok(())
}

/// Set the system locale through Appium Settings and check it took.
pub async fn android_set_locale(adb: &str, udid: &str, locale: &Locale) -> Result<()> {
    // On the foreground queue: after the clock is set, Android 10's background broadcast queue
    // stalled for about a minute on the Galaxy S9+, and the broadcast with it.
    let mut script = format!(
        "am broadcast -f {FOREGROUND} -a io.appium.settings.locale -n {LOCALE_RECEIVER} --es lang {}",
        locale.language
    );
    if let Some(region) = &locale.region {
        script.push_str(&format!(" --es country {region}"));
    }
    if let Some(s) = &locale.script {
        script.push_str(&format!(" --es script {s}"));
    }
    let out = shell(adb, udid, &script).await?;
    if !out.contains("result=-1") {
        bail!("Appium Settings refused the locale: {}", out.trim());
    }
    let now = shell(adb, udid, "getprop persist.sys.locale").await?;
    if !now.trim().eq_ignore_ascii_case(&locale.tag()) {
        bail!(
            "the locale is {} after setting {}",
            now.trim(),
            locale.tag()
        );
    }
    Ok(())
}

/// The device clock, in seconds since the epoch.
pub async fn android_clock(adb: &str, udid: &str) -> Result<i64> {
    let out = shell(adb, udid, "date +%s").await?;
    out.trim()
        .parse()
        .map_err(|_| anyhow!("unexpected `date` output: {}", out.trim()))
}

/// Set the clock, turning automatic time off first so the network does not set it back.
pub async fn android_set_time(adb: &str, udid: &str, time: DateTime<Utc>) -> Result<()> {
    shell(
        adb,
        udid,
        &format!(
            "settings put global auto_time 0 && cmd alarm set-time {}",
            time.timestamp_millis()
        ),
    )
    .await?;
    let now = android_clock(adb, udid).await?;
    let wanted = time.timestamp();
    // The device's clock has moved on a little since it was set.
    if !(wanted - 1..=wanted + CLOCK_TOLERANCE_S).contains(&now) {
        bail!("the clock reads {now} after setting {wanted}");
    }
    Ok(())
}

pub async fn android_set_time_zone(adb: &str, udid: &str, zone: &str) -> Result<()> {
    shell(
        adb,
        udid,
        &format!("settings put global auto_time_zone 0 && cmd alarm set-timezone {zone}"),
    )
    .await?;
    let now = shell(adb, udid, "getprop persist.sys.timezone").await?;
    if now.trim() != zone {
        bail!("the time zone is {} after setting {zone}", now.trim());
    }
    Ok(())
}

/// Dark mode through `cmd uimode`. Some vendors lock it (Samsung on Android 10:
/// `mNightModeLocked=true`), and then the device cannot do it: `unsupported`.
pub async fn android_set_night(adb: &str, udid: &str, night: &str) -> Result<(), Failure> {
    let out = shell(
        adb,
        udid,
        &format!("cmd uimode night {night}; cmd uimode night"),
    )
    .await
    .map_err(|e| fail("configure_failed", format!("{e:#}")))?;
    // The last line answers the second command.
    let now = out.lines().rev().find_map(parse_night);
    if now.as_deref() == Some(night) {
        return Ok(());
    }
    let state = shell(adb, udid, "dumpsys uimode").await.unwrap_or_default();
    if state.contains("mNightModeLocked=true") {
        return Err(fail(
            "unsupported",
            "this device locks dark mode (mNightModeLocked); adb cannot change it",
        ));
    }
    Err(fail(
        "configure_failed",
        format!("night mode is {now:?} after setting {night}"),
    ))
}

pub async fn android_set_density(adb: &str, udid: &str, dpi: u32) -> Result<()> {
    // Always an explicit value: `wm density reset` went to 560 dpi on a Galaxy S9+ that was at
    // 420, because Samsung's resolution setting overrides the size, not the density.
    let out = shell(adb, udid, &format!("wm density {dpi} && wm density")).await?;
    if parse_density(&out) != Some(dpi) {
        bail!(
            "the density is {:?} after setting {dpi}",
            parse_density(&out)
        );
    }
    Ok(())
}

pub async fn android_set_font_scale(adb: &str, udid: &str, scale: f64) -> Result<()> {
    let out = shell(
        adb,
        udid,
        &format!("settings put system font_scale {scale} && settings get system font_scale"),
    )
    .await?;
    let now: Option<f64> = out.trim().parse().ok();
    if now.is_none_or(|n| (n - scale).abs() > 0.001) {
        bail!("the font scale is {} after setting {scale}", out.trim());
    }
    Ok(())
}

/// Whether `dumpsys location` shows a mock GPS fix at `at`. Android formats the numbers in the
/// device's locale: `52.516300,13.377700` in English, `52,516300,13,377700` in German.
pub fn reports_mock_location(dumpsys: &str, at: Location) -> bool {
    let dot = format!("gps {:.6},{:.6}", at.latitude, at.longitude);
    let comma = format!(
        "gps {},{}",
        format!("{:.6}", at.latitude).replace('.', ","),
        format!("{:.6}", at.longitude).replace('.', ",")
    );
    dumpsys
        .lines()
        .any(|l| (l.contains(&dot) || l.contains(&comma)) && l.contains("mock"))
}

/// Start or stop Appium Settings' mock location; a set one is checked in the location service.
pub async fn android_set_location(adb: &str, udid: &str, location: Option<Location>) -> Result<()> {
    let Some(at) = location else {
        return android_stop_location(adb, udid).await;
    };
    let mut script = format!(
        "am start-foreground-service --user 0 -n {LOCATION_SERVICE} --es longitude {} --es latitude {}",
        at.longitude, at.latitude
    );
    if let Some(alt) = at.altitude {
        script.push_str(&format!(" --es altitude {alt}"));
    }
    let out = shell(adb, udid, &script).await?;
    if out.contains("Error") {
        bail!("starting the mock location: {}", out.trim());
    }
    let wanted = format!("{:.6},{:.6}", at.latitude, at.longitude);
    let started = tokio::time::Instant::now();
    loop {
        let now = shell(adb, udid, "dumpsys location").await?;
        if reports_mock_location(&now, at) {
            return Ok(());
        }
        if started.elapsed() > LOCATION_WAIT {
            bail!("the location service does not report the mock location {wanted}");
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

/// A fake Android device for tests: `adb shell` runs the script with `settings`, `getprop`,
/// `cmd`, `wm`, `date`, `am`, `pm`, `appops` and `dumpsys` backed by files in `<dir>/device`, so
/// the real scripts and their quoting are exercised.
#[cfg(all(test, unix))]
pub(crate) mod fake {
    use std::path::{Path, PathBuf};

    pub struct FakeAndroid {
        pub adb: PathBuf,
        pub store: PathBuf,
    }

    impl FakeAndroid {
        pub fn new(dir: &Path) -> FakeAndroid {
            let store = dir.join("device");
            std::fs::create_dir_all(store.join("settings")).unwrap();
            let script = format!(
                r#"#!/bin/sh
S="{store}"
case "$3" in
  shell) ;;
  *) case "$*" in *get-state*) echo device ;; *install*) echo Success ;; esac; exit 0 ;;
esac
settings() {{
  f="$S/settings/$2.$3"
  case "$1" in
    get) if [ -f "$f" ]; then cat "$f"; else echo null; fi ;;
    put) printf '%s' "$4" > "$f" ;;
    delete) rm -f "$f" ;;
  esac
}}
getprop() {{
  case "$1" in
    persist.sys.timezone) cat "$S/tz" ;;
    persist.sys.locale) cat "$S/locale" ;;
    ro.product.locale) cat "$S/ro_locale" 2>/dev/null ;;
  esac
}}
date() {{ echo $(( $(/bin/date +%s) + $(cat "$S/offset") )); }}
{lock}
cmd() {{
  case "$1" in lock_settings|-l) lock_cmd "$@"; return $? ;; esac
  case "$1 $2" in
    "alarm set-timezone") printf '%s' "$3" > "$S/tz" ;;
    "alarm set-time") echo $(( $3 / 1000 - $(/bin/date +%s) )) > "$S/offset" ;;
    "uimode night")
      if [ -n "$3" ] && [ ! -f "$S/night_locked" ]; then printf '%s' "$3" > "$S/night"; fi
      echo "Night mode: $(cat "$S/night")" ;;
  esac
}}
wm() {{
  if [ "$1" = size ]; then
    if [ -f "$S/size" ]; then echo "Physical size: $(cat "$S/size")"; fi
    return 0
  fi
  if [ -n "$2" ]; then printf '%s' "$2" > "$S/density"; fi
  echo "Physical density: 420"
  if [ "$(cat "$S/density")" != 420 ]; then echo "Override density: $(cat "$S/density")"; fi
}}
pm() {{
  case "$1 $2" in
    "list packages") echo "package:io.appium.settings" ;;
    path*) echo "package:/data/app/base.apk" ;;
  esac
}}
appops() {{ :; }}
am() {{
  case "$1" in
    broadcast) lang=""; country=""
      while [ $# -gt 0 ]; do
        case "$1 $2" in "--es lang") lang="$3" ;; "--es country") country="$3" ;; esac; shift
      done
      printf '%s-%s' "$lang" "$country" > "$S/locale"
      echo "Broadcast completed: result=-1" ;;
    start-foreground-service) lat=""; lon=""
      while [ $# -gt 0 ]; do
        case "$1 $2" in "--es latitude") lat="$3" ;; "--es longitude") lon="$3" ;; esac; shift
      done
      printf '%s' "$lat,$lon" > "$S/mock" ; echo "Starting service" ;;
    stopservice)
      if [ -f "$S/mock" ]; then rm -f "$S/mock"; echo "Service stopped"
      else echo "Service not stopped: was not running."; return 255; fi ;;
  esac
}}
dumpsys() {{
  case "$1" in
    location) if [ -f "$S/mock" ]; then
        echo "    gps: Location[gps $(cat "$S/mock" | awk -F, '{{printf "%.6f,%.6f", $1, $2}}') hAcc=1 mock]"; fi ;;
    activity) if [ -f "$S/mock" ]; then echo "  * ServiceRecord{{1 u0 io.appium.settings/.LocationService}}"; fi ;;
    window) if [ -f "$S/display_seq" ]; then
        cur=$(cut -d' ' -f1 "$S/display_seq"); rest=$(cut -s -d' ' -f2- "$S/display_seq")
        if [ -n "$rest" ]; then printf '%s' "$rest" > "$S/display_cur_next"; mv "$S/display_cur_next" "$S/display_seq"; fi
        echo "    cur=$cur app=1"
      elif [ -f "$S/display_cur" ]; then
        echo "    init=1440x2960 560dpi base=1080x2220 420dpi cur=$(cat "$S/display_cur") app=1080x2094"; fi ;;
    uimode) if [ -f "$S/night_locked" ]; then echo "mNightModeLocked=true"; fi ;;
  esac
}}
shift 3
eval "$*"
"#,
                store = store.display(),
                lock = crate::screen_lock::fake::lock_settings_function(&store, "lock_cmd"),
            );
            for (file, value) in [
                ("tz", "Asia/Kolkata"),
                ("locale", "en-US"),
                ("density", "420"),
                ("night", "no"),
                ("offset", "0"),
                ("size", "1440x2960"),
            ] {
                std::fs::write(store.join(file), value).unwrap();
            }
            let adb = dir.join("adb");
            // Through `write_script`'s `cp`: an ETXTBSY here would look to a cleanup like settings
            // it could not read.
            crate::test_support::write_script(&adb, &script);
            FakeAndroid { adb, store }
        }

        pub fn get(&self, file: &str) -> Option<String> {
            std::fs::read_to_string(self.store.join(file)).ok()
        }

        pub fn set(&self, file: &str, value: &str) {
            std::fs::write(self.store.join(file), value).unwrap();
        }
    }
}

/// What the Node needs of the rest of itself to configure a device.
pub struct DeviceConfig {
    adb: String,
    settings_apk: Option<PathBuf>,
    features: Features,
    book: Arc<Mutex<LeaseBook>>,
    locks: Arc<DeviceLocks>,
    ios: Box<dyn IosDevice>,
    locations: Arc<dyn LocationSim>,
    language_settle: Duration,
    /// How often, and for how long, to read the display after a rotation.
    rotation_poll: Duration,
    rotation_limit: Duration,
    /// Simulators' settings records, the Cleaner's (docs/adr/0039).
    simulator_records: Arc<SettingsStore>,
    /// The PINs this Node set, the Cleaner's (docs/adr/0055).
    screen_locks: Arc<ScreenLocks>,
}

/// A simulator's whole `device.configure`, inside the Hub's 120 s: a boot, a locale write and
/// a home-screen restart. A restart cut short is owed and done by the next call or cleanup.
const SIMULATOR_CONFIGURE_TIMEOUT: Duration = Duration::from_secs(100);

impl DeviceConfig {
    pub fn new(
        adb: String,
        settings_apk: Option<PathBuf>,
        features: Features,
        book: Arc<Mutex<LeaseBook>>,
        locks: Arc<DeviceLocks>,
        ios: Box<dyn IosDevice>,
        locations: Arc<dyn LocationSim>,
    ) -> Self {
        DeviceConfig {
            adb,
            settings_apk,
            features,
            book,
            locks,
            ios,
            locations,
            language_settle: LANGUAGE_SETTLE,
            rotation_poll: ROTATION_POLL,
            rotation_limit: ROTATION_LIMIT,
            simulator_records: Arc::new(SettingsStore::in_memory()),
            screen_locks: Arc::new(ScreenLocks::in_memory()),
        }
    }

    /// Share the Cleaner's record of screen-lock PINs, so cleanup removes what a session set.
    pub fn with_screen_locks(mut self, locks: Arc<ScreenLocks>) -> Self {
        self.screen_locks = locks;
        self
    }

    /// Share the Cleaner's settings records, so a simulator's value is recorded before a change
    /// the grant did not record, and an owed home-screen restart is known to cleanup.
    pub fn with_settings_store(mut self, store: Arc<SettingsStore>) -> Self {
        self.simulator_records = store;
        self
    }

    /// How long to wait for an iPhone's home screen after a language write (tests: none).
    pub fn with_language_settle(mut self, settle: Duration) -> Self {
        self.language_settle = settle;
        self
    }

    /// Read the display once after a rotation instead of waiting for it to settle (tests).
    pub fn with_rotation_settle(mut self, poll: Duration, limit: Duration) -> Self {
        self.rotation_poll = poll;
        self.rotation_limit = limit;
        self
    }

    /// Carry out `device.configure`. `busy` says whether a WebDriver session (running or
    /// starting) or a stream's input runner is on the device, which an iOS language change
    /// would kill; it is asked once the device's lock is held, so a session that started while
    /// this waited counts.
    pub async fn run(
        &self,
        command: &Command,
        platform: Option<Platform>,
        busy: &(dyn Fn() -> bool + Send + Sync),
        runner: &(dyn Fn() -> Option<Arc<dyn Runner>> + Send + Sync),
    ) -> CommandResult {
        let id = &command.command_id;
        let udid = &command.device_udid;
        let Some(platform) = platform else {
            return CommandResult::error(id, "device_unreachable", "the device is not attached");
        };
        let request = match Request::parse(&command.params) {
            Ok(r) => r,
            Err(e) => return CommandResult::error(id, "invalid_params", e),
        };
        let missing = unsupported(&request, platform, udid, self.features);
        if !missing.is_empty() {
            return CommandResult::error(
                id,
                "unsupported",
                format!("this device cannot set {}", missing.join(", ")),
            );
        }
        let _device = self.locks.lock(udid).await;
        // Checked again under the lock: a cleanup may have ended the lease while this waited.
        if !self
            .book
            .lock()
            .unwrap()
            .allows_input(udid, command.fencing_token())
        {
            return CommandResult::error(id, "lease_not_current", "the lease has ended");
        }
        let busy = busy();
        // Looked up under the lock, so a runner is never held while this waited for it.
        let runner = runner();
        let mut applied = Vec::new();
        let mut shown = None;
        let outcome = match platform {
            Platform::Ios if crate::simulator::is_simulator(udid) => tokio::time::timeout(
                SIMULATOR_CONFIGURE_TIMEOUT,
                simulator_configure(udid, &request, busy, &self.simulator_records, &mut applied),
            )
            .await
            .unwrap_or_else(|_| {
                Err(fail(
                    "configure_failed",
                    format!(
                        "the simulator did not finish within {} s",
                        SIMULATOR_CONFIGURE_TIMEOUT.as_secs()
                    ),
                ))
            }),
            Platform::Android => self.android(udid, &request, &mut applied, &mut shown).await,
            Platform::Ios => {
                self.ios(udid, &request, busy, runner, &mut applied, &mut shown)
                    .await
            }
        };
        match outcome {
            Ok(()) => {
                info!(device = udid, settings = ?applied, "device configured");
                let mut body = Map::new();
                body.insert("applied".into(), json!(applied));
                if let Some(requested) = request.orientation {
                    let current = shown.unwrap_or(Shown::Unknown);
                    body.insert(
                        "orientation".into(),
                        json!({"requested": requested.as_str(), "current": current.as_str()}),
                    );
                }
                CommandResult::ok(id, body)
            }
            Err(e) => {
                warn!(device = udid, error = e.message, applied = ?applied, "device configuration failed");
                // What was applied stays until cleanup puts it back; the message says what.
                let message = if applied.is_empty() {
                    e.message
                } else {
                    format!("{} (already applied: {})", e.message, applied.join(", "))
                };
                CommandResult::error(id, e.code, message)
            }
        }
    }

    async fn android(
        &self,
        udid: &str,
        request: &Request,
        applied: &mut Vec<&'static str>,
        shown: &mut Option<Shown>,
    ) -> Result<(), Failure> {
        let adb = self.adb.as_str();
        // Rotation changes auto-rotate and the held rotation, and cleanup can only put them back
        // from the settings recorded at the grant. A slow device (a cold-booted emulator) may have
        // timed that read out; refuse before changing anything rather than leave it turned.
        if request.orientation.is_some() && self.simulator_records.get(udid).is_none() {
            return Err(fail(
                "configure_failed",
                "the device's settings were not recorded when it was granted, so a rotation could \
                 not be undone; try again once the device has settled",
            ));
        }
        let wants_locale = request.locale.is_some();
        let wants_location = matches!(request.location, Some(Some(_)));
        if wants_locale || wants_location {
            ensure_settings_app(
                adb,
                self.settings_apk.as_ref(),
                udid,
                wants_locale,
                wants_location,
            )
            .await?;
        }
        let failed = |e: anyhow::Error| fail("configure_failed", format!("{e:#}"));
        for name in request.names() {
            match name {
                "time_zone" => {
                    android_set_time_zone(adb, udid, request.time_zone.as_deref().unwrap())
                        .await
                        .map_err(failed)?
                }
                "time" => android_set_time(adb, udid, request.time.unwrap())
                    .await
                    .map_err(failed)?,
                "locale" => android_set_locale(adb, udid, request.locale.as_ref().unwrap())
                    .await
                    .map_err(failed)?,
                "appearance" => {
                    let night = if request.dark.unwrap() { "yes" } else { "no" };
                    android_set_night(adb, udid, night).await?
                }
                "font_scale" => android_set_font_scale(adb, udid, request.font_scale.unwrap())
                    .await
                    .map_err(failed)?,
                "display_density" => {
                    android_set_density(adb, udid, request.display_density.unwrap())
                        .await
                        .map_err(failed)?
                }
                "location" => android_set_location(adb, udid, request.location.unwrap())
                    .await
                    .map_err(failed)?,
                "screen_lock" => {
                    self.android_screen_lock(udid, request.screen_lock.clone().unwrap())
                        .await?
                }
                "orientation" => {
                    *shown = Some(
                        self.android_rotate(udid, request.orientation.unwrap())
                            .await?,
                    )
                }
                _ => {}
            }
            applied.push(name);
        }
        Ok(())
    }

    /// Turn auto-rotate off and hold the display the way asked, then read what it shows. The
    /// natural size is needed to know which `user_rotation` is landscape; without it the setting
    /// fails rather than guess. A read-back that fails is `Unknown`, never an error: the app may
    /// keep its own orientation, which is the answer's point.
    async fn android_rotate(&self, udid: &str, target: Orientation) -> Result<Shown, Failure> {
        let adb = self.adb.as_str();
        let natural = shell(adb, udid, "wm size")
            .await
            .ok()
            .and_then(|o| parse_physical_size(&o))
            .ok_or_else(|| {
                fail(
                    "configure_failed",
                    "cannot read the device's natural size, so cannot tell which way to turn it",
                )
            })?;
        let rotation = user_rotation(target, natural);
        shell(
            adb,
            udid,
            &format!(
                "settings put system accelerometer_rotation 0 && \
                 settings put system user_rotation {rotation}"
            ),
        )
        .await
        .map_err(|e| fail("configure_failed", format!("{e:#}")))?;
        let wanted = Shown::of(target);
        let started = std::time::Instant::now();
        let mut last = Shown::Unknown;
        loop {
            // Bounded by what is left of the limit: a hung read must not hold the command for
            // `shell`'s whole step timeout. A read that fails or times out changes nothing.
            let left = self.rotation_limit.saturating_sub(started.elapsed());
            if let Ok(Ok(output)) = timeout(
                left.max(MIN_READ),
                shell(adb, udid, "dumpsys window displays"),
            )
            .await
            {
                last = parse_shown(&output);
            }
            if last == wanted || started.elapsed() >= self.rotation_limit {
                return Ok(last);
            }
            tokio::time::sleep(self.rotation_poll).await;
        }
    }

    /// Set a PIN on a device with no lock, recorded before it is set; or remove the one this
    /// Node set. A lock the Node did not set is never touched (docs/adr/0055).
    async fn android_screen_lock(&self, udid: &str, pin: Option<Pin>) -> Result<(), Failure> {
        let adb = self.adb.as_str();
        let failed = |e: anyhow::Error| fail("configure_failed", format!("{e:#}"));
        let Some(pin) = pin else {
            return match screen_lock::remove_recorded(adb, udid, &self.screen_locks)
                .await
                .map_err(failed)?
            {
                screen_lock::Removed::NoneRecorded => {
                    match screen_lock::state(adb, udid).await.map_err(failed)? {
                        LockState::Set => Err(fail(
                            "device_busy",
                            "the device has a screen lock this session did not set",
                        )),
                        _ => Ok(()),
                    }
                }
                _ => Ok(()),
            };
        };
        let state = screen_lock::state(adb, udid).await.map_err(failed)?;
        if self.screen_locks.get(udid).is_some() {
            if state != LockState::None {
                return Err(fail(
                    "device_busy",
                    "a screen lock is already set; remove it (screen_lock null) before setting another",
                ));
            }
            // Recorded by an earlier attempt that never reached the device: retried below.
            self.screen_locks.forget(udid);
        }
        match state {
            LockState::None => {}
            LockState::Set => {
                return Err(fail("device_busy", "the device already has a screen lock"))
            }
            LockState::Unavailable => {
                return Err(fail(
                    "unsupported",
                    "the device has no `cmd lock_settings` (Android 8 or later)",
                ))
            }
        }
        // Written before the PIN is set: a Node that stops in between must still know it.
        self.screen_locks
            .record(udid, &pin)
            .map_err(|e| fail("configure_failed", format!("recording the PIN: {e:#}")))?;
        screen_lock::set(adb, udid, &pin).await.map_err(failed)
    }

    async fn ios(
        &self,
        udid: &str,
        request: &Request,
        busy: bool,
        runner: Option<Arc<dyn Runner>>,
        applied: &mut Vec<&'static str>,
        shown: &mut Option<Shown>,
    ) -> Result<(), Failure> {
        // Checked before anything is applied, so `{locale, orientation}` never changes the
        // locale and then fails.
        if request.orientation.is_some() && runner.is_none() {
            return Err(fail(
                "no_runner",
                "the iPhone's input runner is not running; open its screen in Remote control",
            ));
        }
        for name in request.names() {
            match name {
                "orientation" => {
                    if let (Some(to), Some(runner)) = (request.orientation, runner.as_ref()) {
                        // A runner that stopped answering must not hold the command (and the
                        // device lock) until the Hub's own deadline.
                        let seen = timeout(ROTATION_TIMEOUT, runner.set_orientation(to))
                            .await
                            .map_err(|_| {
                                fail(
                                    "configure_failed",
                                    format!(
                                        "turning the iPhone did not finish within {} s",
                                        ROTATION_TIMEOUT.as_secs()
                                    ),
                                )
                            })?
                            .map_err(|e| fail("configure_failed", format!("{e:#}")))?;
                        *shown = Some(seen);
                    }
                }
                "locale" => {
                    self.ios_locale(udid, request.locale.as_ref().unwrap(), busy)
                        .await?
                }
                "location" => {
                    let result = match request.location.unwrap() {
                        Some(at) => self.locations.set(udid, at.latitude, at.longitude).await,
                        None => self.locations.clear(udid).await.map(|_| ()),
                    };
                    result.map_err(|e| fail("configure_failed", format!("{e:#}")))?;
                }
                // Refused up front by the capability table.
                other => return Err(fail("unsupported", format!("{other} on iOS"))),
            }
            applied.push(name);
        }
        Ok(())
    }

    /// Region format first (no restart), then the language, which restarts the home screen and
    /// every app: refused while a runner or WebDriver session would be killed by it.
    async fn ios_locale(&self, udid: &str, locale: &Locale, busy: bool) -> Result<(), Failure> {
        let failed = |e: anyhow::Error| fail("configure_failed", format!("{e:#}"));
        let (languages, regions) = self.ios.supported(udid).await.map_err(failed)?;
        let region = locale.underscored();
        if !regions.is_empty() && !regions.contains(&region) {
            return Err(fail(
                "invalid_params",
                format!("the device does not offer the region {region}"),
            ));
        }
        // The full tag where the device lists it (en-GB, pt-BR), else the bare language (de).
        let language = if languages.is_empty() || languages.contains(&locale.tag()) {
            locale.tag()
        } else if languages.contains(&locale.language) {
            locale.language.clone()
        } else {
            return Err(fail(
                "invalid_params",
                format!("the device does not offer the language {}", locale.tag()),
            ));
        };
        let now = self.ios.settings(udid).await.map_err(failed)?;
        let current = |name: &str| now.get(name).cloned().flatten();
        if current(LANGUAGE).as_deref() != Some(language.as_str()) && busy {
            return Err(fail(
                "device_busy",
                "changing the iPhone's language restarts every app, including the running WebDriverAgent or input runner; set it before starting automation or a stream",
            ));
        }
        for (name, value) in [(REGION, region), (LANGUAGE, language)] {
            if current(name).as_deref() == Some(value.as_str()) {
                continue;
            }
            self.ios
                .set_setting(udid, name, &value)
                .await
                .map_err(failed)?;
            let read = self.ios.settings(udid).await.map_err(failed)?;
            if read.get(name).cloned().flatten().as_deref() != Some(value.as_str()) {
                return Err(fail(
                    "configure_failed",
                    format!("{name} did not take {value}"),
                ));
            }
            if name == LANGUAGE {
                // Answer once apps can be launched again, so the test does not start too early.
                tokio::time::sleep(self.language_settle).await;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    fn params(value: Value) -> Map<String, Value> {
        value.as_object().unwrap().clone()
    }

    #[test]
    fn parses_locales_as_phones_take_them() {
        let de = Locale::parse("de_de").unwrap();
        assert_eq!(de.tag(), "de-DE");
        assert_eq!(de.underscored(), "de_DE");
        assert_eq!(Locale::parse("zh-hans-cn").unwrap().tag(), "zh-Hans-CN");
        assert_eq!(Locale::parse("es-419").unwrap().tag(), "es-419");
        assert_eq!(Locale::parse("fr").unwrap().region, None);
        for bad in [
            "",
            "d",
            "deutsch",
            "de-DE-x",
            "de;reboot",
            "de-D E",
            "de--DE",
        ] {
            assert!(Locale::parse(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn parses_a_request_and_lists_it_in_apply_order() {
        let request = Request::parse(&params(json!({
            "location": {"latitude": 52.5, "longitude": 13.4},
            "font_scale": 1.3,
            "time": "2030-01-01T00:00:00Z",
            "time_zone": "Europe/Berlin",
        })))
        .unwrap();
        assert_eq!(
            request.names(),
            ["time_zone", "time", "font_scale", "location"]
        );
        let stop = Request::parse(&params(json!({"location": null}))).unwrap();
        assert_eq!(stop.location, Some(None));
    }

    #[test]
    fn refuses_what_could_reach_the_shell_or_is_out_of_range() {
        for bad in [
            json!({}),
            json!({"time_zone": "Europe/Berlin; reboot"}),
            json!({"time_zone": "../etc"}),
            json!({"appearance": "sepia"}),
            json!({"font_scale": 9}),
            json!({"display_density": 40}),
            json!({"display_density": 420.5}),
            json!({"time": "tomorrow"}),
            json!({"location": {"latitude": 91, "longitude": 0}}),
            json!({"location": {"latitude": "1", "longitude": 0}}),
            json!({"wifi": false}),
        ] {
            assert!(Request::parse(&params(bad.clone())).is_err(), "{bad}");
        }
    }

    #[test]
    fn parses_an_orientation_and_refuses_anything_else() {
        let request = Request::parse(&params(json!({"orientation": "landscape"}))).unwrap();
        assert_eq!(request.orientation, Some(Orientation::Landscape));
        assert_eq!(request.names(), ["orientation"]);
        for bad in [
            json!({"orientation": "sideways"}),
            json!({"orientation": 1}),
            json!({"orientation": null}),
        ] {
            assert!(Request::parse(&params(bad.clone())).is_err(), "{bad}");
        }
    }

    #[test]
    fn maps_orientation_to_user_rotation_by_the_natural_shape() {
        assert_eq!(user_rotation(Orientation::Portrait, (1440, 2960)), 0);
        assert_eq!(user_rotation(Orientation::Landscape, (1440, 2960)), 1);
        assert_eq!(user_rotation(Orientation::Landscape, (2560, 1600)), 0);
        assert_eq!(user_rotation(Orientation::Portrait, (2560, 1600)), 1);
    }

    #[test]
    fn reads_the_physical_size_not_the_override() {
        assert_eq!(
            parse_physical_size("Physical size: 1440x2960\nOverride size: 1080x2220"),
            Some((1440, 2960))
        );
        assert_eq!(parse_physical_size("garbage"), None);
    }

    #[test]
    fn reads_the_shape_shown() {
        let line = |cur: &str| {
            format!("    init=1440x2960 560dpi base=1080x2220 420dpi cur={cur} app=1080x2094 rng=1080x1017-2094x2031")
        };
        assert_eq!(parse_shown(&line("1080x2220")), Shown::Portrait);
        assert_eq!(parse_shown(&line("2220x1080")), Shown::Landscape);
        assert_eq!(parse_shown("nothing to see"), Shown::Unknown);
        assert_eq!(parse_shown(&line("garbage")), Shown::Unknown);
    }

    #[cfg(unix)]
    async fn rotate(device: &fake::FakeAndroid, orientation: &str) -> CommandResult {
        rotate_within(device, orientation, Duration::ZERO, Duration::ZERO).await
    }

    #[cfg(unix)]
    async fn rotate_within(
        device: &fake::FakeAndroid,
        orientation: &str,
        poll: Duration,
        limit: Duration,
    ) -> CommandResult {
        let config = android_config(&device.adb, granted()).with_rotation_settle(poll, limit);
        config
            .run(
                &configure(json!({ "orientation": orientation }), 7),
                Some(Platform::Android),
                &|| false,
                &|| None,
            )
            .await
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn rotates_an_android_device_and_answers_what_it_shows() {
        let dir = tempfile::tempdir().unwrap();
        let device = fake::FakeAndroid::new(dir.path());
        device.set("display_cur", "2220x1080");
        let result = rotate(&device, "landscape").await;
        assert_eq!(result.status, xenon_proto::CommandStatus::Ok, "{result:?}");
        assert_eq!(
            device
                .get("settings/system.accelerometer_rotation")
                .unwrap(),
            "0"
        );
        assert_eq!(device.get("settings/system.user_rotation").unwrap(), "1");
        let body = result.result.unwrap();
        assert_eq!(
            body["orientation"],
            json!({"requested": "landscape", "current": "landscape"})
        );
        assert_eq!(body["applied"], json!(["orientation"]));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn answers_portrait_when_the_app_stays_portrait() {
        let dir = tempfile::tempdir().unwrap();
        let device = fake::FakeAndroid::new(dir.path());
        device.set("display_cur", "1080x2220");
        let result = rotate(&device, "landscape").await;
        assert_eq!(result.status, xenon_proto::CommandStatus::Ok, "{result:?}");
        let body = result.result.unwrap();
        assert_eq!(
            body["orientation"],
            json!({"requested": "landscape", "current": "portrait"})
        );
        assert_eq!(body["applied"], json!(["orientation"]));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn answers_unknown_when_the_read_back_fails() {
        let dir = tempfile::tempdir().unwrap();
        let device = fake::FakeAndroid::new(dir.path());
        let result = rotate(&device, "landscape").await;
        assert_eq!(result.status, xenon_proto::CommandStatus::Ok, "{result:?}");
        let body = result.result.unwrap();
        assert_eq!(
            body["orientation"],
            json!({"requested": "landscape", "current": "unknown"})
        );
        assert_eq!(body["applied"], json!(["orientation"]));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn refuses_to_rotate_when_the_natural_size_is_unreadable() {
        let dir = tempfile::tempdir().unwrap();
        let device = fake::FakeAndroid::new(dir.path());
        std::fs::remove_file(device.store.join("size")).unwrap();
        let result = rotate(&device, "landscape").await;
        assert_eq!(result.error.unwrap().code, "configure_failed");
        assert_eq!(device.get("settings/system.accelerometer_rotation"), None);
        assert_eq!(device.get("settings/system.user_rotation"), None);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn keeps_reading_until_the_device_shows_the_shape_asked_for() {
        let dir = tempfile::tempdir().unwrap();
        let device = fake::FakeAndroid::new(dir.path());
        device.set("display_seq", "1080x2220 2220x1080");
        let result = rotate_within(
            &device,
            "landscape",
            Duration::from_millis(5),
            Duration::from_secs(5),
        )
        .await;
        let body = result.result.unwrap();
        assert_eq!(body["orientation"]["current"], "landscape");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn answers_the_last_shape_when_the_device_never_turns() {
        let dir = tempfile::tempdir().unwrap();
        let device = fake::FakeAndroid::new(dir.path());
        device.set("display_cur", "1080x2220");
        let result = rotate_within(
            &device,
            "landscape",
            Duration::from_millis(5),
            Duration::from_millis(100),
        )
        .await;
        let body = result.result.unwrap();
        assert_eq!(body["orientation"]["current"], "portrait");
        assert_eq!(body["applied"], json!(["orientation"]));
    }

    #[test]
    fn names_the_settings_a_device_lacks() {
        let request = Request::parse(&params(json!({
            "locale": "de-DE", "time_zone": "UTC", "font_scale": 1.2
        })))
        .unwrap();
        let none = Features::default();
        assert_eq!(
            unsupported(&request, Platform::Ios, "x", none),
            ["time_zone", "font_scale"]
        );
        // Android sets the locale through the settings app, which needs its APK.
        assert_eq!(
            unsupported(&request, Platform::Android, "x", none),
            ["locale"]
        );
        let with_apk = Features {
            android_settings: true,
            ..none
        };
        assert!(unsupported(&request, Platform::Android, "x", with_apk).is_empty());
    }

    #[test]
    fn reads_the_density_in_effect_and_the_night_mode() {
        assert_eq!(parse_density("Physical density: 420\n"), Some(420));
        assert_eq!(
            parse_density("Physical density: 420\nOverride density: 560\n"),
            Some(560)
        );
        assert_eq!(parse_density("nonsense"), None);
        assert_eq!(parse_night("Night mode: yes\n").as_deref(), Some("yes"));
    }

    #[test]
    fn finds_the_mock_location_in_any_locale() {
        let at = Location {
            latitude: 52.5163,
            longitude: 13.3777,
            altitude: None,
        };
        // As a Galaxy S9+ printed it in English and in German.
        assert!(reports_mock_location(
            "    gps: Location[gps 52.516300,13.377700 hAcc=1 et=+13d mock]",
            at
        ));
        assert!(reports_mock_location(
            "    gps: Location[gps 52,516300,13,377700 hAcc=1 et=+13d21h49m35s707ms vAcc=??? mock]",
            at
        ));
        assert!(!reports_mock_location(
            "    gps: Location[gps 52.516300,13.377700 hAcc=1]",
            at
        ));
    }

    #[test]
    fn capability_names_follow_the_setting_names() {
        for name in ORDER {
            assert_eq!(capability(name), format!("device.{name}"));
        }
    }

    #[cfg(unix)]
    fn configure(params: Value, token: u64) -> Command {
        Command {
            command_id: format!("configure:{token}"),
            command_type: xenon_proto::CommandType::DeviceConfigure,
            device_udid: "SER".into(),
            fencing_token: token.to_string(),
            deadline: "2999-01-01T00:00:00Z".into(),
            params: params.as_object().unwrap().clone(),
        }
    }

    /// A book where SER is under the lease with token 7.
    #[cfg(unix)]
    pub(crate) fn granted() -> Arc<Mutex<LeaseBook>> {
        let mut book = LeaseBook::default();
        let mut grant = configure(json!({"lease_id": "l7"}), 7);
        grant.command_type = xenon_proto::CommandType::LeaseGrant;
        book.apply(&grant);
        Arc::new(Mutex::new(book))
    }

    #[cfg(unix)]
    pub(crate) fn android_config(
        adb: &std::path::Path,
        book: Arc<Mutex<LeaseBook>>,
    ) -> DeviceConfig {
        DeviceConfig::new(
            adb.display().to_string(),
            Some("/x/settings.apk".into()),
            Features {
                android_settings: true,
                ..Features::default()
            },
            book,
            Arc::default(),
            Box::new(crate::ios_device::Usb),
            Arc::new(crate::ios_location::IosLocations::default()),
        )
        .with_settings_store(recorded_store())
    }

    /// A store holding SER's grant record, as `remember_settings` leaves it.
    #[cfg(unix)]
    fn recorded_store() -> Arc<SettingsStore> {
        let store = Arc::new(SettingsStore::in_memory());
        store.replace(
            "SER",
            Some([("font_scale".to_string(), Some("1.0".to_string()))].into()),
        );
        store
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn refuses_a_rotation_when_the_grant_recorded_no_settings() {
        let dir = tempfile::tempdir().unwrap();
        let device = fake::FakeAndroid::new(dir.path());
        let config = android_config(&device.adb, granted())
            .with_settings_store(Arc::new(SettingsStore::in_memory()));
        let result = config
            .run(
                &configure(json!({ "orientation": "landscape" }), 7),
                Some(Platform::Android),
                &|| false,
                &|| None,
            )
            .await;
        let error = result.error.unwrap();
        assert_eq!(error.code, "configure_failed");
        assert!(error.message.contains("not recorded"), "{}", error.message);
        // Nothing was changed on the device.
        assert_eq!(device.get("settings/system.accelerometer_rotation"), None);
        assert_eq!(device.get("settings/system.user_rotation"), None);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn applies_every_android_setting_and_checks_each() {
        let dir = tempfile::tempdir().unwrap();
        let device = fake::FakeAndroid::new(dir.path());
        let config = android_config(&device.adb, granted());
        let time = Utc::now() + chrono::Duration::days(400);
        let result = config
            .run(
                &configure(
                    json!({
                        "locale": "de-DE",
                        "time_zone": "Europe/Berlin",
                        "font_scale": 1.3,
                        "display_density": 480,
                        "time": time.to_rfc3339(),
                        "location": {"latitude": 52.5163, "longitude": 13.3777},
                    }),
                    7,
                ),
                Some(Platform::Android),
                &|| false,
                &|| None,
            )
            .await;
        assert_eq!(result.status, xenon_proto::CommandStatus::Ok, "{result:?}");
        let applied: Vec<&str> = ORDER
            .into_iter()
            .filter(|n| !["appearance", "screen_lock", "orientation"].contains(n))
            .collect();
        assert_eq!(result.result.as_ref().unwrap()["applied"], json!(applied));
        assert_eq!(device.get("tz").unwrap(), "Europe/Berlin");
        assert_eq!(device.get("locale").unwrap(), "de-DE");
        assert_eq!(device.get("density").unwrap(), "480");
        assert_eq!(device.get("settings/system.font_scale").unwrap(), "1.3");
        assert_eq!(device.get("settings/global.auto_time").unwrap(), "0");
        assert_eq!(device.get("settings/global.auto_time_zone").unwrap(), "0");
        assert_eq!(device.get("mock").unwrap(), "52.5163,13.3777");
        let offset: i64 = device.get("offset").unwrap().trim().parse().unwrap();
        assert!((offset - 400 * 86400).abs() <= 30, "{offset}");

        // Stopping the simulated location.
        let stop = config
            .run(
                &configure(json!({"location": null}), 7),
                Some(Platform::Android),
                &|| false,
                &|| None,
            )
            .await;
        assert_eq!(stop.status, xenon_proto::CommandStatus::Ok, "{stop:?}");
        assert_eq!(device.get("mock"), None);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn refuses_without_the_lease_or_the_capability_and_changes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let device = fake::FakeAndroid::new(dir.path());
        let config = android_config(&device.adb, granted());
        let stale = config
            .run(
                &configure(json!({"time_zone": "UTC"}), 6),
                Some(Platform::Android),
                &|| false,
                &|| None,
            )
            .await;
        assert_eq!(stale.error.as_ref().unwrap().code, "lease_not_current");
        // iOS cannot take a time zone: refused whole, the locale included.
        let ios = config
            .run(
                &configure(json!({"time_zone": "UTC", "locale": "de-DE"}), 7),
                Some(Platform::Ios),
                &|| false,
                &|| None,
            )
            .await;
        let error = ios.error.unwrap();
        assert_eq!(error.code, "unsupported");
        assert!(error.message.contains("time_zone"), "{}", error.message);
        assert_eq!(device.get("tz").unwrap(), "Asia/Kolkata");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_vendor_lock_on_dark_mode_is_unsupported() {
        let dir = tempfile::tempdir().unwrap();
        let device = fake::FakeAndroid::new(dir.path());
        let adb = device.adb.display().to_string();
        android_set_night(&adb, "SER", "yes").await.unwrap();
        assert_eq!(device.get("night").unwrap(), "yes");
        device.set("night_locked", "");
        let error = android_set_night(&adb, "SER", "no").await.unwrap_err();
        assert_eq!(error.code, "unsupported");
        assert_eq!(device.get("night").unwrap(), "yes");
        // Not offered on Android at all until a phone has been seen to take it.
        let config = android_config(&device.adb, granted());
        let result = config
            .run(
                &configure(json!({"appearance": "dark"}), 7),
                Some(Platform::Android),
                &|| false,
                &|| None,
            )
            .await;
        assert_eq!(result.error.unwrap().code, "unsupported");
    }

    /// An input runner that answers a rotation with `shown` and notes what it was asked.
    struct FakeInputRunner {
        shown: Shown,
        asked: Arc<Mutex<Vec<Orientation>>>,
    }

    impl Runner for FakeInputRunner {
        fn home(&self) -> futures_util::future::BoxFuture<'_, Result<()>> {
            Box::pin(async { Ok(()) })
        }

        fn terminate<'a>(
            &'a self,
            _bundle_id: &'a str,
        ) -> futures_util::future::BoxFuture<'a, Result<()>> {
            Box::pin(async { Ok(()) })
        }

        fn set_orientation(
            &self,
            to: Orientation,
        ) -> futures_util::future::BoxFuture<'_, Result<Shown>> {
            Box::pin(async move {
                self.asked.lock().unwrap().push(to);
                Ok(self.shown)
            })
        }
    }

    /// An input runner that never answers a rotation.
    struct HungRunner;

    impl Runner for HungRunner {
        fn home(&self) -> futures_util::future::BoxFuture<'_, Result<()>> {
            Box::pin(async { Ok(()) })
        }

        fn terminate<'a>(
            &'a self,
            _bundle_id: &'a str,
        ) -> futures_util::future::BoxFuture<'a, Result<()>> {
            Box::pin(async { Ok(()) })
        }

        fn set_orientation(
            &self,
            _to: Orientation,
        ) -> futures_util::future::BoxFuture<'_, Result<Shown>> {
            Box::pin(std::future::pending())
        }
    }

    fn iphone_config(writes: Arc<Mutex<Vec<(String, String)>>>) -> DeviceConfig {
        DeviceConfig::new(
            "adb".into(),
            None,
            Features {
                ios_input: true,
                ..Features::default()
            },
            granted(),
            Arc::default(),
            Box::new(FakePhone {
                settings: Arc::default(),
                writes,
            }),
            Arc::new(crate::ios_location::IosLocations::default()),
        )
        .with_language_settle(Duration::ZERO)
    }

    async fn rotate_iphone(
        shown: Shown,
        params: Value,
        with_runner: bool,
    ) -> (CommandResult, Vec<Orientation>, usize) {
        let asked = Arc::new(Mutex::new(Vec::new()));
        let writes = Arc::new(Mutex::new(Vec::new()));
        let runner: Option<Arc<dyn Runner>> = with_runner.then(|| {
            Arc::new(FakeInputRunner {
                shown,
                asked: asked.clone(),
            }) as Arc<dyn Runner>
        });
        let result = iphone_config(writes.clone())
            .run(
                &configure(params, 7),
                Some(Platform::Ios),
                &|| false,
                &move || runner.clone(),
            )
            .await;
        let asked = asked.lock().unwrap().clone();
        let written = writes.lock().unwrap().len();
        (result, asked, written)
    }

    #[tokio::test]
    async fn rotates_an_iphone_through_its_running_input_runner() {
        let (result, asked, _) =
            rotate_iphone(Shown::Landscape, json!({"orientation": "landscape"}), true).await;
        assert_eq!(result.status, xenon_proto::CommandStatus::Ok, "{result:?}");
        let body = result.result.unwrap();
        assert_eq!(
            body["orientation"],
            json!({"requested": "landscape", "current": "landscape"})
        );
        assert_eq!(body["applied"], json!(["orientation"]));
        assert_eq!(asked, [Orientation::Landscape]);
    }

    #[tokio::test(start_paused = true)]
    async fn fails_the_rotation_of_an_iphone_whose_input_runner_hangs() {
        let runner: Arc<dyn Runner> = Arc::new(HungRunner);
        let result = iphone_config(Arc::default())
            .run(
                &configure(json!({"orientation": "landscape"}), 7),
                Some(Platform::Ios),
                &|| false,
                &move || Some(runner.clone()),
            )
            .await;
        let error = result.error.unwrap();
        assert_eq!(error.code, "configure_failed");
        assert!(
            error.message.contains("did not finish"),
            "{}",
            error.message
        );
    }

    #[tokio::test]
    async fn refuses_an_iphone_with_no_input_runner() {
        let (result, asked, _) =
            rotate_iphone(Shown::Landscape, json!({"orientation": "landscape"}), false).await;
        let error = result.error.unwrap();
        assert_eq!(error.code, "no_runner");
        assert!(
            error.message.contains("open its screen"),
            "{}",
            error.message
        );
        assert!(asked.is_empty());
    }

    #[tokio::test]
    async fn changes_nothing_else_when_an_iphone_has_no_input_runner() {
        let (result, _, written) = rotate_iphone(
            Shown::Landscape,
            json!({"locale": "de-DE", "orientation": "landscape"}),
            false,
        )
        .await;
        let error = result.error.unwrap();
        assert_eq!(error.code, "no_runner");
        assert!(
            !error.message.contains("already applied"),
            "{}",
            error.message
        );
        assert_eq!(written, 0);
    }

    #[tokio::test]
    async fn answers_portrait_when_the_iphone_app_stays_portrait() {
        let (result, asked, _) =
            rotate_iphone(Shown::Portrait, json!({"orientation": "landscape"}), true).await;
        assert_eq!(result.status, xenon_proto::CommandStatus::Ok, "{result:?}");
        assert_eq!(
            result.result.unwrap()["orientation"],
            json!({"requested": "landscape", "current": "portrait"})
        );
        assert_eq!(asked, [Orientation::Landscape]);
    }

    /// An iPhone in memory: lockdown settings and the lists it offers.
    struct FakePhone {
        settings: Arc<Mutex<crate::cleanup::Settings>>,
        writes: Arc<Mutex<Vec<(String, String)>>>,
    }

    impl IosDevice for FakePhone {
        fn settings<'a>(
            &'a self,
            _udid: &'a str,
        ) -> futures_util::future::BoxFuture<'a, Result<crate::cleanup::Settings>> {
            let now = self.settings.lock().unwrap().clone();
            Box::pin(async move { Ok(now) })
        }
        fn set_setting<'a>(
            &'a self,
            _udid: &'a str,
            key: &'a str,
            value: &'a str,
        ) -> futures_util::future::BoxFuture<'a, Result<()>> {
            self.writes
                .lock()
                .unwrap()
                .push((key.to_string(), value.to_string()));
            self.settings
                .lock()
                .unwrap()
                .insert(key.to_string(), Some(value.to_string()));
            Box::pin(async { Ok(()) })
        }
        fn supported<'a>(
            &'a self,
            _udid: &'a str,
        ) -> futures_util::future::BoxFuture<'a, Result<(Vec<String>, Vec<String>)>> {
            Box::pin(async {
                Ok((
                    vec!["en-IN".into(), "de".into(), "en-GB".into()],
                    vec!["en_IN".into(), "de_DE".into(), "en_GB".into()],
                ))
            })
        }
        fn wipe_container<'a>(
            &'a self,
            _udid: &'a str,
            _bundle_id: &'a str,
        ) -> futures_util::future::BoxFuture<'a, Result<bool>> {
            Box::pin(async { Ok(false) })
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_iphone_gets_its_region_then_its_language_and_never_under_a_runner() {
        let settings = Arc::new(Mutex::new(crate::cleanup::Settings::from([
            (LANGUAGE.to_string(), Some("en-IN".to_string())),
            (REGION.to_string(), Some("en_IN".to_string())),
        ])));
        let writes = Arc::new(Mutex::new(Vec::new()));
        let config = DeviceConfig::new(
            "adb".into(),
            None,
            Features::default(),
            granted(),
            Arc::default(),
            Box::new(FakePhone {
                settings: settings.clone(),
                writes: writes.clone(),
            }),
            Arc::new(crate::ios_location::IosLocations::default()),
        )
        .with_language_settle(Duration::ZERO);
        let de = configure(json!({"locale": "de-DE"}), 7);
        // A runner or WebDriver session is up: the language would kill it.
        let busy = config
            .run(&de, Some(Platform::Ios), &|| true, &|| None)
            .await;
        assert_eq!(busy.error.unwrap().code, "device_busy");
        assert!(writes.lock().unwrap().is_empty());
        // Free: region first, then the language the phone lists (de, not de-DE).
        let ok = config
            .run(&de, Some(Platform::Ios), &|| false, &|| None)
            .await;
        assert_eq!(ok.status, xenon_proto::CommandStatus::Ok, "{ok:?}");
        assert_eq!(
            *writes.lock().unwrap(),
            [
                (REGION.to_string(), "de_DE".to_string()),
                (LANGUAGE.to_string(), "de".to_string())
            ]
        );
        // A region the phone does not offer is refused before anything is written.
        let bad = config
            .run(
                &configure(json!({"locale": "xx-QQ"}), 7),
                Some(Platform::Ios),
                &|| false,
                &|| None,
            )
            .await;
        assert_eq!(bad.error.unwrap().code, "invalid_params");
        // Already set: nothing to write, so a running runner does not stop it.
        writes.lock().unwrap().clear();
        let unchanged = config
            .run(
                &configure(json!({"locale": "de-DE"}), 7),
                Some(Platform::Ios),
                &|| true,
                &|| None,
            )
            .await;
        assert_eq!(unchanged.status, xenon_proto::CommandStatus::Ok);
        assert!(writes.lock().unwrap().is_empty());
    }

    /// A simulator `udid` under the lease with token 7, configured through `DeviceConfig`.
    fn simulator_config(
        udid: &str,
        locks: Arc<DeviceLocks>,
        store: Arc<SettingsStore>,
    ) -> (Arc<DeviceConfig>, Command) {
        let mut grant = configure(json!({"lease_id": "l7"}), 7);
        grant.command_type = xenon_proto::CommandType::LeaseGrant;
        grant.device_udid = udid.into();
        let mut book = LeaseBook::default();
        book.apply(&grant);
        let config = DeviceConfig::new(
            "adb".into(),
            None,
            Features::default(),
            Arc::new(Mutex::new(book)),
            locks,
            Box::new(crate::ios_device::Usb),
            Arc::new(crate::ios_location::IosLocations::default()),
        )
        .with_settings_store(store);
        let mut command = configure(json!({"locale": "de-DE"}), 7);
        command.device_udid = udid.into();
        (Arc::new(config), command)
    }

    fn english(sim: &crate::simulator::tests::FakeSim) {
        sim.set("AppleLanguages", "(\n    en\n)");
        sim.set("AppleLocale", "en_US");
        sim.set("appearance", "light");
    }

    #[tokio::test]
    async fn a_simulator_session_that_started_while_configure_waited_makes_it_busy() {
        let udid = "FAKESIM-cfg-busy";
        let sim = crate::simulator::tests::fake(udid);
        english(&sim);
        let locks: Arc<DeviceLocks> = Arc::default();
        let (config, command) =
            simulator_config(udid, locks.clone(), Arc::new(SettingsStore::in_memory()));
        let session = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let held = locks.lock(udid).await;
        let task = tokio::spawn({
            let session = session.clone();
            async move {
                let busy = move || session.load(std::sync::atomic::Ordering::SeqCst);
                config
                    .run(&command, Some(Platform::Ios), &busy, &|| None)
                    .await
            }
        });
        tokio::time::sleep(Duration::from_millis(100)).await;
        // A session starts while configure waits for the device: it counts.
        session.store(true, std::sync::atomic::Ordering::SeqCst);
        drop(held);
        let result = task.await.unwrap();
        assert_eq!(result.error.unwrap().code, "device_busy");
        assert_eq!(sim.get("AppleLocale").as_deref(), Some("en_US"));
        assert!(!sim.calls().contains("respring"));
    }

    #[tokio::test]
    async fn a_simulator_change_the_grant_did_not_record_is_recorded_before_it_is_made() {
        let udid = "FAKESIM-cfg-record";
        let sim = crate::simulator::tests::fake(udid);
        english(&sim);
        let store = Arc::new(SettingsStore::in_memory());
        let (config, mut command) = simulator_config(udid, Arc::default(), store.clone());
        command.params = json!({"locale": "de-DE", "appearance": "dark"})
            .as_object()
            .unwrap()
            .clone();
        let result = config
            .run(&command, Some(Platform::Ios), &|| false, &|| None)
            .await;
        assert_eq!(result.status, xenon_proto::CommandStatus::Ok, "{result:?}");
        assert_eq!(sim.get("AppleLocale").as_deref(), Some("de_DE\n"));
        assert_eq!(sim.get("appearance").as_deref(), Some("dark\n"));
        let record = store.get(udid).unwrap();
        let before = [
            (crate::simulator::APPEARANCE_SETTING, Some("light")),
            (crate::simulator::LANGUAGES_SETTING, Some("en")),
            (crate::simulator::REGION_SETTING, Some("en_US")),
        ];
        for (name, value) in before {
            assert_eq!(record[name].as_deref(), value, "{name}");
        }
        assert!(!record.contains_key(crate::simulator::RESPRING_PENDING));
        // A second change keeps the first value as the one to put back.
        command.params = json!({"locale": "fr-FR"}).as_object().unwrap().clone();
        let result = config
            .run(&command, Some(Platform::Ios), &|| false, &|| None)
            .await;
        assert_eq!(result.status, xenon_proto::CommandStatus::Ok, "{result:?}");
        assert_eq!(
            store.get(udid).unwrap()[crate::simulator::LANGUAGES_SETTING].as_deref(),
            Some("en")
        );
    }

    #[tokio::test]
    async fn a_simulator_locale_that_could_not_be_put_back_is_refused() {
        let udid = "FAKESIM-cfg-unreadable";
        let sim = crate::simulator::tests::fake(udid);
        english(&sim);
        sim.set("AppleLanguages", "garbage");
        let store = Arc::new(SettingsStore::in_memory());
        let (config, command) = simulator_config(udid, Arc::default(), store.clone());
        let result = config
            .run(&command, Some(Platform::Ios), &|| false, &|| None)
            .await;
        assert_eq!(result.error.unwrap().code, "configure_failed");
        assert_eq!(sim.get("AppleLocale").as_deref(), Some("en_US"));
        // With a value recorded at the grant, the same change goes ahead.
        store.update(udid, |r| {
            crate::simulator::insert_locale(r, crate::simulator::SimLocale::default())
        });
        let result = config
            .run(&command, Some(Platform::Ios), &|| false, &|| None)
            .await;
        assert_eq!(result.status, xenon_proto::CommandStatus::Ok, "{result:?}");
        assert_eq!(sim.get("AppleLocale").as_deref(), Some("de_DE\n"));
    }

    /// A PIN is recorded before it is set, one lock at a time; a lock the Node did not set is
    /// never replaced or removed, and no answer quotes the PIN (docs/adr/0055).
    #[cfg(unix)]
    #[tokio::test]
    async fn sets_and_removes_only_its_own_screen_lock_and_never_quotes_the_pin() {
        let dir = tempfile::tempdir().unwrap();
        let device = fake::FakeAndroid::new(dir.path());
        let locks = Arc::new(ScreenLocks::in_memory());
        let config = android_config(&device.adb, granted()).with_screen_locks(locks.clone());
        let run = |params: Value| {
            let config = &config;
            async move {
                config
                    .run(
                        &configure(params, 7),
                        Some(Platform::Android),
                        &|| false,
                        &|| None,
                    )
                    .await
            }
        };
        let quoted = |r: &CommandResult| format!("{r:?}").contains("8642");

        let bad = run(json!({"screen_lock": {"pin": "86x42"}})).await;
        assert_eq!(bad.error.as_ref().unwrap().code, "invalid_params");
        assert!(!format!("{bad:?}").contains("86x42"));

        let set = run(json!({"screen_lock": {"pin": "8642"}})).await;
        assert_eq!(set.status, xenon_proto::CommandStatus::Ok, "{set:?}");
        assert_eq!(device.get("pin").as_deref(), Some("8642"));
        assert_eq!(locks.get("SER"), Pin::parse("8642"));
        assert!(!quoted(&set));

        let again = run(json!({"screen_lock": {"pin": "8642"}})).await;
        assert_eq!(again.error.as_ref().unwrap().code, "device_busy");
        assert!(!quoted(&again));

        // A set the device refused leaves the record; a retry once it takes PINs again works.
        let removed = run(json!({"screen_lock": null})).await;
        assert_eq!(
            removed.status,
            xenon_proto::CommandStatus::Ok,
            "{removed:?}"
        );
        std::fs::write(device.store.join("refuse_pin"), "").unwrap();
        let refused = run(json!({"screen_lock": {"pin": "8642"}})).await;
        assert_eq!(refused.error.as_ref().unwrap().code, "configure_failed");
        assert!(!quoted(&refused));
        assert!(locks.get("SER").is_some());
        std::fs::remove_file(device.store.join("refuse_pin")).unwrap();
        let retried = run(json!({"screen_lock": {"pin": "8642"}})).await;
        assert_eq!(
            retried.status,
            xenon_proto::CommandStatus::Ok,
            "{retried:?}"
        );

        let removed = run(json!({"screen_lock": null})).await;
        assert_eq!(
            removed.status,
            xenon_proto::CommandStatus::Ok,
            "{removed:?}"
        );
        assert_eq!(device.get("pin"), None);
        assert_eq!(locks.get("SER"), None);

        // Someone else's lock: neither replaced nor removed, and nothing recorded.
        device.set("pin", "1357");
        let over = run(json!({"screen_lock": {"pin": "8642"}})).await;
        assert_eq!(over.error.as_ref().unwrap().code, "device_busy");
        let off = run(json!({"screen_lock": null})).await;
        assert_eq!(off.error.as_ref().unwrap().code, "device_busy");
        assert_eq!(device.get("pin").as_deref(), Some("1357"));
        assert_eq!(locks.get("SER"), None);

        // iOS has no such setting.
        let ios = config
            .run(
                &configure(json!({"screen_lock": {"pin": "8642"}}), 7),
                Some(Platform::Ios),
                &|| false,
                &|| None,
            )
            .await;
        assert_eq!(ios.error.unwrap().code, "unsupported");
    }
}
