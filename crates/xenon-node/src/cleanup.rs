//! Device cleanup after a lease (docs/adr/0013): remove the apps a session installed, clear app
//! data, go back to the home screen and drop port forwards, so the next session finds the device
//! as the farm left it.
//!
//! The "baseline" is the set of third-party apps on a device when this Node first granted it,
//! refreshed after every successful cleanup and kept beside the Node state, so a restart does not
//! forget it. Apps outside the baseline were installed during a session.
//!
//! On Android, a few settings sessions commonly change (animation scales, rotation, screen
//! timeout, keyboards, ...) are read at each grant and put back at cleanup (CFG-020), also kept
//! beside the Node state until that cleanup.

use crate::ios::InputRunner;
use anyhow::{Context, Result};
use chrono::{DateTime, Utc};
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::process::Command as Process;
use tokio::time::timeout;
use tracing::{info, warn};
use xenon_proto::{Command, CommandResult, Platform};

/// One adb or libimobiledevice call.
const STEP_TIMEOUT: Duration = Duration::from_secs(30);
/// Uninstalling a large app takes a while, on iOS especially.
const UNINSTALL_TIMEOUT: Duration = Duration::from_secs(60);
/// Recording a baseline at a grant is best effort; it never holds anything up for long.
const BASELINE_TIMEOUT: Duration = Duration::from_secs(10);
/// Answer before the Hub gives up on the command, so it gets a definite `cleanup_timeout`.
const DEADLINE_MARGIN: Duration = Duration::from_secs(3);

/// Xenon's and Appium's own helpers: never removed or cleared.
const BUILTIN_KEEP_PREFIXES: &[&str] = &["dev.xenon.", "io.appium.", "com.facebook.WebDriverAgent"];

/// The forward a live scrcpy viewer stream uses; viewing needs no lease, so cleanup leaves it.
const SCRCPY_FORWARD: &str = "localabstract:scrcpy";

/// Is this package or bundle id one cleanup must leave alone?
pub fn is_kept(id: &str, extra: &[String]) -> bool {
    BUILTIN_KEEP_PREFIXES.iter().any(|p| id.starts_with(p))
        || id.ends_with(".xctrunner")
        || extra.iter().any(|k| match k.strip_suffix('*') {
            Some(prefix) => id.starts_with(prefix),
            None => k == id,
        })
}

/// `pm list packages` output: one `package:<name>` per line.
pub fn parse_pm_packages(output: &str) -> BTreeSet<String> {
    output
        .lines()
        .filter_map(|l| l.trim().strip_prefix("package:"))
        .map(|p| p.trim().to_string())
        .filter(|p| !p.is_empty())
        .collect()
}

/// `adb forward --list` output (`<serial> <local> <remote>` per line): the forwards of one device.
pub fn parse_forwards(output: &str, serial: &str) -> Vec<(String, String)> {
    output
        .lines()
        .filter_map(|line| {
            let mut parts = line.split_whitespace();
            let (s, local, remote) = (parts.next()?, parts.next()?, parts.next()?);
            (s == serial).then(|| (local.to_string(), remote.to_string()))
        })
        .collect()
}

/// `ideviceinstaller list` output. Newer versions print CSV (`id, "version", "name"`) under a
/// `CFBundleIdentifier, …` header; older ones `id - name version`.
pub fn parse_ios_apps(output: &str) -> BTreeSet<String> {
    output
        .lines()
        .map(str::trim)
        .filter(|l| {
            !l.is_empty() && !l.starts_with("CFBundleIdentifier") && !l.starts_with("Total")
        })
        .filter_map(|l| {
            let id = l.split([',', ' ']).next()?.trim();
            let looks_like_id = id.contains('.')
                && id
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'));
            looks_like_id.then(|| id.to_string())
        })
        .collect()
}

/// Android settings put back at cleanup to what they were at the grant (CFG-020): ones a test or
/// a person at the dashboard changes, and that `settings put` applies at once. Not covered: the
/// locale, Wi-Fi and airplane mode (not applied by writing the setting), dark mode, accounts.
pub const ANDROID_SETTINGS: &[(&str, &str)] = &[
    ("global", "animator_duration_scale"),
    ("global", "transition_animation_scale"),
    ("global", "window_animation_scale"),
    ("global", "stay_on_while_plugged_in"),
    ("global", "always_finish_activities"),
    ("system", "screen_off_timeout"),
    ("system", "accelerometer_rotation"),
    ("system", "user_rotation"),
    ("system", "font_scale"),
    ("system", "show_touches"),
    ("system", "pointer_location"),
    // Appium switches the keyboard to its own and back only when its session ends cleanly.
    ("secure", "default_input_method"),
    ("secure", "enabled_input_methods"),
];

/// Settings by `namespace/key`; `None` for one that is not set.
pub type Settings = BTreeMap<String, Option<String>>;

/// One device-shell script that prints every setting in `ANDROID_SETTINGS` as `@@ns/key=value`.
pub fn settings_read_script() -> String {
    ANDROID_SETTINGS
        .iter()
        .map(|(ns, key)| format!("echo \"@@{ns}/{key}=$(settings get {ns} {key})\""))
        .collect::<Vec<_>>()
        .join("; ")
}

/// The output of `settings_read_script`; `null` is how `settings get` says "not set".
pub fn parse_settings(output: &str) -> Settings {
    output
        .lines()
        .filter_map(|l| l.trim_end_matches('\r').strip_prefix("@@"))
        .filter_map(|l| l.split_once('='))
        .map(|(name, value)| {
            let value = (value != "null").then(|| value.to_string());
            (name.to_string(), value)
        })
        .collect()
}

/// Quoted for the device's shell, which `adb shell` hands the script to.
fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

/// The script that puts back every setting of `wanted` that differs in `now`; empty if none do.
pub fn settings_restore_script(wanted: &Settings, now: &Settings) -> (String, Vec<String>) {
    let mut commands = Vec::new();
    let mut changed = Vec::new();
    for (name, value) in wanted {
        if now.get(name) == Some(value) {
            continue;
        }
        let Some((ns, key)) = name.split_once('/') else {
            continue;
        };
        commands.push(match value {
            Some(v) => format!("settings put {ns} {key} {}", shell_quote(v)),
            None => format!("settings delete {ns} {key}"),
        });
        changed.push(name.clone());
    }
    (commands.join("; "), changed)
}

/// What to do to a device's apps.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Plan {
    /// Installed during a session: removed with their data.
    pub uninstall: Vec<String>,
    /// Part of the baseline: kept, data wiped (Android only; iOS cannot).
    pub clear: Vec<String>,
}

pub fn plan(
    platform: Platform,
    baseline: Option<&BTreeSet<String>>,
    installed: &BTreeSet<String>,
    keep: &[String],
) -> Plan {
    let candidates = installed.iter().filter(|id| !is_kept(id, keep));
    // Without a baseline nothing is known to be new, so nothing is uninstalled.
    let (uninstall, rest): (Vec<String>, Vec<String>) = candidates
        .cloned()
        .partition(|id| baseline.is_some_and(|b| !b.contains(id)));
    Plan {
        uninstall,
        clear: if platform == Platform::Android {
            rest
        } else {
            Vec::new()
        },
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Step {
    pub step: &'static str,
    /// "done" or "skipped".
    pub status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

fn done(step: &'static str, detail: Option<String>) -> Step {
    Step {
        step,
        status: "done",
        detail,
    }
}

fn skipped(step: &'static str, detail: impl Into<String>) -> Step {
    Step {
        step,
        status: "skipped",
        detail: Some(detail.into()),
    }
}

#[derive(Debug)]
struct Failure {
    code: &'static str,
    message: String,
}

fn failed(message: impl Into<String>) -> Failure {
    Failure {
        code: "cleanup_failed",
        message: message.into(),
    }
}

#[derive(Debug, Default)]
struct Report {
    steps: Vec<Step>,
    uninstalled: Vec<String>,
    cleared: Vec<String>,
}

/// Run a tool; stdout and stderr together, since adb reports some failures on stdout.
async fn tool(program: &str, args: &[&str], limit: Duration) -> Result<String, Failure> {
    let output = timeout(
        limit,
        Process::new(program)
            .args(args)
            .stdin(Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(|_| failed(format!("{program} {} timed out", args.join(" "))))?
    .map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => Failure {
            code: "cleanup_tool_missing",
            message: format!("{program} is not installed"),
        },
        _ => failed(format!("running {program}: {e}")),
    })?;
    let mut text = String::from_utf8_lossy(&output.stdout).into_owned();
    text.push_str(&String::from_utf8_lossy(&output.stderr));
    if output.status.success() {
        Ok(text)
    } else {
        Err(failed(format!(
            "{program} {} failed: {}",
            args.join(" "),
            text.trim()
        )))
    }
}

pub struct Cleaner {
    adb: String,
    ideviceinstaller: String,
    keep: Vec<String>,
    path: PathBuf,
    baselines: Mutex<BTreeMap<String, BTreeSet<String>>>,
    baseline_timeout: Duration,
    /// Android settings at each device's current grant, until its cleanup puts them back.
    settings_path: PathBuf,
    settings: Mutex<BTreeMap<String, Settings>>,
}

impl Cleaner {
    /// Baselines are read from `path` if it exists.
    pub fn new(adb: String, ideviceinstaller: String, keep: Vec<String>, path: PathBuf) -> Self {
        fn read<T: serde::de::DeserializeOwned + Default>(path: &Path) -> T {
            std::fs::read_to_string(path)
                .ok()
                .and_then(|text| serde_json::from_str(&text).ok())
                .unwrap_or_default()
        }
        let settings_path = path.with_extension("settings.json");
        Cleaner {
            adb,
            ideviceinstaller,
            keep,
            baselines: Mutex::new(read(&path)),
            path,
            baseline_timeout: BASELINE_TIMEOUT,
            settings: Mutex::new(read(&settings_path)),
            settings_path,
        }
    }

    /// Where the baselines of a Node with this state file are kept.
    pub fn baseline_path(state_path: &Path) -> PathBuf {
        state_path.with_extension("cleanup.json")
    }

    fn save(&self) -> Result<()> {
        let text = serde_json::to_vec_pretty(&*self.baselines.lock().unwrap())?;
        if let Some(dir) = self.path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let tmp = self.path.with_extension("json.tmp");
        std::fs::write(&tmp, text)?;
        std::fs::rename(&tmp, &self.path)
            .with_context(|| format!("writing {}", self.path.display()))
    }

    fn save_settings(&self) {
        let write = || -> Result<()> {
            let text = serde_json::to_vec_pretty(&*self.settings.lock().unwrap())?;
            let tmp = self.settings_path.with_extension("json.tmp");
            std::fs::write(&tmp, text)?;
            std::fs::rename(&tmp, &self.settings_path)
                .with_context(|| format!("writing {}", self.settings_path.display()))
        };
        if let Err(e) = write() {
            warn!(error = %e, "could not persist the settings to restore");
        }
    }

    async fn read_settings(&self, udid: &str) -> Result<Settings, Failure> {
        let script = settings_read_script();
        let out = tool(&self.adb, &["-s", udid, "shell", &script], STEP_TIMEOUT).await?;
        let settings = parse_settings(&out);
        if settings.len() != ANDROID_SETTINGS.len() {
            return Err(failed(format!(
                "read {} of {} settings",
                settings.len(),
                ANDROID_SETTINGS.len()
            )));
        }
        Ok(settings)
    }

    /// Called on a grant: the Android settings now are what this lease's cleanup puts back.
    pub async fn remember_settings(&self, platform: Option<Platform>, udid: &str) {
        if platform != Some(Platform::Android) {
            return;
        }
        let read = timeout(self.baseline_timeout, self.read_settings(udid))
            .await
            .unwrap_or_else(|_| Err(failed("reading settings timed out")));
        let mut all = self.settings.lock().unwrap();
        match read {
            Ok(settings) => {
                all.insert(udid.to_string(), settings);
            }
            Err(e) => {
                // Never restore an older lease's values over this one's.
                all.remove(udid);
                warn!(
                    device = udid,
                    error = e.message,
                    "could not read the settings to restore"
                );
            }
        }
        drop(all);
        self.save_settings();
    }

    /// Put back the settings recorded at the grant; the step says which ones changed.
    async fn restore_settings(&self, udid: &str) -> Result<Step, Failure> {
        let Some(wanted) = self.settings.lock().unwrap().get(udid).cloned() else {
            return Ok(skipped(
                "restore_settings",
                "no settings were recorded at the grant",
            ));
        };
        let now = self.read_settings(udid).await?;
        let (script, changed) = settings_restore_script(&wanted, &now);
        if !changed.is_empty() {
            tool(&self.adb, &["-s", udid, "shell", &script], STEP_TIMEOUT).await?;
            let after = self.read_settings(udid).await?;
            let (_, left) = settings_restore_script(&wanted, &after);
            if !left.is_empty() {
                return Err(failed(format!(
                    "settings not restored: {}",
                    left.join(", ")
                )));
            }
        }
        self.settings.lock().unwrap().remove(udid);
        self.save_settings();
        Ok(done(
            "restore_settings",
            Some(if changed.is_empty() {
                "none changed".into()
            } else {
                format!("restored {}", changed.join(", "))
            }),
        ))
    }

    fn set_baseline(&self, udid: &str, apps: BTreeSet<String>) {
        self.baselines
            .lock()
            .unwrap()
            .insert(udid.to_string(), apps);
        if let Err(e) = self.save() {
            warn!(error = %e, "could not persist the cleanup baseline");
        }
    }

    /// Called on a grant: the apps present now are the device's baseline, unless one is known.
    pub async fn remember_baseline(&self, platform: Option<Platform>, udid: &str) {
        if self.baselines.lock().unwrap().contains_key(udid) {
            return;
        }
        let Some(platform) = platform else { return };
        let listed = timeout(self.baseline_timeout, self.installed(platform, udid))
            .await
            .unwrap_or_else(|_| Err(failed("listing apps timed out")));
        match listed {
            Ok(apps) => {
                info!(
                    device = udid,
                    apps = apps.len(),
                    "cleanup baseline recorded"
                );
                self.set_baseline(udid, apps);
            }
            Err(e) => warn!(
                device = udid,
                error = e.message,
                "could not record the cleanup baseline"
            ),
        }
    }

    async fn installed(&self, platform: Platform, udid: &str) -> Result<BTreeSet<String>, Failure> {
        match platform {
            Platform::Android => {
                let out = tool(
                    &self.adb,
                    &["-s", udid, "shell", "pm", "list", "packages", "-3"],
                    STEP_TIMEOUT,
                )
                .await?;
                Ok(parse_pm_packages(&out))
            }
            Platform::Ios => {
                let out = match tool(
                    &self.ideviceinstaller,
                    &["-u", udid, "list", "--user"],
                    STEP_TIMEOUT,
                )
                .await
                {
                    Ok(out) => out,
                    // ideviceinstaller before 1.1.2 knows only the flag form.
                    Err(f) if f.code == "cleanup_failed" => {
                        tool(&self.ideviceinstaller, &["-u", udid, "-l"], STEP_TIMEOUT).await?
                    }
                    Err(f) => return Err(f),
                };
                Ok(parse_ios_apps(&out))
            }
        }
    }

    /// Carry out a `device.cleanup` command. `appium_stopped` is how many Appium sessions the
    /// caller stopped for the device; `runner` is its iOS input runner, if a stream runs one.
    pub async fn run(
        &self,
        command: &Command,
        platform: Option<Platform>,
        appium_stopped: usize,
        runner: Option<Arc<InputRunner>>,
    ) -> CommandResult {
        let id = &command.command_id;
        let udid = &command.device_udid;
        let Some(platform) = platform else {
            return CommandResult::error(id, "device_unreachable", "the device is not attached");
        };
        let budget = DateTime::parse_from_rfc3339(&command.deadline)
            .ok()
            .and_then(|d| (d.with_timezone(&Utc) - Utc::now()).to_std().ok())
            .map(|left| {
                left.saturating_sub(DEADLINE_MARGIN)
                    .max(Duration::from_secs(1))
            })
            .unwrap_or(STEP_TIMEOUT);
        let outcome = timeout(budget, self.clean(platform, udid, appium_stopped, runner)).await;
        match outcome {
            Ok(Ok(report)) => {
                info!(
                    device = udid,
                    uninstalled = report.uninstalled.len(),
                    cleared = report.cleared.len(),
                    "device cleaned"
                );
                CommandResult::ok(
                    id,
                    object(json!({
                        "steps": report.steps,
                        "uninstalled": report.uninstalled,
                        "cleared": report.cleared,
                    })),
                )
            }
            Ok(Err(failure)) => {
                warn!(
                    device = udid,
                    code = failure.code,
                    error = failure.message,
                    "cleanup failed"
                );
                CommandResult::error(id, failure.code, failure.message)
            }
            Err(_) => {
                warn!(device = udid, "cleanup did not finish before its deadline");
                CommandResult::error(
                    id,
                    "cleanup_timeout",
                    format!("cleanup did not finish within {} s", budget.as_secs()),
                )
            }
        }
    }

    async fn clean(
        &self,
        platform: Platform,
        udid: &str,
        appium_stopped: usize,
        runner: Option<Arc<InputRunner>>,
    ) -> Result<Report, Failure> {
        let mut report = Report::default();
        report.steps.push(done(
            "stop_automation",
            Some(format!("{appium_stopped} Appium session(s) stopped")),
        ));
        if platform == Platform::Android {
            let state = tool(&self.adb, &["-s", udid, "get-state"], STEP_TIMEOUT)
                .await
                .map_err(|f| Failure {
                    code: "device_unreachable",
                    message: f.message,
                })?;
            if state.trim() != "device" {
                return Err(Failure {
                    code: "device_unreachable",
                    message: format!("adb reports the device as {}", state.trim()),
                });
            }
        }

        let installed = self.installed(platform, udid).await?;
        let baseline = self.baselines.lock().unwrap().get(udid).cloned();
        let plan = plan(platform, baseline.as_ref(), &installed, &self.keep);

        // Remove what the session installed.
        for app in &plan.uninstall {
            match platform {
                Platform::Android => {
                    let out = tool(
                        &self.adb,
                        &["-s", udid, "uninstall", app],
                        UNINSTALL_TIMEOUT,
                    )
                    .await?;
                    if !out.contains("Success") {
                        return Err(failed(format!("uninstall {app}: {}", out.trim())));
                    }
                }
                Platform::Ios => {
                    let args = ["-u", udid, "uninstall", app];
                    if let Err(f) = tool(&self.ideviceinstaller, &args, UNINSTALL_TIMEOUT).await {
                        if f.code != "cleanup_failed" {
                            return Err(f);
                        }
                        tool(
                            &self.ideviceinstaller,
                            &["-u", udid, "-U", app],
                            UNINSTALL_TIMEOUT,
                        )
                        .await?;
                    }
                }
            }
            report.uninstalled.push(app.clone());
        }
        report.steps.push(match &baseline {
            Some(_) => done(
                "uninstall",
                Some(format!("{} app(s)", plan.uninstall.len())),
            ),
            None => skipped("uninstall", "no baseline known for this device yet"),
        });

        // Wipe the data of the apps that stay.
        match platform {
            Platform::Android => {
                for app in &plan.clear {
                    let out = tool(
                        &self.adb,
                        &["-s", udid, "shell", "pm", "clear", app],
                        STEP_TIMEOUT,
                    )
                    .await?;
                    if !out.contains("Success") {
                        return Err(failed(format!("pm clear {app}: {}", out.trim())));
                    }
                    report.cleared.push(app.clone());
                }
                report.steps.push(done(
                    "clear_app_data",
                    Some(format!("{} app(s)", plan.clear.len())),
                ));
            }
            Platform::Ios => report.steps.push(skipped(
                "clear_app_data",
                "iOS cannot clear an app's data without reinstalling it",
            )),
        }

        // Settings the session changed.
        report.steps.push(match platform {
            Platform::Android => self.restore_settings(udid).await?,
            Platform::Ios => skipped(
                "restore_settings",
                "iOS settings cannot be read or changed from the Mac",
            ),
        });

        // Back to the home screen.
        match platform {
            Platform::Android => {
                tool(
                    &self.adb,
                    &["-s", udid, "shell", "input", "keyevent", "KEYCODE_HOME"],
                    STEP_TIMEOUT,
                )
                .await?;
                report.steps.push(done("home", None));
            }
            Platform::Ios => report.steps.push(match runner {
                Some(runner) => match runner.home().await {
                    Ok(()) => done("home", None),
                    Err(e) => skipped("home", format!("input runner: {e:#}")),
                },
                None => skipped("home", "no input runner is running for this device"),
            }),
        }

        // Port forwards. Appium's are gone with Appium; on Android also drop any other forward to
        // the device except a live viewer stream's, and every reverse forward.
        match platform {
            Platform::Android => {
                let list = tool(&self.adb, &["forward", "--list"], STEP_TIMEOUT).await?;
                let mut removed = 0;
                for (local, remote) in parse_forwards(&list, udid) {
                    if remote.starts_with(SCRCPY_FORWARD) {
                        continue;
                    }
                    tool(
                        &self.adb,
                        &["-s", udid, "forward", "--remove", &local],
                        STEP_TIMEOUT,
                    )
                    .await?;
                    removed += 1;
                }
                let reverse = tool(
                    &self.adb,
                    &["-s", udid, "reverse", "--remove-all"],
                    STEP_TIMEOUT,
                )
                .await
                .err()
                .map(|f| format!("; reverse not removed: {}", f.message))
                .unwrap_or_default();
                report.steps.push(done(
                    "forwards",
                    Some(format!("{removed} forward(s) removed{reverse}")),
                ));
            }
            Platform::Ios => report.steps.push(done(
                "forwards",
                Some("the Node keeps no forwards for iOS outside Appium and live streams".into()),
            )),
        }

        // Verify: whatever should be gone must be.
        let after = self.installed(platform, udid).await?;
        let left: Vec<&String> = plan
            .uninstall
            .iter()
            .filter(|a| after.contains(*a))
            .collect();
        if !left.is_empty() {
            return Err(failed(format!(
                "still installed after cleanup: {}",
                left.iter()
                    .map(|s| s.as_str())
                    .collect::<Vec<_>>()
                    .join(", ")
            )));
        }
        report.steps.push(done("verify", None));
        // What is on the device now is what the next session's cleanup compares against.
        self.set_baseline(udid, after);
        Ok(report)
    }
}

fn object(value: Value) -> Map<String, Value> {
    match value {
        Value::Object(map) => map,
        _ => Map::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn set(items: &[&str]) -> BTreeSet<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn keeps_xenon_and_appium_helpers_and_configured_ids() {
        let extra = vec!["com.corp.vpn".to_string(), "com.corp.mdm.*".to_string()];
        for id in [
            "dev.xenon.InputAgent",
            "io.appium.uiautomator2.server",
            "com.facebook.WebDriverAgentRunner.xctrunner",
            "dev.example.Runner.xctrunner",
            "com.corp.vpn",
            "com.corp.mdm.agent",
        ] {
            assert!(is_kept(id, &extra), "{id}");
        }
        assert!(!is_kept("com.corp.vpnclient", &extra));
        assert!(!is_kept("com.example.shop", &extra));
    }

    #[test]
    fn parses_tool_output() {
        assert_eq!(
            parse_pm_packages("package:com.a\npackage:com.b\n\nnoise\n"),
            set(&["com.a", "com.b"])
        );
        let forwards =
            "SER tcp:5000 tcp:8200\nSER tcp:5001 localabstract:scrcpy_1a\nOTHER tcp:6000 tcp:1\n";
        assert_eq!(
            parse_forwards(forwards, "SER"),
            vec![
                ("tcp:5000".to_string(), "tcp:8200".to_string()),
                (
                    "tcp:5001".to_string(),
                    "localabstract:scrcpy_1a".to_string()
                ),
            ]
        );
        let csv = "CFBundleIdentifier, CFBundleShortVersionString, CFBundleDisplayName\n\
                   com.example.shop, \"1.2\", \"Shop\"\ndev.xenon.InputAgent.xctrunner, \"1\", \"Runner\"\n";
        assert_eq!(
            parse_ios_apps(csv),
            set(&["com.example.shop", "dev.xenon.InputAgent.xctrunner"])
        );
        let legacy = "Total: 2 apps\ncom.example.shop - Shop 1.2\ncom.example.notes - Notes 3\n";
        assert_eq!(
            parse_ios_apps(legacy),
            set(&["com.example.notes", "com.example.shop"])
        );
    }

    #[test]
    fn uninstalls_what_is_new_and_clears_the_rest() {
        let baseline = set(&["com.example.notes", "dev.xenon.agent"]);
        let installed = set(&["com.example.notes", "com.example.shop", "dev.xenon.agent"]);
        assert_eq!(
            plan(Platform::Android, Some(&baseline), &installed, &[]),
            Plan {
                uninstall: vec!["com.example.shop".into()],
                clear: vec!["com.example.notes".into()],
            }
        );
        assert_eq!(
            plan(Platform::Ios, Some(&baseline), &installed, &[]),
            Plan {
                uninstall: vec!["com.example.shop".into()],
                clear: vec![],
            }
        );
        // No baseline: nothing is known to be new; Android still wipes the data.
        assert_eq!(
            plan(Platform::Android, None, &installed, &[]),
            Plan {
                uninstall: vec![],
                clear: vec!["com.example.notes".into(), "com.example.shop".into()],
            }
        );
    }

    /// A fake adb that answers like a device on which the session installed com.example.shop.
    #[cfg(unix)]
    fn fake_adb(dir: &Path) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let log = dir.join("calls.log");
        let gone = dir.join("uninstalled");
        let script = format!(
            r#"#!/bin/sh
echo "$@" >> "{log}"
case "$*" in
  *get-state*) echo device ;;
  *"pm list packages -3"*)
    if [ -f "{gone}" ]; then printf 'package:com.example.notes\npackage:dev.xenon.agent\n'
    else printf 'package:com.example.notes\npackage:com.example.shop\npackage:dev.xenon.agent\n'; fi ;;
  *"uninstall com.example.shop"*) touch "{gone}"; echo Success ;;
  *"pm clear"*) echo Success ;;
  *"forward --list"*) printf 'SER tcp:5000 tcp:8200\nSER tcp:5001 localabstract:scrcpy_1\nOTHER tcp:6000 tcp:1\n' ;;
esac
"#,
            log = log.display(),
            gone = gone.display()
        );
        let path = dir.join("adb");
        std::fs::write(&path, script).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    #[test]
    fn reads_settings_and_restores_only_what_changed() {
        let out = "@@global/animator_duration_scale=1.0\r\n@@secure/default_input_method=io.appium.settings/.UnicodeIME\nnoise\n@@system/show_touches=null\n";
        let now = parse_settings(out);
        assert_eq!(now.len(), 3);
        assert_eq!(now["system/show_touches"], None);
        let mut wanted = now.clone();
        wanted.insert(
            "secure/default_input_method".into(),
            Some("com.samsung.android.honeyboard/.service.HoneyBoardService".into()),
        );
        wanted.insert("system/show_touches".into(), Some("0".into()));
        wanted.insert("global/animator_duration_scale".into(), None);
        let (script, changed) = settings_restore_script(&wanted, &now);
        assert_eq!(
            changed,
            [
                "global/animator_duration_scale",
                "secure/default_input_method",
                "system/show_touches"
            ]
        );
        assert_eq!(
            script,
            "settings delete global animator_duration_scale; \
             settings put secure default_input_method 'com.samsung.android.honeyboard/.service.HoneyBoardService'; \
             settings put system show_touches '0'"
        );
        assert_eq!(settings_restore_script(&now, &now), (String::new(), vec![]));
        assert_eq!(shell_quote("a'b;c"), r"'a'\''b;c'");
    }

    /// A fake adb whose `shell` runs the script with a `settings` command backed by files in `dir`,
    /// so the real scripts and their quoting are exercised.
    #[cfg(unix)]
    fn fake_settings_adb(dir: &Path) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let store = dir.join("settings");
        std::fs::create_dir_all(&store).unwrap();
        let script = format!(
            r#"#!/bin/sh
case "$3" in
  shell) ;;
  *) case "$*" in *get-state*) echo device ;; esac; exit 0 ;;
esac
settings() {{
  f="{store}/$2.$3"
  case "$1" in
    get) if [ -f "$f" ]; then cat "$f"; else echo null; fi ;;
    put) printf '%s' "$4" > "$f" ;;
    delete) rm -f "$f" ;;
  esac
}}
shift 3
eval "$*"
"#,
            store = store.display()
        );
        let path = dir.join("adb");
        std::fs::write(&path, script).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn puts_back_the_settings_a_session_changed() {
        let dir = tempfile::tempdir().unwrap();
        let adb = fake_settings_adb(dir.path());
        let store = dir.path().join("settings");
        let set = |name: &str, value: &str| std::fs::write(store.join(name), value).unwrap();
        let get = |name: &str| std::fs::read_to_string(store.join(name)).ok();
        for (ns, key) in ANDROID_SETTINGS {
            set(&format!("{ns}.{key}"), "1");
        }
        set(
            "secure.enabled_input_methods",
            "com.a/.Ime;65537:com.b/.Voice:io.appium.settings/.AppiumIME",
        );
        std::fs::remove_file(store.join("system.pointer_location")).unwrap();
        let path = dir.path().join("node.cleanup.json");
        let cleaner = Cleaner::new(
            adb.display().to_string(),
            "x".into(),
            Vec::new(),
            path.clone(),
        );
        cleaner
            .remember_settings(Some(Platform::Android), "SER")
            .await;

        // The session changes some, adds one and removes one.
        set("global.animator_duration_scale", "0");
        set(
            "secure.default_input_method",
            "io.appium.settings/.UnicodeIME",
        );
        set(
            "secure.enabled_input_methods",
            "io.appium.settings/.UnicodeIME",
        );
        set("system.pointer_location", "1");
        std::fs::remove_file(store.join("system.font_scale")).unwrap();

        // A Node restarted mid-lease still knows what to put back.
        let restarted = Cleaner::new(adb.display().to_string(), "x".into(), Vec::new(), path);
        let step = restarted.restore_settings("SER").await.unwrap();
        assert_eq!(step.status, "done");
        assert_eq!(get("global.animator_duration_scale").as_deref(), Some("1"));
        assert_eq!(get("secure.default_input_method").as_deref(), Some("1"));
        assert_eq!(
            get("secure.enabled_input_methods").as_deref(),
            Some("com.a/.Ime;65537:com.b/.Voice:io.appium.settings/.AppiumIME")
        );
        assert_eq!(get("system.pointer_location"), None);
        assert_eq!(get("system.font_scale").as_deref(), Some("1"));
        assert!(step.detail.unwrap().contains("system/pointer_location"));

        // Done once: the next cleanup has nothing recorded, and says so.
        let again = restarted.restore_settings("SER").await.unwrap();
        assert_eq!(again.status, "skipped");
    }

    fn command() -> Command {
        Command {
            command_id: "cleanup:1".into(),
            command_type: xenon_proto::CommandType::DeviceCleanup,
            device_udid: "SER".into(),
            fencing_token: "8".into(),
            deadline: "2999-01-01T00:00:00Z".into(),
            params: Map::new(),
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cleans_an_android_device_against_its_baseline() {
        let dir = std::env::temp_dir().join(format!("xenon-cleanup-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let adb = fake_adb(&dir);
        let baselines = dir.join("node.cleanup.json");
        std::fs::write(
            &baselines,
            r#"{"SER":["com.example.notes","dev.xenon.agent"]}"#,
        )
        .unwrap();
        let cleaner = Cleaner::new(
            adb.display().to_string(),
            "ideviceinstaller".into(),
            Vec::new(),
            baselines.clone(),
        );

        let result = cleaner
            .run(&command(), Some(Platform::Android), 1, None)
            .await;
        assert_eq!(result.status, xenon_proto::CommandStatus::Ok, "{result:?}");
        let body = result.result.unwrap();
        assert_eq!(body["uninstalled"], json!(["com.example.shop"]));
        assert_eq!(body["cleared"], json!(["com.example.notes"]));

        let calls = std::fs::read_to_string(dir.join("calls.log")).unwrap();
        assert!(calls.contains("-s SER uninstall com.example.shop"));
        assert!(calls.contains("-s SER shell pm clear com.example.notes"));
        assert!(
            !calls.contains("pm clear dev.xenon.agent"),
            "helpers are kept"
        );
        assert!(calls.contains("-s SER shell input keyevent KEYCODE_HOME"));
        assert!(calls.contains("-s SER forward --remove tcp:5000"));
        assert!(
            !calls.contains("tcp:5001"),
            "a live stream's forward is kept"
        );
        assert!(
            !calls.contains("tcp:6000"),
            "another device's forward is not touched"
        );
        assert!(calls.contains("-s SER reverse --remove-all"));

        // The clean state is the new baseline, and it survives a restart.
        let again = Cleaner::new(adb.display().to_string(), "x".into(), Vec::new(), baselines);
        assert_eq!(
            again.baselines.lock().unwrap().get("SER"),
            Some(&set(&["com.example.notes", "dev.xenon.agent"]))
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_hanging_tool_does_not_hold_up_recording_a_baseline() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("xenon-baseline-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let adb = dir.join("adb");
        std::fs::write(&adb, "#!/bin/sh\nsleep 30\n").unwrap();
        std::fs::set_permissions(&adb, std::fs::Permissions::from_mode(0o755)).unwrap();
        let mut cleaner = Cleaner::new(
            adb.display().to_string(),
            "ideviceinstaller".into(),
            Vec::new(),
            dir.join("node.cleanup.json"),
        );
        cleaner.baseline_timeout = Duration::from_millis(200);
        let started = std::time::Instant::now();
        cleaner
            .remember_baseline(Some(Platform::Android), "SER")
            .await;
        assert!(started.elapsed() < Duration::from_secs(5));
        assert!(cleaner.baselines.lock().unwrap().get("SER").is_none());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn reports_a_missing_tool_distinctly() {
        let cleaner = Cleaner::new(
            "/nonexistent/adb".into(),
            "/nonexistent/ideviceinstaller".into(),
            Vec::new(),
            std::env::temp_dir().join("xenon-cleanup-unused.json"),
        );
        let ios = cleaner.run(&command(), Some(Platform::Ios), 0, None).await;
        assert_eq!(ios.error.unwrap().code, "cleanup_tool_missing");
        let android = cleaner
            .run(&command(), Some(Platform::Android), 0, None)
            .await;
        assert_eq!(android.error.unwrap().code, "device_unreachable");
        let gone = cleaner.run(&command(), None, 0, None).await;
        assert_eq!(gone.error.unwrap().code, "device_unreachable");
    }
}
