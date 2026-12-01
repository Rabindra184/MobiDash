//! `device.network` (docs/adr/0032): a session's network profile on the device.
//!
//! `Offline` turns Wi-Fi and mobile data off with `svc`, on an Android device over USB only (a
//! wireless-adb device would lose the Node's own link). Every other profile turns them back to
//! their state at the grant, which cleanup records (`cleanup::RADIO_WIFI`, `RADIO_DATA`) and puts
//! back at the end of the lease too. Nothing is switched off that was not recorded first.
//!
//! On an emulator, `4G`, `3G` and `Edge` throttle it through its console and `Normal` unthrottles
//! it; its shape before the first change is saved durably and restored at cleanup (`via:
//! console`). On a real phone they shape the session's app through the Android agent's VPN
//! (`vpn_shaping`, ADR-0049; `via: vpn`), or answer `app_traffic: none` with the reason.
//!
//! `airplane` (`xenon:airplaneMode`) switches airplane mode with `cmd connectivity airplane-mode`
//! (Android 11, API 30, and later), over USB only, and only when its state at the grant was
//! recorded (`cleanup::RADIO_AIRPLANE`). Cleanup turns it back before the radios. While it is on,
//! profiles leave Wi-Fi and data alone: `svc wifi enable` would turn Wi-Fi on under it, and the
//! agent's VPN is stopped before it goes on and refused (`airplane_on`) while it is on.

use crate::apps::DeviceLocks;
use crate::cleanup::{Cleaner, RADIO_AIRPLANE, RADIO_DATA, RADIO_WIFI};
use crate::device_config;
use crate::leases::LeaseBook;
use crate::vpn_shaping::{Figures, Outcome, VpnShaper, MAX_LOSS_PPM};
use anyhow::{anyhow, bail, Context, Result};
use futures_util::future::BoxFuture;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio::time::timeout;
use tracing::{info, warn};
use xenon_proto::{Command, CommandResult, Platform};

/// Android over USB: Wi-Fi and data can be turned off without losing the device.
pub const OFFLINE: &str = "network.offline";
/// An Android emulator: its console throttles its traffic.
pub const SHAPING: &str = "network.shaping";
/// Android 11 or later over USB: airplane mode can be switched and read back.
pub const AIRPLANE: &str = "network.airplane";
/// The first API level with `cmd connectivity airplane-mode` (Android 11).
pub const AIRPLANE_MIN_SDK: u32 = 30;

/// Listed in `node.hello` `supported_commands`: `automation.start` takes `network_profile` and
/// applies it before Appium starts (ADR-0049). A Hub sends it only to a Node that lists this.
pub const AT_START: &str = "automation.network_profile";

/// Listed in `node.hello` `supported_commands`: `device.network` takes `loss_ppm` (and
/// `automation.start` `network_loss_ppm`), UDP loss on the agent's VPN, and answers what runs
/// (`loss_ppm`, `loss_not_applied`). A Hub sends loss only to a Node that lists this.
pub const LOSS: &str = "network.loss";
/// How long `automation.stop` waits for the device before it answers (`end_session`).
const END_LOCK_WAIT: Duration = Duration::from_secs(5);
const CONSOLE_TIMEOUT: Duration = Duration::from_secs(5);
const RADIO_SETTLE: Duration = Duration::from_secs(10);
const SHELL_TIMEOUT: Duration = Duration::from_secs(20);
/// The whole of an airplane switch, rollback included, so the Node answers well inside the
/// Hub's 60 s wait for `device.network`.
const AIRPLANE_BUDGET: Duration = Duration::from_secs(40);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Profile {
    Normal,
    G4,
    G3,
    Edge,
    Offline,
}

/// Up and down in kbps, and latency in ms.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Shape {
    pub up_kbps: u64,
    pub down_kbps: u64,
    pub min_ms: u64,
    pub max_ms: u64,
}

impl Profile {
    pub fn parse(name: &str) -> Option<Profile> {
        Some(match name {
            "Normal" => Profile::Normal,
            "4G" => Profile::G4,
            "3G" => Profile::G3,
            "Edge" => Profile::Edge,
            "Offline" => Profile::Offline,
            _ => return None,
        })
    }

    pub fn name(self) -> &'static str {
        match self {
            Profile::Normal => "Normal",
            Profile::G4 => "4G",
            Profile::G3 => "3G",
            Profile::Edge => "Edge",
            Profile::Offline => "Offline",
        }
    }

    /// The plugin's figures for the profiles that throttle.
    pub fn shape(self) -> Option<Shape> {
        let (up, down, ms) = match self {
            Profile::G4 => (7_500, 15_000, 20),
            Profile::G3 => (1_000, 2_000, 100),
            Profile::Edge => (150, 250, 400),
            Profile::Normal | Profile::Offline => return None,
        };
        Some(Shape {
            up_kbps: up,
            down_kbps: down,
            min_ms: ms,
            max_ms: ms,
        })
    }
}

/// `emulator-5554` → the console port 5554.
pub fn emulator_port(udid: &str) -> Option<u16> {
    udid.strip_prefix("emulator-")?.parse().ok()
}

/// A device adb reaches over the network rather than USB: `host:port`, or an mDNS name.
pub fn is_wireless(udid: &str) -> bool {
    udid.contains(':') || udid.contains("._adb-tls-connect.") || udid.contains("._adb._tcp")
}

/// The Android release's major number (`11`, `14`), which is Android 11 exactly when the API
/// level is 30 or more. A preview's letter (`R`) is not a number: no airplane capability.
fn release_major(os_version: &str) -> Option<u32> {
    os_version.split('.').next()?.trim().parse().ok()
}

/// The network capabilities of an Android device, by its serial and release (read at attach).
pub fn capabilities_of(platform: Platform, udid: &str, os_version: &str) -> Vec<&'static str> {
    if platform != Platform::Android || is_wireless(udid) {
        return Vec::new();
    }
    let mut all = vec![OFFLINE];
    // An emulator through its console; a real phone through the agent's VPN (ADR-0049), when
    // it runs Android 10+ and the Node's agent APK carries the shaper for its ABI.
    if emulator_port(udid).is_some() || crate::vpn_shaping::supported(udid) {
        all.push(SHAPING);
    }
    if release_major(os_version).is_some_and(|m| m >= 11) {
        all.push(AIRPLANE);
    }
    all
}

/// `network status` from an emulator console, in kbps and ms.
pub fn parse_status(lines: &[String]) -> Option<Shape> {
    let number = |label: &str| -> Option<u64> {
        let line = lines.iter().find(|l| l.trim_start().starts_with(label))?;
        let value = line.split(':').nth(1)?.split_whitespace().next()?;
        value.parse().ok()
    };
    let down = number("download speed")?;
    let up = number("upload speed")?;
    Some(Shape {
        up_kbps: up / 1000,
        down_kbps: down / 1000,
        min_ms: number("minimum latency")?,
        max_ms: number("maximum latency")?,
    })
}

/// The commands that set a shape on an emulator console.
pub fn shape_commands(shape: Option<Shape>) -> Vec<String> {
    match shape {
        Some(s) => vec![
            format!("network speed {}:{}", s.up_kbps, s.down_kbps),
            format!("network delay {}:{}", s.min_ms, s.max_ms),
        ],
        None => vec!["network speed full".into(), "network delay none".into()],
    }
}

/// An emulator's console: each command's lines, up to its `OK`.
pub trait Console: Send + Sync {
    fn run<'a>(
        &'a self,
        port: u16,
        commands: &'a [String],
    ) -> BoxFuture<'a, Result<Vec<Vec<String>>>>;
}

/// One answer from the console: its lines up to `OK`; `KO` is an error.
async fn console_answer<R: tokio::io::AsyncBufRead + Unpin>(
    lines: &mut tokio::io::Lines<R>,
) -> Result<Vec<String>> {
    let mut out = Vec::new();
    while let Some(line) = lines.next_line().await? {
        let line = line.trim_end().to_string();
        if line == "OK" {
            return Ok(out);
        }
        if let Some(why) = line.strip_prefix("KO") {
            bail!(
                "emulator console refused: {}",
                why.trim_start_matches(':').trim()
            );
        }
        out.push(line);
    }
    bail!("emulator console closed")
}

/// The real console on `127.0.0.1:<port>`, authenticated with `~/.emulator_console_auth_token`.
pub struct EmulatorConsole;

impl Console for EmulatorConsole {
    fn run<'a>(
        &'a self,
        port: u16,
        commands: &'a [String],
    ) -> BoxFuture<'a, Result<Vec<Vec<String>>>> {
        Box::pin(async move {
            timeout(CONSOLE_TIMEOUT, async {
                let stream = TcpStream::connect(("127.0.0.1", port))
                    .await
                    .with_context(|| format!("emulator console on port {port}"))?;
                let (read, mut write) = stream.into_split();
                let mut lines = BufReader::new(read).lines();
                console_answer(&mut lines).await?; // the banner
                let token = std::env::var_os("HOME")
                    .map(|h| Path::new(&h).join(".emulator_console_auth_token"))
                    .and_then(|p| std::fs::read_to_string(p).ok())
                    .map(|t| t.trim().to_string())
                    .filter(|t| !t.is_empty());
                if let Some(token) = token {
                    write
                        .write_all(format!("auth {token}\r\n").as_bytes())
                        .await?;
                    console_answer(&mut lines).await?;
                }
                let mut all = Vec::new();
                for command in commands {
                    write.write_all(format!("{command}\r\n").as_bytes()).await?;
                    all.push(console_answer(&mut lines).await?);
                }
                Ok(all)
            })
            .await
            .map_err(|_| anyhow!("emulator console on port {port} timed out"))?
        })
    }
}

/// Runs `device.network` and restores emulator shapes at cleanup.
pub struct NetworkProfiles {
    adb: String,
    book: Arc<Mutex<LeaseBook>>,
    locks: Arc<DeviceLocks>,
    cleaner: Arc<Cleaner>,
    console: Box<dyn Console>,
    /// Each throttled emulator's shape before its first change, until cleanup puts it back.
    path: PathBuf,
    saved: Mutex<BTreeMap<String, Shape>>,
    /// Real phones: the agent's VPN (ADR-0049).
    vpn: VpnShaper,
}

impl NetworkProfiles {
    pub fn new(
        adb: String,
        book: Arc<Mutex<LeaseBook>>,
        locks: Arc<DeviceLocks>,
        cleaner: Arc<Cleaner>,
        state_path: &Path,
    ) -> Self {
        let path = state_path.with_extension("network-shapes.json");
        let saved = std::fs::read_to_string(&path)
            .ok()
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or_default();
        NetworkProfiles {
            vpn: VpnShaper::new(adb.clone(), state_path),
            adb,
            book,
            locks,
            cleaner,
            console: Box::new(EmulatorConsole),
            path,
            saved: Mutex::new(saved),
        }
    }

    pub fn with_console(mut self, console: Box<dyn Console>) -> Self {
        self.console = console;
        self
    }

    pub fn with_vpn(mut self, vpn: VpnShaper) -> Self {
        self.vpn = vpn;
        self
    }

    /// `automation.stop`: the session's VPN goes with it, so a next session under the same lease
    /// (an SDK lease) never inherits the previous app's shaping.
    pub async fn session_ended(&self, udid: &str) {
        crate::vpn_shaping::forget_session(udid);
        let _device = self.locks.lock(udid).await;
        self.stop_vpn(udid).await;
    }

    /// `automation.stop`, before it answers: the session's app is forgotten and the device taken
    /// now, so the next session's start (which shapes before Appium, ADR-0049) waits for this
    /// teardown instead of racing it; the teardown itself runs after the answer. A device held
    /// longer than `END_LOCK_WAIT` (a profile change still running) is torn down as before, once
    /// it is free.
    pub async fn end_session(self: &Arc<Self>, udid: &str) {
        crate::vpn_shaping::forget_session(udid);
        let profiles = self.clone();
        let udid = udid.to_string();
        match timeout(END_LOCK_WAIT, self.locks.lock(&udid)).await {
            Ok(device) => {
                tokio::spawn(async move {
                    let _device = device;
                    profiles.stop_vpn(&udid).await;
                });
            }
            Err(_) => {
                // Not session_ended: forgetting again later could wipe the next session's app,
                // noted by its start meanwhile.
                let locks = self.locks.clone();
                tokio::spawn(async move {
                    let _device = locks.lock(&udid).await;
                    profiles.stop_vpn(&udid).await;
                });
            }
        }
    }

    async fn stop_vpn(&self, udid: &str) {
        if let Err(e) = self.vpn.restore(udid).await {
            warn!(device = udid, error = %e, "the session's shaping VPN did not stop; cleanup tries again");
        }
    }

    /// `automation.start`'s `network_profile` (ADR-0049): applied as `device.network` would be,
    /// under the start's lease token, before Appium starts, so the app's first traffic is
    /// already shaped. Android only; the caller has noted the session's app.
    pub async fn at_start(
        &self,
        command: &Command,
        profile: &str,
        loss_ppm: Option<&Value>,
    ) -> CommandResult {
        let mut params = Map::new();
        params.insert("profile".into(), json!(profile));
        if let Some(loss) = loss_ppm {
            params.insert("loss_ppm".into(), loss.clone());
        }
        let asked = Command {
            params,
            ..command.clone()
        };
        self.run(&asked, Some(Platform::Android)).await
    }

    /// A start that applied its profile and then failed: the profile goes (the VPN stopped,
    /// the radios back to the grant), since no `automation.stop` follows a start that failed
    /// and, under an SDK lease, no cleanup either.
    pub async fn take_back(&self, udid: &str) {
        crate::vpn_shaping::forget_session(udid);
        let _device = self.locks.lock(udid).await;
        if let Err(Refusal { code, message }) = self.apply(udid, Profile::Normal, 0).await {
            warn!(
                device = udid,
                code,
                message,
                "a failed start's network profile was not taken back; cleanup tries again"
            );
        }
    }

    fn save(&self) -> Result<()> {
        let text = serde_json::to_vec_pretty(&*self.saved.lock().unwrap())?;
        let tmp = self.path.with_extension("json.tmp");
        std::fs::write(&tmp, text)?;
        std::fs::rename(&tmp, &self.path)
            .with_context(|| format!("writing {}", self.path.display()))
    }

    async fn shell(&self, udid: &str, script: &str) -> Result<String> {
        timeout(SHELL_TIMEOUT, device_config::shell(&self.adb, udid, script))
            .await
            .map_err(|_| anyhow!("adb shell timed out"))?
    }

    /// Recorded state now (`on`, `off`), by name; a name the device does not say is missing.
    async fn read_state(&self, udid: &str, names: &[&str]) -> Result<BTreeMap<String, String>> {
        let script = crate::cleanup::ANDROID_STATE
            .iter()
            .filter(|(name, _)| names.contains(name))
            .map(|(name, read)| format!("echo \"@@{name}=$({read})\""))
            .collect::<Vec<_>>()
            .join("; ");
        Ok(
            crate::cleanup::parse_settings(&self.shell(udid, &script).await?)
                .into_iter()
                .filter_map(|(n, v)| Some((n, v.filter(|v| !v.is_empty())?)))
                .collect(),
        )
    }

    /// Wi-Fi and data now: `on`, `off`, or `None` when the device does not say.
    async fn radios(&self, udid: &str) -> Result<(Option<String>, Option<String>)> {
        let mut read = self.read_state(udid, &[RADIO_WIFI, RADIO_DATA]).await?;
        Ok((read.remove(RADIO_WIFI), read.remove(RADIO_DATA)))
    }

    /// Airplane mode now: `on`, `off`, or `None` when the device does not say.
    async fn airplane_now(&self, udid: &str) -> Result<Option<String>> {
        Ok(self
            .read_state(udid, &[RADIO_AIRPLANE])
            .await?
            .remove(RADIO_AIRPLANE))
    }

    /// Until the radios report `want` (each `None` is not checked), or `RADIO_SETTLE` passes.
    /// With `by_setting`, putting radios back, mobile data whose SIM is not reporting yet with
    /// airplane mode off counts by its setting alone (`cleanup::data_judged_by_setting`), as
    /// cleanup does; turning them off is judged by the radio.
    async fn settle(
        &self,
        udid: &str,
        want: (Option<&str>, Option<&str>),
        by_setting: bool,
    ) -> Result<bool> {
        let deadline = tokio::time::Instant::now() + RADIO_SETTLE;
        loop {
            let mut now = self
                .read_state(udid, &[RADIO_WIFI, RADIO_DATA, RADIO_AIRPLANE])
                .await?;
            let (wifi, mut data) = (now.remove(RADIO_WIFI), now.remove(RADIO_DATA));
            if let (true, Some(w), None) = (by_setting, want.1, &data) {
                let wanted = BTreeMap::from([(RADIO_DATA.to_string(), Some(w.to_string()))]);
                let seen =
                    BTreeMap::from([(RADIO_AIRPLANE.to_string(), now.remove(RADIO_AIRPLANE))]);
                if crate::cleanup::data_judged_by_setting(&wanted, &seen).is_some() {
                    let setting = self.shell(udid, crate::cleanup::DATA_SETTING_READ).await?;
                    data = Some(setting.trim().to_string()).filter(|s| !s.is_empty());
                }
            }
            let ok = |want: Option<&str>, now: &Option<String>| {
                want.is_none_or(|w| now.as_deref() == Some(w))
            };
            if ok(want.0, &wifi) && ok(want.1, &data) {
                return Ok(true);
            }
            if tokio::time::Instant::now() >= deadline {
                return Ok(false);
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
    }

    pub async fn run(&self, command: &Command, platform: Option<Platform>) -> CommandResult {
        let id = &command.command_id;
        let udid = &command.device_udid;
        let Some(platform) = platform else {
            return CommandResult::error(id, "device_unreachable", "the device is not attached");
        };
        let airplane = command.params.get("airplane");
        if command.params.get("profile").is_none() && airplane.is_some() {
            let Some(on) = airplane.and_then(Value::as_bool) else {
                return CommandResult::error(
                    id,
                    "invalid_params",
                    "airplane must be true or false",
                );
            };
            if platform != Platform::Android {
                return CommandResult::error(
                    id,
                    "unsupported",
                    "an iPhone's airplane mode cannot be switched: nothing a Mac reaches sets it",
                );
            }
            let _device = self.locks.lock(udid).await;
            if !self
                .book
                .lock()
                .unwrap()
                .allows_input(udid, command.fencing_token())
            {
                return CommandResult::error(id, "lease_not_current", "the lease has ended");
            }
            let switched = match timeout(AIRPLANE_BUDGET, self.airplane(udid, on)).await {
                Ok(done) => done,
                Err(_) => {
                    if on {
                        // Cut short: never leave it on unasked; off is the state it had.
                        let _ = timeout(
                            CONSOLE_TIMEOUT,
                            self.shell(udid, "cmd connectivity airplane-mode disable"),
                        )
                        .await;
                    }
                    Err(refuse(
                        "timed_out",
                        "switching airplane mode took too long and was abandoned",
                    ))
                }
            };
            return match switched {
                Ok((on, shaping_stopped)) => {
                    let mut result = Map::new();
                    result.insert("airplane".into(), json!(on));
                    // The Hub's account of the session's network follows this, not a guess.
                    if shaping_stopped {
                        result.insert("shaping_stopped".into(), json!(true));
                    }
                    CommandResult::ok(id, result)
                }
                Err(Refusal { code, message }) => CommandResult::error(id, code, message),
            };
        }
        let Some(profile) = command
            .params
            .get("profile")
            .and_then(Value::as_str)
            .and_then(Profile::parse)
        else {
            return CommandResult::error(
                id,
                "invalid_params",
                "profile must be one of Normal, 4G, 3G, Edge, Offline",
            );
        };
        let loss_ppm = match command.params.get("loss_ppm") {
            None | Some(Value::Null) => 0,
            Some(v) => match v.as_u64().filter(|l| *l <= u64::from(MAX_LOSS_PPM)) {
                Some(l) => l as u32,
                None => {
                    return CommandResult::error(
                        id,
                        "invalid_params",
                        format!("loss_ppm must be a whole number from 0 to {MAX_LOSS_PPM}"),
                    )
                }
            },
        };
        if loss_ppm > 0 && profile.shape().is_none() {
            return CommandResult::error(
                id,
                "invalid_params",
                "loss_ppm needs a profile that shapes: 4G, 3G or Edge",
            );
        }
        if platform != Platform::Android {
            // Nothing to apply on iOS: the Hub delays commands, and refuses Offline itself.
            return if profile == Profile::Offline {
                CommandResult::error(id, "unsupported", "an iPhone cannot be taken offline")
            } else if profile == Profile::Normal {
                // Nothing was asked for, so nothing was refused.
                answer(id, profile, "none", None)
            } else {
                Applied::new(profile, "none", loss_ppm)
                    .not_applied("ios", "iOS shapes no app traffic")
                    .into_result(id)
            };
        }
        let _device = self.locks.lock(udid).await;
        if !self
            .book
            .lock()
            .unwrap()
            .allows_input(udid, command.fencing_token())
        {
            return CommandResult::error(id, "lease_not_current", "the lease has ended");
        }
        match self.apply(udid, profile, loss_ppm).await {
            Ok(result) => result.into_result(id),
            Err(Refusal { code, message }) => CommandResult::error(id, code, message),
        }
    }

    /// A real phone (or, under `XENON_ANDROID_VPN_EMULATORS=1`, an emulator): the agent's VPN.
    async fn apply_vpn(
        &self,
        udid: &str,
        profile: Profile,
        loss_ppm: u32,
    ) -> Result<Applied, Refusal> {
        let Some(shape) = profile.shape() else {
            // Normal: our VPN, if any, goes.
            self.vpn.restore(udid).await.map_err(io)?;
            return Ok(Applied::new(profile, "none", 0));
        };
        if !self.vpn.supports(udid) {
            return Ok(Applied::new(profile, "none", loss_ppm).not_applied(
                "real-device",
                "this phone's app traffic cannot be shaped (it needs Android 10 or later over USB and \
                 the Node's agent APK with the shaper): only commands are delayed",
            ));
        }
        let figures = Figures {
            profile: profile.name(),
            up_kbps: shape.up_kbps,
            down_kbps: shape.down_kbps,
            latency_ms: shape.min_ms,
            loss_ppm,
        };
        Ok(match self.vpn.apply(udid, figures).await {
            Outcome::Shaped { loss_ppm: running } => Applied::new(profile, "shaped", loss_ppm)
                .via("vpn")
                .loss_running(running),
            Outcome::NotApplied(reason, message) => {
                info!(device = udid, reason, "app traffic not shaped");
                Applied::new(profile, "none", loss_ppm).not_applied(reason, message)
            }
        })
    }

    async fn apply(&self, udid: &str, profile: Profile, loss_ppm: u32) -> Result<Applied, Refusal> {
        let port = emulator_port(udid);
        let recorded = self.cleaner.recorded_settings(udid).unwrap_or_default();
        let at_grant = |name: &str| {
            recorded
                .get(name)
                .cloned()
                .flatten()
                .filter(|v| v == "on" || v == "off")
        };
        let (wifi_then, data_then) = (at_grant(RADIO_WIFI), at_grant(RADIO_DATA));
        let airplane_then = at_grant(RADIO_AIRPLANE);
        let switched_on = self
            .switched_airplane_on(udid, &airplane_then)
            .await
            .map_err(io)?;
        if switched_on {
            // The session turned airplane mode on. The radios follow it, and `svc` under it
            // would turn Wi-Fi on beneath it: no profile may change them until it is off.
            if profile == Profile::Offline {
                return Err(refuse(
                    "airplane_on",
                    "the device is in airplane mode the session turned on: turn it off first",
                ));
            }
            if self
                .radios_after_airplane(udid, &wifi_then, &data_then)
                .await
                .map_err(io)?
            {
                return Err(refuse(
                    "airplane_on",
                    "the radios differ from the grant under airplane mode the session turned on: turn it off first",
                ));
            }
        }
        if profile == Profile::Offline {
            if is_wireless(udid) {
                return Err(refuse(
                    "unsupported",
                    "a device on wireless adb cannot be taken offline: the Node would lose it",
                ));
            }
            if wifi_then.is_none() {
                return Err(refuse(
                    "no_record",
                    "the device's Wi-Fi state was not recorded at the grant, so it could not be put back",
                ));
            }
            // The VPN first, then the radios (ADR-0049): it must not watch its network vanish.
            if crate::vpn_shaping::uses_vpn(udid) {
                self.vpn.restore(udid).await.map_err(io)?;
            }
            // Only what can be put back is turned off.
            let mut script = vec!["svc wifi disable"];
            if data_then.is_some() {
                script.insert(0, "svc data disable");
            }
            self.shell(udid, &script.join("; ")).await.map_err(io)?;
            let data_want = data_then.as_ref().map(|_| "off");
            if !self
                .settle(udid, (Some("off"), data_want), false)
                .await
                .map_err(io)?
            {
                // Never leave it half offline: put back what was there, then fail.
                let _ = self.restore_radios(udid, &wifi_then, &data_then).await;
                return Err(refuse("radios_not_off", "the radios did not turn off"));
            }
            info!(device = udid, "network profile Offline: radios off");
            return Ok(Applied::new(profile, "radios", 0));
        }
        // From Offline: the radios first, then the VPN.
        if !switched_on {
            self.restore_radios(udid, &wifi_then, &data_then)
                .await
                .map_err(io)?;
        }
        if crate::vpn_shaping::uses_vpn(udid) {
            if switched_on && profile.shape().is_some() {
                self.vpn.restore(udid).await.map_err(io)?;
                return Ok(Applied::new(profile, "none", loss_ppm).not_applied(
                    "airplane_on",
                    "the device is in airplane mode the session turned on: there is no network to shape",
                ));
            }
            return self.apply_vpn(udid, profile, loss_ppm).await;
        }
        let Some(port) = port else {
            return Ok(Applied::new(profile, "none", loss_ppm)
                .loss_not_applied("not_shaped", "nothing on this device shapes app traffic"));
        };
        let shape = profile.shape();
        let shaped_before = self.saved.lock().unwrap().contains_key(udid);
        if shape.is_none() && !shaped_before {
            return Ok(Applied::new(profile, "none", 0));
        }
        if !shaped_before {
            let status = self
                .console
                .run(port, &["network status".into()])
                .await
                .map_err(console)?;
            let prior = status
                .first()
                .and_then(|l| parse_status(l))
                .ok_or_else(|| {
                    refuse(
                        "console_failed",
                        "the emulator's network status was unreadable",
                    )
                })?;
            self.saved.lock().unwrap().insert(udid.to_string(), prior);
            // Durable before the change: a Node that dies now still restores it at cleanup.
            self.save().map_err(io)?;
        }
        self.console
            .run(port, &shape_commands(shape))
            .await
            .map_err(console)?;
        Ok(match shape {
            // The console throttles and delays; it has no loss (ADR-0032).
            Some(_) => Applied::new(profile, "shaped", loss_ppm)
                .via("console")
                .loss_not_applied(
                    "console",
                    "an emulator's console has no packet loss: only its rate and delay are shaped",
                ),
            None => Applied::new(profile, "none", 0),
        })
    }

    /// Airplane mode on or off, from its state at the grant; the answer is what it reads now.
    /// Airplane mode switched as asked, and whether the agent's shaping VPN was stopped for it.
    async fn airplane(&self, udid: &str, on: bool) -> Result<(bool, bool), Refusal> {
        if is_wireless(udid) {
            return Err(refuse(
                "unsupported",
                "airplane mode cannot be switched on a device on wireless adb: the Node would lose it",
            ));
        }
        let sdk = self
            .shell(udid, "getprop ro.build.version.sdk")
            .await
            .map_err(io)?;
        if sdk
            .trim()
            .parse::<u32>()
            .map_or(true, |s| s < AIRPLANE_MIN_SDK)
        {
            return Err(refuse(
                "unsupported",
                "airplane mode is switched only on Android 11 (API 30) and later",
            ));
        }
        let recorded = self.cleaner.recorded_settings(udid).unwrap_or_default();
        if !recorded
            .get(RADIO_AIRPLANE)
            .cloned()
            .flatten()
            .is_some_and(|v| v == "on" || v == "off")
        {
            return Err(refuse(
                "no_record",
                "the device's airplane mode was not recorded at the grant, so it could not be put back",
            ));
        }
        let want = if on { "on" } else { "off" };
        if self.airplane_now(udid).await.map_err(io)?.as_deref() == Some(want) {
            return Ok((on, false));
        }
        // The agent's VPN goes first (ADR-0049): it must not watch its network vanish. A later
        // shaping profile is refused (`airplane_on`) until airplane mode is off again.
        let shaping_stopped =
            on && crate::vpn_shaping::uses_vpn(udid) && self.vpn.restore(udid).await.map_err(io)?;
        let verb = if on { "enable" } else { "disable" };
        self.shell(udid, &format!("cmd connectivity airplane-mode {verb}"))
            .await
            .map_err(io)?;
        let deadline = tokio::time::Instant::now() + RADIO_SETTLE;
        loop {
            let now = self.airplane_now(udid).await.map_err(io)?;
            // On counts only once Wi-Fi is off too: a phone set to keep Wi-Fi in airplane mode
            // (Android 13 remembers it) would stay online. Mobile data has no setting that
            // airplane mode moves, so the cellular radio is not read back.
            let wifi_off = !on || self.radios(udid).await.map_err(io)?.0.as_deref() != Some("on");
            if now.as_deref() == Some(want) && wifi_off {
                info!(device = udid, airplane = on, "airplane mode switched");
                return Ok((on, shaping_stopped));
            }
            if tokio::time::Instant::now() >= deadline {
                if on {
                    // Never leave it half switched: off again, as it was, then fail.
                    let _ = self
                        .shell(udid, "cmd connectivity airplane-mode disable")
                        .await;
                }
                let why = if now.as_deref() == Some(want) {
                    "airplane mode turned on but Wi-Fi stayed on under it".to_string()
                } else {
                    format!("airplane mode did not turn {want}")
                };
                return Err(refuse("airplane_not_changed", why));
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
    }

    /// Whether airplane mode is on now although it was off at the grant: the session turned it
    /// on. Airplane mode that was on at the grant is the device's own state, and the radios are
    /// put back under it as usual.
    async fn switched_airplane_on(&self, udid: &str, then: &Option<String>) -> Result<bool> {
        if then.as_deref() != Some("off") {
            return Ok(false);
        }
        Ok(self.airplane_now(udid).await?.as_deref() == Some("on"))
    }

    /// Under airplane mode the session turned on: would any radio differ from the grant once it
    /// is off? Wi-Fi `wifi_on` 3 (off for airplane mode) and 2 (on under it) come back on; 0,
    /// turned off by `svc`, stays off. Mobile data's setting is not moved by airplane mode.
    async fn radios_after_airplane(
        &self,
        udid: &str,
        wifi: &Option<String>,
        data: &Option<String>,
    ) -> Result<bool> {
        let raw = self.shell(udid, "settings get global wifi_on").await?;
        let wifi_after = match raw.trim() {
            "0" => Some("off"),
            "1" | "2" | "3" => Some("on"),
            _ => None,
        };
        let (_, data_now) = self.radios(udid).await?;
        let differs = |then: &Option<String>, after: Option<&str>| {
            then.as_deref().is_some_and(|t| after != Some(t))
        };
        Ok(differs(wifi, wifi_after) || differs(data, data_now.as_deref()))
    }

    /// Each radio back to its state at the grant, if it is not already. Never called under
    /// airplane mode the session turned on (`switched_airplane_on`).
    async fn restore_radios(
        &self,
        udid: &str,
        wifi: &Option<String>,
        data: &Option<String>,
    ) -> Result<()> {
        let (wifi_now, data_now) = self.radios(udid).await?;
        let mut script = Vec::new();
        for (radio, then, now) in [("wifi", wifi, &wifi_now), ("data", data, &data_now)] {
            if let Some(then) = then {
                if Some(then) != now.as_ref() {
                    let verb = if then == "on" { "enable" } else { "disable" };
                    script.push(format!("svc {radio} {verb}"));
                }
            }
        }
        if script.is_empty() {
            return Ok(());
        }
        self.shell(udid, &script.join("; ")).await?;
        if !self
            .settle(udid, (wifi.as_deref(), data.as_deref()), true)
            .await?
        {
            bail!("the radios did not return to their state at the grant");
        }
        Ok(())
    }

    /// At cleanup, before the settings: the agent's shaping VPN down and its consent back
    /// (ADR-0049), and an emulator's shape back to what it was before the first change. Each
    /// record goes only once that worked.
    pub async fn restore(&self, udid: &str) -> Result<Option<String>> {
        crate::vpn_shaping::forget_session(udid);
        let vpn = self.vpn.restore(udid).await?;
        let Some(prior) = self.saved.lock().unwrap().get(udid).copied() else {
            return Ok(vpn.then(|| "the agent's shaping VPN stopped".to_string()));
        };
        let port = emulator_port(udid).ok_or_else(|| anyhow!("not an emulator: {udid}"))?;
        self.console.run(port, &shape_commands(Some(prior))).await?;
        self.saved.lock().unwrap().remove(udid);
        if let Err(e) = self.save() {
            warn!(error = %e, "could not persist the emulator shapes");
        }
        Ok(Some(format!(
            "network {}:{} kbps, {}:{} ms",
            prior.up_kbps, prior.down_kbps, prior.min_ms, prior.max_ms
        )))
    }
}

struct Refusal {
    code: &'static str,
    message: String,
}

fn refuse(code: &'static str, message: impl Into<String>) -> Refusal {
    Refusal {
        code,
        message: message.into(),
    }
}

fn io(e: anyhow::Error) -> Refusal {
    refuse("device_error", format!("{e:#}"))
}

fn console(e: anyhow::Error) -> Refusal {
    refuse("console_failed", format!("{e:#}"))
}

struct Applied {
    profile: Profile,
    app_traffic: &'static str,
    /// How app traffic is shaped: `console` (an emulator) or `vpn` (the agent's, ADR-0049).
    via: Option<&'static str>,
    not_applied: Option<(&'static str, String)>,
    /// The UDP loss asked for, parts per million (0: none).
    loss_asked: u32,
    /// The UDP loss the agent reports running, read back; None when nothing reported it.
    loss_running: Option<u32>,
    /// Why the loss asked for is not running, when the profile's answer does not already say.
    loss_not_applied: Option<(&'static str, String)>,
}

impl Applied {
    fn new(profile: Profile, app_traffic: &'static str, loss_asked: u32) -> Self {
        Applied {
            profile,
            app_traffic,
            via: None,
            not_applied: None,
            loss_asked,
            loss_running: None,
            loss_not_applied: None,
        }
    }

    fn loss_running(mut self, loss_ppm: Option<u32>) -> Self {
        self.loss_running = loss_ppm;
        self
    }

    fn loss_not_applied(mut self, reason: &'static str, message: impl Into<String>) -> Self {
        self.loss_not_applied = Some((reason, message.into()));
        self
    }

    fn via(mut self, via: &'static str) -> Self {
        self.via = Some(via);
        self
    }

    fn not_applied(mut self, reason: &'static str, message: impl Into<String>) -> Self {
        self.not_applied = Some((reason, message.into()));
        self
    }

    fn into_result(self, id: &str) -> CommandResult {
        let not_applied = self.not_applied.as_ref().map(|(r, m)| (*r, m.as_str()));
        let mut result = answer(id, self.profile, self.app_traffic, not_applied);
        let Some(r) = result.result.as_mut() else {
            return result;
        };
        if let Some(via) = self.via {
            r.insert("via".into(), json!(via));
        }
        // Loss is what the agent reports running, never what was asked (ADR-0049).
        let running = self.loss_running.filter(|_| self.app_traffic == "shaped");
        if let Some(loss) = running.filter(|l| *l > 0) {
            r.insert("loss_ppm".into(), json!(loss));
        }
        if self.loss_asked > 0 && running != Some(self.loss_asked) {
            let (reason, message) = self
                .loss_not_applied
                .or_else(|| self.not_applied.clone())
                .unwrap_or((
                    "not_confirmed",
                    format!(
                        "the agent reported {} ppm of UDP loss running, not the {} asked for",
                        running.unwrap_or(0),
                        self.loss_asked
                    ),
                ));
            r.insert(
                "loss_not_applied".into(),
                json!({ "reason": reason, "message": message }),
            );
        }
        result
    }
}

fn answer(
    id: &str,
    profile: Profile,
    app_traffic: &str,
    not_applied: Option<(&str, &str)>,
) -> CommandResult {
    let mut result = Map::new();
    result.insert("profile".into(), json!(profile.name()));
    result.insert("app_traffic".into(), json!(app_traffic));
    if let Some((reason, message)) = not_applied {
        result.insert(
            "not_applied".into(),
            json!({ "reason": reason, "message": message }),
        );
    }
    CommandResult::ok(id, result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::leases::LeaseBook;
    use std::path::Path;

    /// A fake `adb` whose `settings` live in files and whose `svc` and `cmd connectivity` flip
    /// them as the API 33 emulator was measured to: airplane mode takes Wi-Fi from 1 to 3 and back,
    /// leaves `mobile_data` alone, and `svc wifi enable` inside it makes Wi-Fi 2 (on under it).
    #[cfg(unix)]
    fn fake_adb(dir: &Path) -> PathBuf {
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
pm() {{ :; }}
getprop() {{
  case "$1" in
    ro.build.version.sdk) cat "{store}/sdk" 2>/dev/null || echo 33 ;;
    gsm.sim.state) cat "{store}/sim" 2>/dev/null ;;
  esac
}}
cmd() {{
  case "$1 $2" in
    "connectivity airplane-mode") ;;
    *) return 0 ;;
  esac
  echo "cmd airplane-mode $3" >> "{store}/svc.log"
  w=$(settings get global wifi_on)
  case "$3" in
    enable) settings put global airplane_mode_on 1
      [ "$w" = 1 ] && [ ! -f "{store}/keepwifi" ] && settings put global wifi_on 3 ;;
    disable) settings put global airplane_mode_on 0
      case "$w" in 2|3) settings put global wifi_on 1 ;; esac ;;
  esac
  return 0
}}
svc() {{
  echo "svc $1 $2" >> "{store}/svc.log"
  case "$1 $2" in
    "wifi enable")
      if [ "$(settings get global airplane_mode_on)" = 1 ]; then settings put global wifi_on 2
      else settings put global wifi_on 1; fi ;;
    "wifi disable") settings put global wifi_on 0 ;;
    "data enable") [ -f "{store}/datastuck" ] || settings put global mobile_data 1 ;;
    "data disable") [ -f "{store}/datastuck" ] || settings put global mobile_data 0 ;;
  esac
}}
shift 3
eval "$*"
"#,
            store = store.display()
        );
        let path = dir.join("adb");
        crate::test_support::write_script(&path, &script);
        path
    }

    fn airplane(udid: &str, on: bool, token: u64) -> Command {
        let mut c = command(udid, "Normal", token);
        c.params = json!({ "airplane": on }).as_object().unwrap().clone();
        c
    }

    fn command(udid: &str, profile: &str, token: u64) -> Command {
        Command {
            command_id: format!("network:{profile}:{token}"),
            command_type: xenon_proto::CommandType::DeviceNetwork,
            device_udid: udid.into(),
            fencing_token: token.to_string(),
            deadline: "2999-01-01T00:00:00Z".into(),
            params: json!({ "profile": profile }).as_object().unwrap().clone(),
        }
    }

    fn granted(udid: &str) -> Arc<Mutex<LeaseBook>> {
        let mut book = LeaseBook::default();
        let mut grant = command(udid, "Normal", 7);
        grant.command_type = xenon_proto::CommandType::LeaseGrant;
        grant.params = json!({"lease_id": "l7"}).as_object().unwrap().clone();
        book.apply(&grant);
        Arc::new(Mutex::new(book))
    }

    /// A console that records what it is sent and reports a fixed status.
    #[derive(Default, Clone)]
    struct FakeConsole(Arc<Mutex<Vec<String>>>);

    impl Console for FakeConsole {
        fn run<'a>(
            &'a self,
            _port: u16,
            commands: &'a [String],
        ) -> BoxFuture<'a, Result<Vec<Vec<String>>>> {
            Box::pin(async move {
                self.0.lock().unwrap().extend(commands.iter().cloned());
                Ok(commands
                    .iter()
                    .map(|c| {
                        if c == "network status" {
                            vec![
                                "  download speed:   0 bits/s".to_string(),
                                "  upload speed:     0 bits/s".to_string(),
                                "  minimum latency:  0 ms".to_string(),
                                "  maximum latency:  0 ms".to_string(),
                            ]
                        } else {
                            Vec::new()
                        }
                    })
                    .collect())
            })
        }
    }

    #[cfg(unix)]
    struct Rig {
        dir: tempfile::TempDir,
        cleaner: Arc<Cleaner>,
        profiles: NetworkProfiles,
        console: FakeConsole,
    }

    #[cfg(unix)]
    async fn rig(udid: &str, wifi: Option<&str>, data: Option<&str>) -> Rig {
        let dir = tempfile::tempdir().unwrap();
        let adb = fake_adb(dir.path()).display().to_string();
        let store = dir.path().join("settings");
        if let Some(w) = wifi {
            std::fs::write(store.join("global.wifi_on"), w).unwrap();
        }
        if let Some(d) = data {
            std::fs::write(store.join("global.mobile_data"), d).unwrap();
            std::fs::write(store.join("sim"), "READY").unwrap();
        }
        if wifi.is_some() {
            std::fs::write(store.join("global.airplane_mode_on"), "0").unwrap();
        }
        let state = dir.path().join("node.json");
        let cleaner = Arc::new(Cleaner::new(
            adb.clone(),
            "x".into(),
            Vec::new(),
            Cleaner::baseline_path(&state),
        ));
        cleaner
            .remember_settings(Some(Platform::Android), udid)
            .await;
        let console = FakeConsole::default();
        let profiles =
            NetworkProfiles::new(adb, granted(udid), Arc::default(), cleaner.clone(), &state)
                .with_console(Box::new(console.clone()));
        Rig {
            dir,
            cleaner,
            profiles,
            console,
        }
    }

    #[cfg(unix)]
    fn radio(rig: &Rig, name: &str) -> Option<String> {
        std::fs::read_to_string(rig.dir.path().join("settings").join(name)).ok()
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn offline_turns_the_radios_off_and_normal_and_cleanup_put_them_back() {
        let rig = rig("SER", Some("1"), Some("1")).await;
        let off = rig
            .profiles
            .run(&command("SER", "Offline", 7), Some(Platform::Android))
            .await;
        assert_eq!(off.status, xenon_proto::CommandStatus::Ok, "{off:?}");
        assert_eq!(off.result.as_ref().unwrap()["app_traffic"], "radios");
        assert_eq!(radio(&rig, "global.wifi_on").as_deref(), Some("0"));
        assert_eq!(radio(&rig, "global.mobile_data").as_deref(), Some("0"));

        let back = rig
            .profiles
            .run(&command("SER", "Normal", 7), Some(Platform::Android))
            .await;
        assert_eq!(back.result.as_ref().unwrap()["app_traffic"], "none");
        assert_eq!(radio(&rig, "global.wifi_on").as_deref(), Some("1"));
        assert_eq!(radio(&rig, "global.mobile_data").as_deref(), Some("1"));

        // Offline again, and the session ends without saying Normal: cleanup puts them back.
        rig.profiles
            .run(&command("SER", "Offline", 7), Some(Platform::Android))
            .await;
        let steps = rig
            .cleaner
            .restore_configuration(Platform::Android, "SER")
            .await
            .unwrap();
        let restored = steps.iter().find(|s| s.step == "restore_settings").unwrap();
        assert!(
            restored.detail.as_deref().unwrap().contains("radio/wifi"),
            "{restored:?}"
        );
        assert_eq!(radio(&rig, "global.wifi_on").as_deref(), Some("1"));
        assert_eq!(radio(&rig, "global.mobile_data").as_deref(), Some("1"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn turns_off_only_what_it_can_put_back() {
        // No SIM: `mobile_data` says 1 but means nothing, so only Wi-Fi goes off and comes back.
        let rig = rig("SER", Some("1"), None).await;
        std::fs::write(rig.dir.path().join("settings/global.mobile_data"), "1").unwrap();
        rig.profiles
            .run(&command("SER", "Offline", 7), Some(Platform::Android))
            .await;
        let log = std::fs::read_to_string(rig.dir.path().join("settings/svc.log")).unwrap();
        assert_eq!(log.trim(), "svc wifi disable");

        // Wi-Fi never recorded: nothing is switched off at all.
        let unknown = rig_without_record("SER").await;
        let refused = unknown
            .profiles
            .run(&command("SER", "Offline", 7), Some(Platform::Android))
            .await;
        assert_eq!(refused.error.unwrap().code, "no_record");
        assert!(!unknown.dir.path().join("settings/svc.log").exists());
    }

    #[cfg(unix)]
    async fn rig_without_record(udid: &str) -> Rig {
        rig(udid, None, None).await
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn refuses_a_lease_that_is_not_current_and_wireless_or_ios_offline() {
        let usb = rig("SER", Some("1"), Some("1")).await;
        let stale = usb
            .profiles
            .run(&command("SER", "Offline", 6), Some(Platform::Android))
            .await;
        assert_eq!(stale.error.unwrap().code, "lease_not_current");
        assert_eq!(radio(&usb, "global.wifi_on").as_deref(), Some("1"));
        let ios = usb
            .profiles
            .run(&command("SER", "Offline", 7), Some(Platform::Ios))
            .await;
        assert_eq!(ios.error.unwrap().code, "unsupported");
        // An iPhone delays only, and says so, except for Normal, which asks for nothing.
        let ios_3g = usb
            .profiles
            .run(&command("SER", "3G", 7), Some(Platform::Ios))
            .await
            .result
            .unwrap();
        assert_eq!(ios_3g["not_applied"]["reason"], "ios");
        let ios_normal = usb
            .profiles
            .run(&command("SER", "Normal", 7), Some(Platform::Ios))
            .await
            .result
            .unwrap();
        assert!(ios_normal.get("not_applied").is_none(), "{ios_normal:?}");
        let wireless = rig("10.0.0.2:5555", Some("1"), Some("1")).await;
        let refused = wireless
            .profiles
            .run(
                &command("10.0.0.2:5555", "Offline", 7),
                Some(Platform::Android),
            )
            .await;
        assert_eq!(refused.error.unwrap().code, "unsupported");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_real_phone_is_not_throttled_and_says_so() {
        let rig = rig("SER", Some("1"), Some("1")).await;
        let g3 = rig
            .profiles
            .run(&command("SER", "3G", 7), Some(Platform::Android))
            .await;
        let result = g3.result.unwrap();
        assert_eq!(result["app_traffic"], "none");
        assert_eq!(result["not_applied"]["reason"], "real-device");
        assert!(rig.console.0.lock().unwrap().is_empty());
    }

    /// ADR-0049: a real phone with the agent is shaped through its VPN, which Normal, the end of
    /// the session and cleanup each take down.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_real_phone_is_shaped_through_the_agents_vpn() {
        let udid = "VPNPHONE";
        let phone = crate::vpn_shaping::tests::Phone::new();
        crate::vpn_shaping::note_device(udid, "10", "arm64-v8a,armeabi-v7a");
        crate::vpn_shaping::note_session(udid, Some("com.example.app"), false);
        let state = phone.dir.path().join("node.json");
        let cleaner = Arc::new(Cleaner::new(
            phone.adb.clone(),
            "x".into(),
            Vec::new(),
            Cleaner::baseline_path(&state),
        ));
        let profiles = NetworkProfiles::new(
            phone.adb.clone(),
            granted(udid),
            Arc::default(),
            cleaner,
            &state,
        )
        .with_console(Box::new(FakeConsole::default()))
        .with_vpn(phone.shaper());
        let run = |p: &'static str| {
            let c = command(udid, p, 7);
            let profiles = &profiles;
            async move { profiles.run(&c, Some(Platform::Android)).await }
        };

        let g3 = run("3G").await.result.unwrap();
        assert_eq!(g3["app_traffic"], "shaped");
        assert_eq!(g3["via"], "vpn");
        assert!(phone.vpn_up());
        let normal = run("Normal").await.result.unwrap();
        assert_eq!(normal["app_traffic"], "none");
        assert!(!phone.vpn_up());
        assert_eq!(phone.file("appop").as_deref(), Some("default"));

        // The session ends: its VPN goes, and the next session's 3G has no app to shape.
        assert_eq!(run("3G").await.result.unwrap()["app_traffic"], "shaped");
        profiles.session_ended(udid).await;
        assert!(!phone.vpn_up());
        let next = run("3G").await.result.unwrap();
        assert_eq!(next["not_applied"]["reason"], "no_app_package");

        // Cleanup takes down one left behind.
        crate::vpn_shaping::note_session(udid, Some("com.example.app"), false);
        assert_eq!(run("Edge").await.result.unwrap()["app_traffic"], "shaped");
        assert!(profiles.restore(udid).await.unwrap().is_some());
        assert!(!phone.vpn_up());
        crate::vpn_shaping::forget_device(udid);
    }

    fn with_loss(mut c: Command, loss: Value) -> Command {
        c.params.insert("loss_ppm".into(), loss);
        c
    }

    /// UDP loss (ADR-0049): sent to the agent only when asked, answered from what the agent
    /// reports running, never from the request; refused where it means nothing.
    #[cfg(unix)]
    #[tokio::test]
    async fn udp_loss_is_sent_to_the_agent_and_answered_from_what_it_runs() {
        let udid = "VPNLOSS";
        let phone = crate::vpn_shaping::tests::Phone::new();
        crate::vpn_shaping::note_device(udid, "10", "arm64-v8a,armeabi-v7a");
        crate::vpn_shaping::note_session(udid, Some("com.example.app"), false);
        let state = phone.dir.path().join("node.json");
        let cleaner = Arc::new(Cleaner::new(
            phone.adb.clone(),
            "x".into(),
            Vec::new(),
            Cleaner::baseline_path(&state),
        ));
        let profiles = NetworkProfiles::new(
            phone.adb.clone(),
            granted(udid),
            Arc::default(),
            cleaner,
            &state,
        )
        .with_console(Box::new(FakeConsole::default()))
        .with_vpn(phone.shaper());
        let run = |c: Command| {
            let profiles = &profiles;
            async move { profiles.run(&c, Some(Platform::Android)).await }
        };

        let g3 = run(with_loss(command(udid, "3G", 7), json!(50_000)))
            .await
            .result
            .unwrap();
        assert_eq!(g3["app_traffic"], "shaped");
        assert_eq!(g3["loss_ppm"], 50_000);
        assert!(g3.get("loss_not_applied").is_none());
        assert!(phone.log().contains("--es op start"));
        assert!(phone.log().contains("--ei loss_ppm 50000"));
        // New figures in place: loss changes with them, and none asked is none sent.
        let edge = run(command(udid, "Edge", 7)).await.result.unwrap();
        assert_eq!(edge["app_traffic"], "shaped");
        assert!(edge.get("loss_ppm").is_none(), "{edge:?}");
        assert_eq!(phone.log().matches("--ei loss_ppm").count(), 1);

        // Out of range, or with a profile that shapes nothing: refused, nothing changed.
        for (profile, loss) in [
            ("3G", json!(500_001)),
            ("3G", json!(-1)),
            ("3G", json!(1.5)),
            ("3G", json!("5")),
            ("Normal", json!(10_000)),
            ("Offline", json!(10_000)),
        ] {
            let refused = run(with_loss(command(udid, profile, 7), loss.clone())).await;
            assert_eq!(
                refused.error.map(|e| e.code),
                Some("invalid_params".into()),
                "{profile} {loss}"
            );
        }
        assert!(phone.vpn_up(), "a refusal changed nothing");

        // At session start (`automation.start`'s `network_loss_ppm`), as device.network.
        let start = profiles
            .at_start(&command(udid, "3G", 7), "3G", Some(&json!(30_000)))
            .await
            .result
            .unwrap();
        assert_eq!(start["loss_ppm"], 30_000);

        // A session whose traffic a tunnel proxies: neither the profile nor its loss applies,
        // and the answer says why for both.
        crate::vpn_shaping::note_session(udid, Some("com.example.app"), true);
        let proxied = run(with_loss(command(udid, "3G", 7), json!(10_000)))
            .await
            .result
            .unwrap();
        assert_eq!(proxied["not_applied"]["reason"], "proxied");
        assert_eq!(proxied["loss_not_applied"]["reason"], "proxied");
        assert!(proxied.get("loss_ppm").is_none());
        assert!(!phone.vpn_up());
        crate::vpn_shaping::forget_session(udid);
        crate::vpn_shaping::forget_device(udid);
    }

    #[tokio::test]
    async fn udp_loss_is_not_applied_by_an_emulators_console_nor_on_ios() {
        let udid = "emulator-5556";
        let rig = rig(udid, Some("1"), Some("1")).await;
        let g3 = rig
            .profiles
            .run(
                &with_loss(command(udid, "3G", 7), json!(20_000)),
                Some(Platform::Android),
            )
            .await
            .result
            .unwrap();
        assert_eq!(
            (g3["app_traffic"].as_str(), g3["via"].as_str()),
            (Some("shaped"), Some("console"))
        );
        assert_eq!(g3["loss_not_applied"]["reason"], "console");
        assert!(g3.get("loss_ppm").is_none());
        assert!(
            g3.get("not_applied").is_none(),
            "the profile itself was applied"
        );

        let ios = rig
            .profiles
            .run(
                &with_loss(command("00008110-IOS", "3G", 7), json!(20_000)),
                Some(Platform::Ios),
            )
            .await
            .result
            .unwrap();
        assert_eq!(ios["not_applied"]["reason"], "ios");
        assert_eq!(ios["loss_not_applied"]["reason"], "ios");
    }

    /// ADR-0049, at session start: `automation.start`'s profile shapes before Appium; a stop
    /// takes the device before it answers, so an immediate next start shapes after the old VPN
    /// is down, never before; a failed start's profile is taken back.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_start_shapes_before_appium_and_waits_for_the_previous_sessions_teardown() {
        let udid = "VPNSTART";
        let phone = crate::vpn_shaping::tests::Phone::new();
        crate::vpn_shaping::note_device(udid, "10", "arm64-v8a,armeabi-v7a");
        let state = phone.dir.path().join("node.json");
        let cleaner = Arc::new(Cleaner::new(
            phone.adb.clone(),
            "x".into(),
            Vec::new(),
            Cleaner::baseline_path(&state),
        ));
        let profiles = Arc::new(
            NetworkProfiles::new(
                phone.adb.clone(),
                granted(udid),
                Arc::default(),
                cleaner,
                &state,
            )
            .with_console(Box::new(FakeConsole::default()))
            .with_vpn(phone.shaper()),
        );
        let start = |p: &'static str| {
            let mut c = command(udid, "Normal", 7);
            c.command_type = xenon_proto::CommandType::AutomationStart;
            let profiles = profiles.clone();
            async move { profiles.at_start(&c, p, None).await }
        };

        crate::vpn_shaping::note_session(udid, Some("com.example.app"), false);
        let first = start("3G").await.result.unwrap();
        assert_eq!(first["app_traffic"], "shaped");
        assert_eq!(first["via"], "vpn");
        assert!(phone.vpn_up());

        // Stop, then the next session's start at once, as an SDK lease's next session does.
        profiles.end_session(udid).await;
        crate::vpn_shaping::note_session(udid, Some("com.example.app"), false);
        let next = start("Edge").await.result.unwrap();
        assert_eq!(next["app_traffic"], "shaped", "{next:?}");
        assert!(
            phone.vpn_up(),
            "the old session's teardown ran after the new start"
        );
        // Give a late teardown every chance to run: it must not take the new VPN down.
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(phone.vpn_up());

        // The start failed after shaping: the profile goes, consent back.
        profiles.take_back(udid).await;
        assert!(!phone.vpn_up());
        assert_eq!(phone.file("appop").as_deref(), Some("default"));
        // A start whose lease ended shapes nothing.
        crate::vpn_shaping::note_session(udid, Some("com.example.app"), false);
        let mut stale = command(udid, "Normal", 6);
        stale.command_type = xenon_proto::CommandType::AutomationStart;
        let refused = profiles.at_start(&stale, "3G", None).await;
        assert_eq!(refused.error.unwrap().code, "lease_not_current");
        assert!(!phone.vpn_up());
        crate::vpn_shaping::forget_device(udid);
    }

    /// ADR-0049 with airplane mode: the VPN goes before airplane mode goes on, and a shaping
    /// profile under the session's airplane mode is refused `airplane_on`, with no VPN.
    #[cfg(unix)]
    #[tokio::test]
    async fn airplane_mode_takes_the_vpn_down_and_refuses_shaping_while_on() {
        let udid = "VPNAIR";
        let phone = crate::vpn_shaping::tests::Phone::new();
        phone.set("setting.airplane_mode_on", "0");
        crate::vpn_shaping::note_device(udid, "13", "arm64-v8a");
        crate::vpn_shaping::note_session(udid, Some("com.example.app"), false);
        let state = phone.dir.path().join("node.json");
        let cleaner = Arc::new(Cleaner::new(
            phone.adb.clone(),
            "x".into(),
            Vec::new(),
            Cleaner::baseline_path(&state),
        ));
        cleaner
            .remember_settings(Some(Platform::Android), udid)
            .await;
        let profiles = NetworkProfiles::new(
            phone.adb.clone(),
            granted(udid),
            Arc::default(),
            cleaner,
            &state,
        )
        .with_console(Box::new(FakeConsole::default()))
        .with_vpn(phone.shaper());
        let g3 = profiles
            .run(&command(udid, "3G", 7), Some(Platform::Android))
            .await;
        assert_eq!(g3.result.unwrap()["app_traffic"], "shaped");
        let on = profiles
            .run(&airplane(udid, true, 7), Some(Platform::Android))
            .await;
        assert_eq!(on.status, xenon_proto::CommandStatus::Ok, "{on:?}");
        assert_eq!(
            on.result.as_ref().unwrap()["shaping_stopped"],
            true,
            "the answer says shaping ended"
        );
        assert!(!phone.vpn_up(), "the VPN went first");
        let log = phone.log();
        assert!(
            log.rfind("op stop").unwrap() < log.find("AIRPLANE-ON").unwrap(),
            "{log}"
        );
        let refused = profiles
            .run(&command(udid, "Edge", 7), Some(Platform::Android))
            .await
            .result
            .unwrap();
        assert_eq!(refused["app_traffic"], "none");
        assert_eq!(refused["not_applied"]["reason"], "airplane_on");
        assert!(!phone.vpn_up());
        crate::vpn_shaping::forget_session(udid);
        crate::vpn_shaping::forget_device(udid);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_emulator_is_throttled_and_cleanup_restores_its_shape_even_after_a_restart() {
        let udid = "emulator-5554";
        let rig = rig(udid, Some("1"), Some("1")).await;
        let g3 = rig
            .profiles
            .run(&command(udid, "3G", 7), Some(Platform::Android))
            .await;
        assert_eq!(g3.result.unwrap()["app_traffic"], "shaped");
        let edge = rig
            .profiles
            .run(&command(udid, "Edge", 7), Some(Platform::Android))
            .await;
        assert_eq!(edge.result.unwrap()["app_traffic"], "shaped");
        assert_eq!(
            *rig.console.0.lock().unwrap(),
            vec![
                "network status",
                "network speed 1000:2000",
                "network delay 100:100",
                "network speed 150:250",
                "network delay 400:400",
            ]
        );
        // A Node restarted mid-lease still knows the shape before the first change.
        let state = rig.dir.path().join("node.json");
        let console = FakeConsole::default();
        let restarted = NetworkProfiles::new(
            "x".into(),
            granted(udid),
            Arc::default(),
            rig.cleaner.clone(),
            &state,
        )
        .with_console(Box::new(console.clone()));
        assert!(restarted.restore(udid).await.unwrap().is_some());
        assert_eq!(
            *console.0.lock().unwrap(),
            vec!["network speed 0:0", "network delay 0:0"]
        );
        assert!(restarted.restore(udid).await.unwrap().is_none());
    }

    #[cfg(unix)]
    fn log(rig: &Rig) -> Vec<String> {
        std::fs::read_to_string(rig.dir.path().join("settings/svc.log"))
            .unwrap_or_default()
            .lines()
            .map(str::to_string)
            .collect()
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn airplane_mode_goes_on_and_off_and_profiles_leave_the_radios_alone_under_it() {
        let rig = rig("SER", Some("1"), Some("1")).await;
        let on = rig
            .profiles
            .run(&airplane("SER", true, 7), Some(Platform::Android))
            .await;
        assert_eq!(on.status, xenon_proto::CommandStatus::Ok, "{on:?}");
        assert_eq!(on.result.as_ref().unwrap()["airplane"], true);
        assert_eq!(radio(&rig, "global.airplane_mode_on").as_deref(), Some("1"));
        assert_eq!(radio(&rig, "global.wifi_on").as_deref(), Some("3"));

        // A profile under airplane mode must not turn Wi-Fi on beneath it.
        let normal = rig
            .profiles
            .run(&command("SER", "Normal", 7), Some(Platform::Android))
            .await;
        assert_eq!(normal.status, xenon_proto::CommandStatus::Ok, "{normal:?}");
        assert_eq!(radio(&rig, "global.wifi_on").as_deref(), Some("3"));
        assert_eq!(log(&rig), vec!["cmd airplane-mode enable"]);

        // Asking again changes nothing; off brings Wi-Fi back by itself.
        rig.profiles
            .run(&airplane("SER", true, 7), Some(Platform::Android))
            .await;
        let off = rig
            .profiles
            .run(&airplane("SER", false, 7), Some(Platform::Android))
            .await;
        assert_eq!(off.result.as_ref().unwrap()["airplane"], false);
        assert_eq!(radio(&rig, "global.wifi_on").as_deref(), Some("1"));
        assert_eq!(
            log(&rig),
            vec!["cmd airplane-mode enable", "cmd airplane-mode disable"]
        );

        // On again and the session ends: cleanup leaves airplane mode, and Wi-Fi, back by
        // itself, needs no `svc`.
        rig.profiles
            .run(&airplane("SER", true, 7), Some(Platform::Android))
            .await;
        rig.cleaner
            .restore_configuration(Platform::Android, "SER")
            .await
            .unwrap();
        assert_eq!(log(&rig).last().unwrap(), "cmd airplane-mode disable");
        assert!(!log(&rig).iter().any(|l| l.starts_with("svc")));
        assert_eq!(radio(&rig, "global.wifi_on").as_deref(), Some("1"));
    }

    /// A real phone's SIM can take many seconds to report ready after airplane mode goes off,
    /// and until it does the data radio reads as nothing. Its setting is what was recorded and
    /// what is put back: cleanup succeeds on it, and the device is not quarantined.
    #[cfg(unix)]
    #[tokio::test]
    async fn cleanup_after_airplane_mode_does_not_wait_for_a_slow_sim() {
        let rig = rig("SER", Some("1"), Some("1")).await;
        rig.profiles
            .run(&airplane("SER", true, 7), Some(Platform::Android))
            .await;
        // Off it goes at cleanup, and the SIM is still registering throughout.
        std::fs::write(rig.dir.path().join("settings/sim"), "UNKNOWN").unwrap();
        let started = std::time::Instant::now();
        let steps = rig
            .cleaner
            .restore_configuration(Platform::Android, "SER")
            .await
            .unwrap();
        assert!(
            steps.iter().any(|s| s.step == "restore_settings"),
            "{steps:?}"
        );
        // Not held for the whole radio settle either.
        assert!(started.elapsed() < Duration::from_secs(8));
        assert_eq!(radio(&rig, "global.airplane_mode_on").as_deref(), Some("0"));
        assert_eq!(radio(&rig, "global.wifi_on").as_deref(), Some("1"));
        assert_eq!(radio(&rig, "global.mobile_data").as_deref(), Some("1"));
    }

    /// The same slow SIM, but the data setting itself did not come back: still a failure.
    #[cfg(unix)]
    #[tokio::test]
    async fn cleanup_still_fails_when_the_data_setting_did_not_take() {
        let rig = rig("SER", Some("1"), Some("1")).await;
        rig.profiles
            .run(&airplane("SER", true, 7), Some(Platform::Android))
            .await;
        let store = rig.dir.path().join("settings");
        std::fs::write(store.join("global.mobile_data"), "0").unwrap();
        std::fs::write(store.join("datastuck"), "").unwrap();
        std::fs::write(store.join("sim"), "UNKNOWN").unwrap();
        let err = rig
            .cleaner
            .restore_configuration(Platform::Android, "SER")
            .await
            .unwrap_err();
        assert!(err.1.contains("radio/data"), "{err:?}");
        // Airplane mode itself went back.
        assert_eq!(radio(&rig, "global.airplane_mode_on").as_deref(), Some("0"));
    }

    /// `Normal` after `Offline` puts the radios back by the same rule while the SIM registers.
    #[cfg(unix)]
    #[tokio::test]
    async fn normal_puts_data_back_by_its_setting_while_the_sim_registers() {
        let rig = rig("SER", Some("1"), Some("1")).await;
        let off = rig
            .profiles
            .run(&command("SER", "Offline", 7), Some(Platform::Android))
            .await;
        assert_eq!(off.status, xenon_proto::CommandStatus::Ok, "{off:?}");
        std::fs::write(rig.dir.path().join("settings/sim"), "UNKNOWN").unwrap();
        let back = rig
            .profiles
            .run(&command("SER", "Normal", 7), Some(Platform::Android))
            .await;
        assert_eq!(back.status, xenon_proto::CommandStatus::Ok, "{back:?}");
        assert_eq!(radio(&rig, "global.mobile_data").as_deref(), Some("1"));
        assert_eq!(radio(&rig, "global.wifi_on").as_deref(), Some("1"));
    }

    /// The rig's device set to `files` (`name` under `settings/`, value) and recorded again, as
    /// if granted that way.
    #[cfg(unix)]
    async fn regrant(rig: &Rig, udid: &str, files: &[(&str, &str)]) {
        for (name, value) in files {
            std::fs::write(rig.dir.path().join("settings").join(name), value).unwrap();
        }
        rig.cleaner
            .remember_settings(Some(Platform::Android), udid)
            .await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn airplane_mode_already_on_at_the_grant_does_not_stop_profiles_putting_radios_back() {
        // Granted in airplane mode with Wi-Fi on under it (2): that is the device's own state.
        let rig = rig("SER", Some("1"), Some("1")).await;
        regrant(
            &rig,
            "SER",
            &[("global.airplane_mode_on", "1"), ("global.wifi_on", "2")],
        )
        .await;
        let off = rig
            .profiles
            .run(&command("SER", "Offline", 7), Some(Platform::Android))
            .await;
        assert_eq!(off.status, xenon_proto::CommandStatus::Ok, "{off:?}");
        assert_eq!(radio(&rig, "global.wifi_on").as_deref(), Some("0"));
        let back = rig
            .profiles
            .run(&command("SER", "Normal", 7), Some(Platform::Android))
            .await;
        assert_eq!(back.status, xenon_proto::CommandStatus::Ok, "{back:?}");
        assert_eq!(radio(&rig, "global.wifi_on").as_deref(), Some("2"));
        assert_eq!(radio(&rig, "global.mobile_data").as_deref(), Some("1"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn offline_that_fails_is_rolled_back_under_airplane_mode_from_the_grant() {
        let rig = rig("SER", Some("1"), Some("1")).await;
        regrant(
            &rig,
            "SER",
            &[
                ("global.airplane_mode_on", "1"),
                ("global.wifi_on", "2"),
                ("datastuck", "1"),
            ],
        )
        .await;
        let off = rig
            .profiles
            .run(&command("SER", "Offline", 7), Some(Platform::Android))
            .await;
        assert_eq!(off.error.unwrap().code, "radios_not_off");
        // Wi-Fi went off and was put back: never left half offline.
        assert_eq!(radio(&rig, "global.wifi_on").as_deref(), Some("2"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn under_airplane_mode_the_session_turned_on_radios_are_not_touched_by_profiles() {
        let rig = rig("SER", Some("1"), Some("1")).await;
        rig.profiles
            .run(&airplane("SER", true, 7), Some(Platform::Android))
            .await;
        let off = rig
            .profiles
            .run(&command("SER", "Offline", 7), Some(Platform::Android))
            .await;
        assert_eq!(off.error.unwrap().code, "airplane_on");

        // Offline first, then airplane mode: leaving Offline under it would leave Wi-Fi off.
        let rig = rig_offline_then_airplane().await;
        let normal = rig
            .profiles
            .run(&command("SER", "Normal", 7), Some(Platform::Android))
            .await;
        assert_eq!(normal.error.unwrap().code, "airplane_on");
        assert_eq!(radio(&rig, "global.wifi_on").as_deref(), Some("0"));
        rig.profiles
            .run(&airplane("SER", false, 7), Some(Platform::Android))
            .await;
        let normal = rig
            .profiles
            .run(&command("SER", "Normal", 7), Some(Platform::Android))
            .await;
        assert_eq!(normal.status, xenon_proto::CommandStatus::Ok, "{normal:?}");
        assert_eq!(radio(&rig, "global.wifi_on").as_deref(), Some("1"));
    }

    #[cfg(unix)]
    async fn rig_offline_then_airplane() -> Rig {
        let rig = rig("SER", Some("1"), Some("1")).await;
        rig.profiles
            .run(&command("SER", "Offline", 7), Some(Platform::Android))
            .await;
        let on = rig
            .profiles
            .run(&airplane("SER", true, 7), Some(Platform::Android))
            .await;
        assert_eq!(on.status, xenon_proto::CommandStatus::Ok, "{on:?}");
        rig
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn airplane_mode_that_keeps_wifi_on_is_refused_and_switched_back() {
        let rig = rig("SER", Some("1"), Some("1")).await;
        std::fs::write(rig.dir.path().join("settings/keepwifi"), "1").unwrap();
        let on = rig
            .profiles
            .run(&airplane("SER", true, 7), Some(Platform::Android))
            .await;
        let error = on.error.unwrap();
        assert_eq!(error.code, "airplane_not_changed");
        assert!(error.message.contains("Wi-Fi stayed on"), "{error:?}");
        assert_eq!(radio(&rig, "global.airplane_mode_on").as_deref(), Some("0"));
        assert_eq!(radio(&rig, "global.wifi_on").as_deref(), Some("1"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cleanup_compares_the_radios_again_after_putting_airplane_mode_back() {
        // Granted in airplane mode, Wi-Fi on under it (2). The session turns it off (Wi-Fi 1,
        // still "on", so it matches the record). Cleanup turns airplane mode on, which takes
        // Wi-Fi to 3: it must then be turned on again under airplane mode.
        let rig = rig("SER", Some("1"), Some("1")).await;
        regrant(
            &rig,
            "SER",
            &[("global.airplane_mode_on", "1"), ("global.wifi_on", "2")],
        )
        .await;
        let off = rig
            .profiles
            .run(&airplane("SER", false, 7), Some(Platform::Android))
            .await;
        assert_eq!(off.status, xenon_proto::CommandStatus::Ok, "{off:?}");
        assert_eq!(radio(&rig, "global.wifi_on").as_deref(), Some("1"));
        let steps = rig
            .cleaner
            .restore_configuration(Platform::Android, "SER")
            .await
            .unwrap();
        let restored = steps.iter().find(|s| s.step == "restore_settings").unwrap();
        assert_eq!(restored.status, "done", "{restored:?}");
        assert_eq!(radio(&rig, "global.airplane_mode_on").as_deref(), Some("1"));
        assert_eq!(radio(&rig, "global.wifi_on").as_deref(), Some("2"));
        assert_eq!(
            log(&rig),
            vec![
                "cmd airplane-mode disable",
                "cmd airplane-mode enable",
                "svc wifi enable"
            ]
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cleanup_leaves_airplane_mode_before_the_radios_even_after_a_restart() {
        let rig = rig("SER", Some("1"), Some("1")).await;
        // Offline, then airplane mode on top: both must come back, airplane first.
        rig.profiles
            .run(&command("SER", "Offline", 7), Some(Platform::Android))
            .await;
        let on = rig
            .profiles
            .run(&airplane("SER", true, 7), Some(Platform::Android))
            .await;
        assert_eq!(on.status, xenon_proto::CommandStatus::Ok, "{on:?}");
        std::fs::remove_file(rig.dir.path().join("settings/svc.log")).unwrap();

        // The Node restarts: a new Cleaner reads the grant's record from its state directory.
        let state = rig.dir.path().join("node.json");
        let adb = rig.dir.path().join("adb").display().to_string();
        let restarted = Cleaner::new(adb, "x".into(), Vec::new(), Cleaner::baseline_path(&state));
        let steps = restarted
            .restore_configuration(Platform::Android, "SER")
            .await
            .unwrap();
        let restored = steps.iter().find(|s| s.step == "restore_settings").unwrap();
        assert!(
            restored
                .detail
                .as_deref()
                .unwrap()
                .contains("radio/airplane"),
            "{restored:?}"
        );
        assert_eq!(
            log(&rig),
            vec![
                "cmd airplane-mode disable",
                "svc wifi enable",
                "svc data enable"
            ]
        );
        assert_eq!(radio(&rig, "global.airplane_mode_on").as_deref(), Some("0"));
        assert_eq!(radio(&rig, "global.wifi_on").as_deref(), Some("1"));
        assert_eq!(radio(&rig, "global.mobile_data").as_deref(), Some("1"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn airplane_mode_is_refused_without_a_record_below_android_11_on_wireless_and_ios() {
        // Recorded before airplane mode was: the record has no radio/airplane.
        let unrecorded = rig("SER", Some("1"), Some("1")).await;
        std::fs::remove_file(
            unrecorded
                .dir
                .path()
                .join("settings/global.airplane_mode_on"),
        )
        .unwrap();
        unrecorded
            .cleaner
            .remember_settings(Some(Platform::Android), "SER")
            .await;
        let refused = unrecorded
            .profiles
            .run(&airplane("SER", true, 7), Some(Platform::Android))
            .await;
        assert_eq!(refused.error.unwrap().code, "no_record");
        assert!(log(&unrecorded).is_empty());

        let old = rig("SER", Some("1"), Some("1")).await;
        std::fs::write(old.dir.path().join("settings/sdk"), "29").unwrap();
        let refused = old
            .profiles
            .run(&airplane("SER", true, 7), Some(Platform::Android))
            .await;
        assert_eq!(refused.error.unwrap().code, "unsupported");

        let stale = old
            .profiles
            .run(&airplane("SER", true, 6), Some(Platform::Android))
            .await;
        assert_eq!(stale.error.unwrap().code, "lease_not_current");
        let ios = old
            .profiles
            .run(&airplane("SER", true, 7), Some(Platform::Ios))
            .await;
        assert_eq!(ios.error.unwrap().code, "unsupported");
        let wireless = rig("10.0.0.2:5555", Some("1"), Some("1")).await;
        let refused = wireless
            .profiles
            .run(&airplane("10.0.0.2:5555", true, 7), Some(Platform::Android))
            .await;
        assert_eq!(refused.error.unwrap().code, "unsupported");
        let bad = wireless
            .profiles
            .run(
                &Command {
                    params: json!({ "airplane": "yes" }).as_object().unwrap().clone(),
                    ..airplane("SER", true, 7)
                },
                Some(Platform::Android),
            )
            .await;
        assert_eq!(bad.error.unwrap().code, "invalid_params");
    }

    /// Against a real device or emulator over USB, Android 11+, whose airplane mode is off:
    /// `XENON_TEST_ANDROID_SERIAL=emulator-5580 cargo test -p xenon-node --lib -- --ignored
    /// airplane_mode_on_a_real_device`. It switches airplane mode, so never point it at a phone
    /// someone is using.
    #[tokio::test]
    #[ignore = "needs XENON_TEST_ANDROID_SERIAL: a device whose airplane mode it switches"]
    async fn airplane_mode_on_a_real_device() {
        let Ok(udid) = std::env::var("XENON_TEST_ANDROID_SERIAL") else {
            return;
        };
        let adb = std::env::var("XENON_ADB").unwrap_or_else(|_| "adb".into());
        let dir = tempfile::tempdir().unwrap();
        let state = dir.path().join("node.json");
        let cleaner = Arc::new(Cleaner::new(
            adb.clone(),
            "x".into(),
            Vec::new(),
            Cleaner::baseline_path(&state),
        ));
        // A busy emulator can take longer than the grant's 10 s to answer some 25 `settings`
        // reads (seen just after boot); that is the grant's limit, not what this test checks.
        for _ in 0..3 {
            cleaner
                .remember_settings(Some(Platform::Android), &udid)
                .await;
            if cleaner.recorded_settings(&udid).is_some() {
                break;
            }
        }
        let recorded = cleaner.recorded_settings(&udid).expect("settings recorded");
        assert_eq!(
            recorded[RADIO_AIRPLANE].as_deref(),
            Some("off"),
            "{recorded:?}"
        );
        let wifi_then = recorded[RADIO_WIFI].clone();
        let profiles = NetworkProfiles::new(
            adb.clone(),
            granted(&udid),
            Arc::default(),
            cleaner.clone(),
            &state,
        );
        let read = |script: &'static str| {
            let (adb, udid) = (adb.clone(), udid.clone());
            async move {
                device_config::shell(&adb, &udid, script)
                    .await
                    .unwrap()
                    .trim()
                    .to_string()
            }
        };

        let on = profiles
            .run(&airplane(&udid, true, 7), Some(Platform::Android))
            .await;
        assert_eq!(on.status, xenon_proto::CommandStatus::Ok, "{on:?}");
        assert_eq!(on.result.unwrap()["airplane"], true);
        assert_eq!(read("settings get global airplane_mode_on").await, "1");
        assert_eq!(read("cmd connectivity airplane-mode").await, "enabled");

        // A profile under airplane mode leaves Wi-Fi alone (2 would be Wi-Fi on under it).
        let normal = profiles
            .run(&command(&udid, "Normal", 7), Some(Platform::Android))
            .await;
        assert_eq!(normal.status, xenon_proto::CommandStatus::Ok, "{normal:?}");
        assert_ne!(read("settings get global wifi_on").await, "2");

        // The session ends without turning it off: cleanup does, then the radios are as granted.
        let steps = cleaner
            .restore_configuration(Platform::Android, &udid)
            .await
            .unwrap();
        let restored = steps.iter().find(|s| s.step == "restore_settings").unwrap();
        assert!(
            restored
                .detail
                .as_deref()
                .unwrap()
                .contains("radio/airplane"),
            "{restored:?}"
        );
        assert_eq!(read("settings get global airplane_mode_on").await, "0");
        cleaner
            .remember_settings(Some(Platform::Android), &udid)
            .await;
        let after = cleaner.recorded_settings(&udid).unwrap();
        assert_eq!(after[RADIO_AIRPLANE].as_deref(), Some("off"));
        assert_eq!(after[RADIO_WIFI], wifi_then);
    }

    #[test]
    fn reads_profiles_serials_and_console_status() {
        assert_eq!(Profile::parse("3G"), Some(Profile::G3));
        assert_eq!(Profile::parse("3g"), None);
        assert_eq!(Profile::G3.shape().unwrap().down_kbps, 2_000);
        assert_eq!(emulator_port("emulator-5554"), Some(5554));
        assert!(is_wireless("192.168.1.9:5555"));
        assert!(is_wireless("adb-R58M._adb-tls-connect._tcp"));
        assert!(!is_wireless("381103b720057ece"));
        assert_eq!(
            capabilities_of(Platform::Android, "R58M", "10"),
            vec![OFFLINE]
        );
        assert_eq!(
            capabilities_of(Platform::Android, "R58M", "11"),
            vec![OFFLINE, AIRPLANE]
        );
        assert_eq!(
            capabilities_of(Platform::Android, "R58M", "R"),
            vec![OFFLINE]
        );
        assert_eq!(
            capabilities_of(Platform::Android, "emulator-5554", "13"),
            vec![OFFLINE, SHAPING, AIRPLANE]
        );
        assert!(capabilities_of(Platform::Android, "10.0.0.2:5555", "14").is_empty());
        assert!(capabilities_of(Platform::Ios, "0000-1", "18.1").is_empty());
        let status: Vec<String> = [
            "Current network status:",
            "  download speed:   2000000 bits/s (250.0 KB/s)",
            "  upload speed:     1000000 bits/s (125.0 KB/s)",
            "  minimum latency:  100 ms",
            "  maximum latency:  100 ms",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        assert_eq!(
            parse_status(&status),
            Some(Shape {
                up_kbps: 1_000,
                down_kbps: 2_000,
                min_ms: 100,
                max_ms: 100
            })
        );
        assert_eq!(
            shape_commands(None),
            vec!["network speed full", "network delay none"]
        );
    }
}
