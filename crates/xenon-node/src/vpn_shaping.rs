//! On-phone shaping of a real Android phone's app traffic (ADR-0049, XEN-133): the Android
//! agent's VPN, scoped to the app under test, carries its traffic through the Rust engine in
//! `crates/xenon-shaper`, which re-originates it over protected sockets. Traffic stays on the
//! phone's own network; the Node is never in the data path.
//!
//! The Node drives the agent from the shell only, through its guarded control service and
//! status provider (both need INTERACT_ACROSS_USERS_FULL, which the shell holds and no ordinary
//! app can get; measured in M0). Before anything changes it looks: no tun, no VPN agent, no
//! always-on VPN, the app installed for user 0. The agent holds VPN consent (the ACTIVATE_VPN
//! app-op) only between the start and the teardown, and a durable record written before the
//! app-op lets a Node that died mid-way still tear down at the next cleanup. A VPN that is not
//! ours is never touched: `prepare()` by a consented app would revoke it.

use crate::android_agent;
use crate::device_config;
use anyhow::{anyhow, bail, Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use tokio::time::{sleep, timeout, Instant};
use tracing::{info, warn};

const CONTROL: &str = "dev.xenon.agent/.shaping.ShapingControlService";
const STATUS_URI: &str = "content://dev.xenon.agent.shaping/status";
/// The pre-checks; each shell step is bounded by this too.
const CHECK_TIMEOUT: Duration = Duration::from_secs(5);
/// From `op=start` to the agent's answer (probe and settle included).
const START_TIMEOUT: Duration = Duration::from_secs(15);
/// A Play Protect dialog blocks `adb install` until someone answers it on the phone.
pub const INSTALL_TIMEOUT: Duration = Duration::from_secs(30);
/// Measured: tun0 gone 126-176 ms after the agent's process ended.
const GONE_TIMEOUT: Duration = Duration::from_secs(2);
/// Everything `apply` does but the teardown of a failure; with `TEARDOWN_BUDGET` it stays inside
/// the Hub's 60 s wait for `device.network`.
const APPLY_BUDGET: Duration = Duration::from_secs(35);
const TEARDOWN_BUDGET: Duration = Duration::from_secs(10);
/// The oldest Android release measured (ADR-0049).
const MIN_RELEASE: u32 = 10;

/// What one `device.network` got from the VPN path.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    /// Shaped, with the UDP loss the agent reports running (parts per million), read back from
    /// its status row; None when the row did not say.
    Shaped { loss_ppm: Option<u32> },
    /// Not shaped: a reason code for `not_applied.reason`, and words for people.
    NotApplied(&'static str, String),
}

fn not(reason: &'static str, message: impl Into<String>) -> Outcome {
    Outcome::NotApplied(reason, message.into())
}

/// Written before the app-op is granted, removed only once a teardown is verified.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Record {
    pub app: String,
    pub app_uid: u32,
    pub agent_uid: u32,
    /// tun interfaces present before ours: anything else that appears is ours.
    pub tuns_before: Vec<String>,
    pub started_at: String,
}

// --- what the Node knows per device and per session ---------------------------------------------

#[derive(Debug, Clone, Default)]
struct Session {
    app: Option<String>,
    proxied: bool,
}

static SESSIONS: Mutex<BTreeMap<String, Session>> = Mutex::new(BTreeMap::new());

/// `automation.start` on `udid`: the app it runs (already checked by `metrics::valid_package`)
/// and whether its traffic goes through a tunnel or capture proxy on 127.0.0.1, which a VPN
/// cannot see (ADR-0049 §4).
pub fn note_session(udid: &str, app: Option<&str>, proxied: bool) {
    SESSIONS.lock().unwrap().insert(
        udid.to_string(),
        Session {
            app: app.map(str::to_string),
            proxied,
        },
    );
}

pub fn forget_session(udid: &str) {
    SESSIONS.lock().unwrap().remove(udid);
}

fn session_of(udid: &str) -> Session {
    SESSIONS
        .lock()
        .unwrap()
        .get(udid)
        .cloned()
        .unwrap_or_default()
}

#[derive(Debug, Clone)]
struct DeviceFacts {
    release: u32,
    abis: Vec<String>,
}

static DEVICES: Mutex<BTreeMap<String, DeviceFacts>> = Mutex::new(BTreeMap::new());

/// At discovery: the device's Android release and `ro.product.cpu.abilist`.
pub fn note_device(serial: &str, release: &str, abilist: &str) {
    let release = release
        .split('.')
        .next()
        .and_then(|m| m.trim().parse().ok())
        .unwrap_or(0);
    let abis = abilist
        .split(',')
        .map(|a| a.trim().to_string())
        .filter(|a| !a.is_empty())
        .collect();
    DEVICES
        .lock()
        .unwrap()
        .insert(serial.to_string(), DeviceFacts { release, abis });
}

pub fn forget_device(serial: &str) {
    DEVICES.lock().unwrap().remove(serial);
}

/// An Android device adb discovered (only those are noted).
fn android(serial: &str) -> bool {
    DEVICES.lock().unwrap().contains_key(serial)
}

/// `XENON_ANDROID_VPN_EMULATORS=1` (tests only): emulators are shaped by the VPN, not their
/// console, so a Hub session on an emulator exercises the product path.
pub fn vpn_emulators() -> bool {
    std::env::var("XENON_ANDROID_VPN_EMULATORS").is_ok_and(|v| v == "1")
}

/// Whether `device.network` on this device goes through the agent's VPN.
pub fn uses_vpn(udid: &str) -> bool {
    crate::network_profile::emulator_port(udid).is_none() || vpn_emulators()
}

/// Can this device's app traffic be shaped by the agent's VPN: Android 10 or later over USB, and
/// the Node's agent APK carries the shaper for one of its ABIs.
pub fn supported(serial: &str) -> bool {
    supported_with(serial, android_agent::configured_shaper_abis())
}

fn supported_with(serial: &str, apk_abis: &[String]) -> bool {
    if crate::network_profile::is_wireless(serial) {
        return false;
    }
    DEVICES
        .lock()
        .unwrap()
        .get(serial)
        .is_some_and(|d| d.release >= MIN_RELEASE && d.abis.iter().any(|a| apk_abis.contains(a)))
}

// --- parsing what the shell prints ---------------------------------------------------------------

/// The tun interfaces in `ip link` (`tunl0`, the IPIP device, is not one).
pub fn parse_tuns(ip_link: &str) -> Vec<String> {
    ip_link
        .lines()
        .filter_map(|l| {
            let (_, rest) = l.split_once(": ")?;
            let name = rest.split([':', '@']).next()?;
            let digits = name.strip_prefix("tun")?;
            (!digits.is_empty() && digits.chars().all(|c| c.is_ascii_digit()))
                .then(|| name.to_string())
        })
        .collect()
}

/// A VPN network agent in `dumpsys connectivity`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VpnAgent {
    /// `OwnerUid` (Android 11+) or `EstablishingAppUid` (Android 10); None if neither is shown.
    pub owner: Option<u32>,
    pub iface: Option<String>,
}

/// Every VPN network agent: Android 10 says `ni{[type: VPN[], state: CONNECTED...`, Android 13
/// `ni{VPN CONNECTED ...`. Only `NetworkAgentInfo{` lines count: a request that merely names
/// `Transports: VPN` is not a VPN.
pub fn parse_vpn_agents(dumpsys: &str) -> Vec<VpnAgent> {
    let number_after = |line: &str, key: &str| -> Option<u32> {
        let at = line.find(key)? + key.len();
        line[at..]
            .trim_start()
            .split(|c: char| !c.is_ascii_digit())
            .next()?
            .parse()
            .ok()
    };
    dumpsys
        .lines()
        .map(str::trim_start)
        .filter(|l| l.starts_with("NetworkAgentInfo{"))
        .filter(|l| l.contains("ni{VPN ") || l.contains("ni{[type: VPN["))
        .map(|l| VpnAgent {
            owner: number_after(l, "OwnerUid:").or_else(|| number_after(l, "EstablishingAppUid:")),
            iface: l
                .find("InterfaceName: ")
                .map(|i| &l[i + "InterfaceName: ".len()..])
                .and_then(|r| r.split_whitespace().next())
                .map(str::to_string),
        })
        .collect()
}

/// The uid ranges `ip rule` sends out through `tun`: `... oif tun0 uidrange 10174-10175 ...`.
/// Adjacent uids are merged into one range (measured on Android 13).
pub fn parse_uid_ranges(ip_rule: &str, tun: &str) -> Vec<(u32, u32)> {
    ip_rule
        .lines()
        .filter(|l| {
            l.split_whitespace()
                .collect::<Vec<_>>()
                .windows(2)
                .any(|w| w == ["oif", tun])
        })
        .filter_map(|l| {
            let words: Vec<&str> = l.split_whitespace().collect();
            let i = words.iter().position(|w| *w == "uidrange")?;
            let (a, b) = words.get(i + 1)?.split_once('-')?;
            Some((a.parse().ok()?, b.parse().ok()?))
        })
        .collect()
}

/// The ACTIVATE_VPN mode `appops get` prints: `allow`, `default`, `ignore`... A package with no
/// record of the op says `No operations.` with its default mode: `default`.
pub fn parse_appop(text: &str) -> Option<String> {
    if let Some(rest) = text
        .lines()
        .find_map(|l| l.trim().strip_prefix("ACTIVATE_VPN:"))
    {
        return rest.split(';').next().map(|m| m.trim().to_string());
    }
    text.contains("No operations.")
        .then(|| "default".to_string())
}

/// The first `userId=` of `dumpsys package <pkg>`.
pub fn parse_uid(dumpsys_package: &str) -> Option<u32> {
    dumpsys_package
        .lines()
        .find_map(|l| l.trim().strip_prefix("userId="))
        .and_then(|v| v.split_whitespace().next())
        .and_then(|v| v.parse().ok())
}

/// Android's first uid for ordinary apps (`Process.FIRST_APPLICATION_UID`); below it are system
/// uids such as system_server's 1000.
pub const FIRST_APPLICATION_UID: u32 = 10000;

/// Whether `dumpsys package <pkg>` shows the package sharing its uid with others.
pub fn parse_shared_user(dumpsys_package: &str) -> bool {
    dumpsys_package
        .lines()
        .any(|l| l.trim_start().starts_with("sharedUser="))
}

/// The VPN routes by uid (`addAllowedApplication`), so it takes every process of the app's uid:
/// a system uid or a shared one would pull traffic of other packages (system_server for 1000)
/// through the shaper. None when the app has a uid of its own, or none could be read (the
/// caller's error, not a refusal).
pub fn uid_refusal(dumpsys_package: &str) -> Option<String> {
    match parse_uid(dumpsys_package) {
        Some(uid) if uid < FIRST_APPLICATION_UID => Some(format!(
            "the app runs as system uid {uid}, which the VPN would take whole; nothing is shaped"
        )),
        Some(_) if parse_shared_user(dumpsys_package) => Some(
            "the app shares its uid with other packages, which the VPN would take too; nothing is shaped"
                .to_string(),
        ),
        Some(_) | None => None,
    }
}

/// The agent's status row.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Status {
    pub req: String,
    pub state: String,
    pub reason: String,
    pub app: String,
    pub probe_ms: i64,
    pub families: String,
    pub stats: String,
    /// The figures the agent runs, `up1000/down2000/lat100/loss0`.
    pub shape: String,
}

impl Status {
    /// The UDP loss in the shape the agent reports, in parts per million.
    pub fn loss_ppm(&self) -> Option<u32> {
        self.shape
            .split('/')
            .find_map(|f| f.strip_prefix("loss"))
            .and_then(|v| v.parse().ok())
    }

    /// The VPN is (or is becoming) up.
    pub fn live(&self) -> bool {
        ["starting", "probing", "shaped"].contains(&self.state.as_str())
    }
}

/// `Row: 0 req=r1, state=shaped, reason=, ...` from `content query`. No value holds a comma (the
/// provider replaces them), so the row splits on `, `.
pub fn parse_status(text: &str) -> Option<Status> {
    let row = text
        .lines()
        .find_map(|l| l.trim().strip_prefix("Row: 0 "))?;
    let mut s = Status::default();
    for part in row.split(", ") {
        let Some((k, v)) = part.split_once('=') else {
            continue;
        };
        match k {
            "req" => s.req = v.into(),
            "state" => s.state = v.into(),
            "reason" => s.reason = v.into(),
            "app" => s.app = v.into(),
            "probe_ms" => s.probe_ms = v.parse().unwrap_or(-1),
            "families" => s.families = v.into(),
            "stats" => s.stats = v.into(),
            "shape" => s.shape = v.into(),
            _ => {}
        }
    }
    (!s.state.is_empty()).then_some(s)
}

/// Shell words: the package is checked by `metrics::valid_package` before it gets here.
fn start_args(req: &str, app: &str, f: &Figures) -> String {
    format!(
        "am start-foreground-service -n {CONTROL} --es op start --es req {req} --es app {app} \
         --es profile {} {}",
        f.profile,
        figure_args(f)
    )
}

/// The figures as the agent's extras; `loss_ppm` only when asked (the agent's default is 0).
/// Whatever loss the agent then runs is read back from its status row, never assumed.
fn figure_args(f: &Figures) -> String {
    let mut args = format!(
        "--ei up {} --ei down {} --ei latency {}",
        f.up_kbps, f.down_kbps, f.latency_ms
    );
    if f.loss_ppm > 0 {
        args.push_str(&format!(" --ei loss_ppm {}", f.loss_ppm));
    }
    args
}

/// The most UDP loss the agent takes (`Shape.of` in the agent): 50 %.
pub const MAX_LOSS_PPM: u32 = 500_000;

/// The profile's figures as the agent takes them.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Figures {
    pub profile: &'static str,
    pub up_kbps: u64,
    pub down_kbps: u64,
    pub latency_ms: u64,
    /// UDP loss each way, parts per million (ADR-0049: TCP is never dropped).
    pub loss_ppm: u32,
}

// --- the shaper -----------------------------------------------------------------------------------

pub struct VpnShaper {
    adb: String,
    path: PathBuf,
    records: Mutex<BTreeMap<String, Record>>,
    /// The record file was there but did not parse: nothing new is started.
    unreadable: bool,
    /// The agent's APKs; None when the Node has none (then nothing is advertised either).
    apks: Option<(PathBuf, PathBuf)>,
    /// The ABIs its main APK carries the shaper for.
    abis: Vec<String>,
    next_req: std::sync::atomic::AtomicU64,
}

impl VpnShaper {
    pub fn new(adb: String, state_path: &Path) -> Self {
        Self::with_apks(adb, state_path, android_agent::apks().ok())
    }

    pub fn with_apks(adb: String, state_path: &Path, apks: Option<(PathBuf, PathBuf)>) -> Self {
        let path = state_path.with_extension("vpn-shaping.json");
        // A file that is there but does not parse may hide a VPN that is ours: never start over
        // it (cleanup still tears down by the agent's own status and consent).
        let (records, unreadable) = match std::fs::read_to_string(&path) {
            Err(_) => (BTreeMap::new(), false),
            Ok(t) => match serde_json::from_str(&t) {
                Ok(r) => (r, false),
                Err(e) => {
                    warn!(path = %path.display(), error = %e, "the shaping record is unreadable");
                    (BTreeMap::new(), true)
                }
            },
        };
        VpnShaper {
            adb,
            path,
            unreadable,
            records: Mutex::new(records),
            abis: apks
                .as_ref()
                .and_then(|(app, _)| android_agent::shaper_abis(app).ok())
                .unwrap_or_default(),
            apks,
            next_req: std::sync::atomic::AtomicU64::new(
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_millis() as u64)
                    .unwrap_or(1),
            ),
        }
    }

    /// `supported` against this shaper's own APK.
    pub fn supports(&self, udid: &str) -> bool {
        supported_with(udid, &self.abis)
    }

    pub fn record(&self, udid: &str) -> Option<Record> {
        self.records.lock().unwrap().get(udid).cloned()
    }

    /// Written while the lock is held: two devices of one Node never interleave their writes.
    fn save(&self) -> Result<()> {
        let records = self.records.lock().unwrap();
        let text = serde_json::to_vec_pretty(&*records)?;
        let tmp = self.path.with_extension("json.tmp");
        std::fs::write(&tmp, text)?;
        std::fs::rename(&tmp, &self.path)
            .with_context(|| format!("writing {}", self.path.display()))
    }

    async fn shell(&self, udid: &str, script: &str) -> Result<String> {
        timeout(CHECK_TIMEOUT, device_config::shell(&self.adb, udid, script))
            .await
            .map_err(|_| anyhow!("adb shell timed out"))?
    }

    fn req(&self) -> String {
        format!(
            "n{}",
            self.next_req
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
        )
    }

    pub async fn status(&self, udid: &str) -> Option<Status> {
        let out = self
            .shell(udid, &format!("content query --uri {STATUS_URI} 2>&1"))
            .await
            .ok()?;
        parse_status(&out)
    }

    /// Polls the status row until it answers `req` with one of `done`, or `limit` passes.
    async fn answer(
        &self,
        udid: &str,
        req: &str,
        done: &[&str],
        limit: Duration,
    ) -> Option<Status> {
        let deadline = Instant::now() + limit;
        loop {
            if let Some(s) = self.status(udid).await {
                if s.req == req && done.contains(&s.state.as_str()) {
                    return Some(s);
                }
            }
            if Instant::now() >= deadline {
                return None;
            }
            sleep(Duration::from_millis(100)).await;
        }
    }

    /// What is on the device now: its tun interfaces and VPN agents, and the always-on settings.
    async fn look(&self, udid: &str) -> Result<(Vec<String>, Vec<VpnAgent>, String)> {
        let out = self
            .shell(
                udid,
                "ip link; echo @@SPLIT@@; dumpsys connectivity; echo @@SPLIT@@; \
                 echo \"aov=$(settings get secure always_on_vpn_app) lock=$(settings get secure always_on_vpn_lockdown)\"",
            )
            .await?;
        let parts: Vec<&str> = out.split("@@SPLIT@@").collect();
        if parts.len() != 3 {
            bail!("could not read the device's network state");
        }
        Ok((
            parse_tuns(parts[0]),
            parse_vpn_agents(parts[1]),
            parts[2].trim().to_string(),
        ))
    }

    /// Shapes the app of the session on `udid`, or says why not. Never leaves a VPN up when the
    /// answer is not `Shaped`. All of it, the teardown of a failure included, ends within
    /// `APPLY_BUDGET` + `TEARDOWN_BUDGET`, inside the Hub's 60 s wait.
    pub async fn apply(&self, udid: &str, figures: Figures) -> Outcome {
        if self.unreadable {
            return not(
                "state_unreadable",
                "the Node's shaping record is unreadable, so nothing new is started; fix or remove it",
            );
        }
        match timeout(APPLY_BUDGET, self.apply_inner(udid, figures)).await {
            Ok(outcome) => outcome,
            Err(_) => {
                warn!(device = udid, "shaping took too long; tearing down");
                let _ = timeout(TEARDOWN_BUDGET, self.teardown(udid)).await;
                not(
                    "timed_out",
                    "shaping took too long and was abandoned; nothing is shaped",
                )
            }
        }
    }

    async fn apply_inner(&self, udid: &str, figures: Figures) -> Outcome {
        let session = session_of(udid);
        // A record that survived: new figures in place for the same app, else down first (a
        // Node restarted mid-lease no longer knows the session's app, and must not answer
        // "not shaped" over a phone that still is).
        if let Some(rec) = self.record(udid) {
            let same = !session.proxied && session.app.as_deref() == Some(rec.app.as_str());
            if same && self.status(udid).await.is_some_and(|s| s.state == "shaped") {
                return self.reshape(udid, figures).await;
            }
            if let Err(e) = self.teardown(udid).await {
                return not(
                    "device_error",
                    format!("the previous VPN would not stop: {e:#}"),
                );
            }
        }
        let Some(app) = session.app else {
            return not(
                "no_app_package",
                "the session names no Android app (appium:appPackage), so there is no app to shape",
            );
        };
        if session.proxied {
            return not(
                "proxied",
                "the session's traffic goes through a tunnel or capture proxy on 127.0.0.1, which the VPN cannot shape",
            );
        }
        let Some((apk, test_apk)) = self.apks.clone() else {
            return not(
                "agent_unavailable",
                "this Node has no Android agent APK with the shaper",
            );
        };
        // The checks first: a phone that will be refused never gets an install (and its Play
        // Protect prompt).
        let tuns = match self.precheck(udid, &app).await {
            Ok(Ok(tuns)) => tuns,
            Ok(Err(refused)) => return refused,
            Err(e) => return not("device_error", format!("{e:#}")),
        };
        // Never while a VPN is up: `install -r` kills the package.
        let install = timeout(
            INSTALL_TIMEOUT,
            android_agent::ensure_installed(&self.adb, udid, &apk, &test_apk, INSTALL_TIMEOUT),
        )
        .await
        .unwrap_or_else(|_| {
            Err(anyhow!(
                "installing the agent took over {INSTALL_TIMEOUT:?}"
            ))
        });
        match install {
            Ok(true) => info!(device = udid, "Android agent installed for shaping"),
            Ok(false) => {}
            Err(e) => {
                warn!(device = udid, error = %e, "agent install failed");
                return not(
                    "agent_install_failed",
                    "the agent could not be installed: accept the install on the phone, or preinstall the agent",
                );
            }
        }
        match self.start(udid, &app, figures, tuns).await {
            Ok(outcome) => outcome,
            Err(e) => {
                warn!(device = udid, error = %e, "shaping failed");
                let _ = self.teardown(udid).await;
                not("device_error", format!("{e:#}"))
            }
        }
    }

    /// No other VPN, no always-on VPN, the app installed for user 0. The tun interfaces present,
    /// or the refusal.
    async fn precheck(&self, udid: &str, app: &str) -> Result<Result<Vec<String>, Outcome>> {
        let (tuns, agents, always_on) = self.look(udid).await?;
        if !agents.is_empty() || !tuns.is_empty() {
            return Ok(Err(not(
                "vpn_present",
                "another VPN is up on the phone; it is left alone and nothing is shaped",
            )));
        }
        let set = |key: &str| {
            always_on
                .split_whitespace()
                .find_map(|kv| kv.strip_prefix(key))
                .is_some_and(|v| !v.is_empty() && v != "null" && v != "0")
        };
        if set("aov=") || set("lock=") {
            return Ok(Err(not(
                "always_on_vpn",
                "an always-on VPN is set on the phone; nothing is shaped",
            )));
        }
        let path = self
            .shell(udid, &format!("pm path --user 0 {app} 2>&1"))
            .await?;
        if !path.contains("package:") {
            return Ok(Err(not(
                "app_not_installed",
                format!("{app} is not installed for user 0"),
            )));
        }
        let package = self
            .shell(
                udid,
                &format!("dumpsys package {app} | grep -E '^ *(userId|sharedUser)='"),
            )
            .await?;
        if parse_uid(&package).is_none() {
            bail!("could not read {app}'s uid");
        }
        if let Some(message) = uid_refusal(&package) {
            return Ok(Err(not("system_app", message)));
        }
        Ok(Ok(tuns))
    }

    async fn start(
        &self,
        udid: &str,
        app: &str,
        figures: Figures,
        tuns: Vec<String>,
    ) -> Result<Outcome> {
        let uids = self
            .shell(
                udid,
                &format!(
                    "dumpsys package {app} | grep -m1 userId=; echo @@SPLIT@@; dumpsys package {} | grep -m1 userId=",
                    android_agent::PACKAGE
                ),
            )
            .await?;
        let (a, b) = uids.split_once("@@SPLIT@@").unwrap_or((&uids, ""));
        let (Some(app_uid), Some(agent_uid)) = (parse_uid(a), parse_uid(b)) else {
            bail!("could not read the app's or the agent's uid");
        };
        // Durable before the app-op: a Node that dies from here on still tears down.
        self.records.lock().unwrap().insert(
            udid.to_string(),
            Record {
                app: app.to_string(),
                app_uid,
                agent_uid,
                tuns_before: tuns.clone(),
                started_at: chrono::Utc::now().to_rfc3339(),
            },
        );
        self.save()?;
        self.shell(
            udid,
            &format!("appops set {} ACTIVATE_VPN allow", android_agent::PACKAGE),
        )
        .await?;
        let req = self.req();
        self.shell(udid, &start_args(&req, app, &figures)).await?;
        // Only a final state counts: `starting` and `probing` are this request still under way.
        let answer = self
            .answer(
                udid,
                &req,
                &["shaped", "refused", "stopped", "revoked"],
                START_TIMEOUT,
            )
            .await;
        let Some(s) = answer.clone().filter(|s| s.state == "shaped") else {
            self.teardown(udid).await?;
            return Ok(match answer {
                Some(s) => not(reason_code(&s.reason), refusal_message(&s.reason)),
                None => not("probe_failed", "the agent did not confirm the VPN in time"),
            });
        };
        // The agent says shaped; check it from the outside too.
        if let Err(e) = self.verify_up(udid, &tuns, agent_uid, app_uid).await {
            warn!(device = udid, error = %e, "the VPN did not check out");
            self.teardown(udid).await?;
            return Ok(not("probe_failed", format!("{e:#}")));
        }
        info!(
            device = udid,
            app,
            profile = figures.profile,
            probe_ms = s.probe_ms,
            families = s.families,
            loss_ppm = figures.loss_ppm,
            "app traffic shaped on the phone"
        );
        Ok(Outcome::Shaped {
            loss_ppm: s.loss_ppm(),
        })
    }

    async fn verify_up(
        &self,
        udid: &str,
        before: &[String],
        agent_uid: u32,
        app_uid: u32,
    ) -> Result<()> {
        let (tuns, agents, _) = self.look(udid).await?;
        let ours: Vec<&String> = tuns.iter().filter(|t| !before.contains(t)).collect();
        let [tun] = ours.as_slice() else {
            bail!("expected one new tun interface, found {}", ours.len());
        };
        let agent = agents
            .iter()
            .find(|a| a.iface.as_deref() == Some(tun.as_str()))
            .ok_or_else(|| anyhow!("no VPN agent on {tun}"))?;
        if agent.owner.is_some_and(|o| o != agent_uid) {
            bail!("the VPN on {tun} is not the agent's");
        }
        let rules = self.shell(udid, "ip rule").await?;
        if !parse_uid_ranges(&rules, tun)
            .iter()
            .any(|(a, b)| (*a..=*b).contains(&app_uid))
        {
            bail!("the app's uid is not routed into {tun}");
        }
        Ok(())
    }

    async fn reshape(&self, udid: &str, figures: Figures) -> Outcome {
        let req = self.req();
        let script = format!(
            "am start-foreground-service -n {CONTROL} --es op shape --es req {req} --es profile {} {}",
            figures.profile,
            figure_args(&figures)
        );
        if let Err(e) = self.shell(udid, &script).await {
            return not("device_error", format!("{e:#}"));
        }
        match self
            .answer(
                udid,
                &req,
                &["shaped", "refused", "stopped", "revoked"],
                CHECK_TIMEOUT,
            )
            .await
        {
            Some(s) if s.state == "shaped" && s.reason.is_empty() => Outcome::Shaped {
                loss_ppm: s.loss_ppm(),
            },
            other => {
                let _ = self.teardown(udid).await;
                let reason = other.map(|s| s.reason).unwrap_or_default();
                not(
                    if reason == "revoked" {
                        "revoked"
                    } else {
                        "probe_failed"
                    },
                    "the VPN could not take the new figures and was stopped",
                )
            }
        }
    }

    /// Our VPN down, verified, and the app-op back to `default`. A VPN that is not ours stays.
    /// The record goes only when all of that held.
    pub async fn teardown(&self, udid: &str) -> Result<()> {
        let rec = self.record(udid);
        let before = rec
            .as_ref()
            .map(|r| r.tuns_before.clone())
            .unwrap_or_default();
        let agent_uid = match &rec {
            Some(r) => Some(r.agent_uid),
            None => parse_uid(
                &self
                    .shell(
                        udid,
                        &format!(
                            "dumpsys package {} | grep -m1 userId=",
                            android_agent::PACKAGE
                        ),
                    )
                    .await
                    .unwrap_or_default(),
            ),
        };
        let req = self.req();
        let _ = self
            .shell(
                udid,
                &format!("am start-foreground-service -n {CONTROL} --es op stop --es req {req}"),
            )
            .await;
        if !self.wait_gone(udid, &before, agent_uid).await? {
            warn!(
                device = udid,
                "the agent's VPN outlived its stop; force-stopping the agent"
            );
            self.shell(udid, &format!("am force-stop {}", android_agent::PACKAGE))
                .await?;
            if !self.wait_gone(udid, &before, agent_uid).await? {
                bail!("the agent's VPN is still up after a force-stop");
            }
        }
        self.shell(
            udid,
            &format!("appops set {} ACTIVATE_VPN default", android_agent::PACKAGE),
        )
        .await?;
        let mode = parse_appop(
            &self
                .shell(
                    udid,
                    &format!("appops get {} ACTIVATE_VPN 2>&1", android_agent::PACKAGE),
                )
                .await?,
        );
        if mode.as_deref() == Some("allow") {
            bail!("the agent still holds VPN consent");
        }
        if self.records.lock().unwrap().remove(udid).is_some() {
            self.save()?;
        }
        Ok(())
    }

    /// Until no tun outside `before` and no VPN agent owned by the agent is left.
    async fn wait_gone(
        &self,
        udid: &str,
        before: &[String],
        agent_uid: Option<u32>,
    ) -> Result<bool> {
        let deadline = Instant::now() + GONE_TIMEOUT;
        loop {
            let (tuns, agents, _) = self.look(udid).await?;
            let tun_left = tuns.iter().any(|t| !before.contains(t));
            let agent_left = agents
                .iter()
                .any(|a| a.owner.is_some() && a.owner == agent_uid);
            // A tun that appeared but belongs to another app's VPN (started mid-lease) is not
            // ours: with an owner shown, only the agent's counts.
            let ours_left = agent_left
                || (tun_left
                    && agents
                        .iter()
                        .all(|a| a.owner.is_none() || a.owner == agent_uid));
            if !ours_left {
                return Ok(true);
            }
            if Instant::now() >= deadline {
                return Ok(false);
            }
            sleep(Duration::from_millis(100)).await;
        }
    }

    /// Whether the agent holds VPN consent now.
    async fn consent_left(&self, udid: &str) -> bool {
        let out = self
            .shell(
                udid,
                &format!("appops get {} ACTIVATE_VPN 2>&1", android_agent::PACKAGE),
            )
            .await
            .unwrap_or_default();
        parse_appop(&out).as_deref() == Some("allow")
    }

    /// At cleanup and when the session ends: tear down when a record says the VPN is ours, or
    /// the agent reports one live (a record lost with the Node's state). True if it did.
    pub async fn restore(&self, udid: &str) -> Result<bool> {
        let live = if self.record(udid).is_some() {
            true
        } else if !android(udid) {
            // An iPhone or a simulator: no agent to ask, and no adb call for it.
            false
        } else {
            // A record lost (or never written): the agent's own word, and its consent, which
            // must never be left at allow.
            self.status(udid).await.is_some_and(|s| s.live()) || self.consent_left(udid).await
        };
        if !live {
            return Ok(false);
        }
        self.teardown(udid)
            .await
            .context("stopping the agent's shaping VPN")?;
        Ok(true)
    }
}

/// The agent's refusal reasons as `not_applied.reason` codes; anything else is a failed probe.
fn reason_code(reason: &str) -> &'static str {
    match reason {
        "vpn_present" => "vpn_present",
        "no_consent" => "no_consent",
        "app_not_installed" => "app_not_installed",
        "agent_unavailable" => "agent_unavailable",
        "no_dns" => "no_dns",
        "no_network" => "no_network",
        "revoked" => "revoked",
        "system_app" => "system_app",
        _ => "probe_failed",
    }
}

fn refusal_message(reason: &str) -> String {
    match reason {
        "vpn_present" => {
            "another VPN is up on the phone; it is left alone and nothing is shaped".into()
        }
        "no_consent" => "the agent has no VPN consent; nothing is shaped".into(),
        "revoked" => "the VPN was revoked as it started".into(),
        "no_network" => "the phone has no validated network to shape (Wi-Fi and data off?)".into(),
        "no_dns" => "the phone's network names no DNS server".into(),
        "system_app" => {
            "the app runs as a system or shared uid, which the VPN would take whole; nothing is shaped"
                .into()
        }
        "" => "the agent did not confirm the VPN".into(),
        other => format!("the agent refused: {other}"),
    }
}

#[cfg(test)]
pub(crate) mod tests;
