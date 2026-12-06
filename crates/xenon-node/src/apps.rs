//! App commands from the Hub's app library (XEN-111): `app.install`, `app.uninstall`,
//! `app.launch`, `app.terminate`, all for the lease a device is currently under.
//!
//! Install fetches the binary from a short-lived signed URL (a bearer secret: never logged, and
//! stripped from every error), checks its size and SHA-256 while it streams to a private temporary
//! file, installs it with adb or ideviceinstaller and always deletes the file. On an iOS
//! simulator the binary is a zipped `.app` built for it: checked, unpacked and installed with
//! `simctl install` (sim_install.rs, XEN-188); an IPA is refused there with `wrong_target`.
//!
//! Every app command and every cleanup takes the device's [`DeviceLocks`] lock, and app commands
//! check the lease again once they hold it. So an install still running when its lease ends
//! finishes before cleanup lists the device's apps (and is removed by it), and one that was waiting
//! never starts after cleanup.

use crate::cleanup::is_kept;
use crate::ios_instruments::{Instruments, InstrumentsError, IosInstruments};
use crate::leases::LeaseBook;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::AsyncWriteExt;
use tokio::process::Command as Process;
use tokio::sync::OwnedMutexGuard;
use tokio::time::timeout;
use tracing::{info, warn};
use xenon_proto::{Command, CommandResult, CommandType, Platform};

/// Largest app the Node downloads; the Hub's own limit is lower by default (2 GiB).
const MAX_APP_BYTES: u64 = 4 * 1024 * 1024 * 1024;
/// `adb install` waits for the phone's package manager; a large app takes minutes.
const INSTALL_TIMEOUT: Duration = Duration::from_secs(600);
const STEP_TIMEOUT: Duration = Duration::from_secs(30);
const UNINSTALL_TIMEOUT: Duration = Duration::from_secs(60);

/// One async lock per device, shared by app commands, the grant's baseline listing and cleanup.
#[derive(Default)]
pub struct DeviceLocks {
    locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
}

impl DeviceLocks {
    pub async fn lock(&self, udid: &str) -> OwnedMutexGuard<()> {
        let lock = self
            .locks
            .lock()
            .unwrap()
            .entry(udid.to_string())
            .or_default()
            .clone();
        lock.lock_owned().await
    }
}

/// An Android package name (`com.example.app`) or an iOS bundle id (`com.example.App-1`). The
/// id reaches `adb shell`, so only these characters ever pass.
pub fn valid_package_id(platform: Platform, id: &str) -> bool {
    if id.is_empty() || id.len() > 255 {
        return false;
    }
    match platform {
        Platform::Android => {
            let parts: Vec<&str> = id.split('.').collect();
            parts.len() >= 2
                && parts.iter().all(|p| {
                    p.chars().next().is_some_and(|c| c.is_ascii_alphabetic())
                        && p.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
                })
        }
        Platform::Ios => {
            !id.starts_with(['.', '-'])
                && !id.contains("..")
                && id
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-')
        }
    }
}

fn is_sha256(s: &str) -> bool {
    s.len() == 64 && s.chars().all(|c| c.is_ascii_hexdigit())
}

/// Why an app command, or a session's app fetch, failed: its error code and a message that
/// never holds the signed URL or a local path.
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

/// Run a tool; stdout and stderr together, since adb reports some failures on stdout.
async fn tool(program: &str, args: &[&str], limit: Duration) -> Result<(bool, String), Failure> {
    let output = timeout(
        limit,
        Process::new(program)
            .args(args)
            .stdin(Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(|_| {
        fail(
            "tool_timeout",
            format!("{program} did not finish in {} s", limit.as_secs()),
        )
    })?
    .map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => fail("tool_missing", format!("{program} is not installed")),
        _ => fail("tool_failed", format!("running {program}: {e}")),
    })?;
    let mut text = String::from_utf8_lossy(&output.stdout).into_owned();
    text.push_str(&String::from_utf8_lossy(&output.stderr));
    Ok((output.status.success(), text.trim().to_string()))
}

/// Deletes the downloaded app however the command ends.
pub struct TempFile(PathBuf);

impl TempFile {
    pub fn new(path: PathBuf) -> TempFile {
        TempFile(path)
    }

    pub fn path(&self) -> &Path {
        &self.0
    }
}

/// [`download`] for cleanup's reinstall (reinstall.rs): the same size and SHA-256 checks, the
/// failure as a message that never holds the URL.
pub(crate) async fn fetch_verified(
    client: &reqwest::Client,
    url: &str,
    size: u64,
    sha256: &str,
    dest: &Path,
) -> Result<(), String> {
    if size == 0 || size > MAX_APP_BYTES {
        return Err("the build's size is missing or too large".into());
    }
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return Err("the download is not an http(s) URL".into());
    }
    download(client, url, size, sha256, dest)
        .await
        .map_err(|f| format!("{}: {}", f.code, f.message))
}

impl Drop for TempFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// The capability (in `supported_commands` and per device) of a Node that fetches a library
/// build named in `automation.start`'s `app` for Appium (docs/adr/0060).
pub const SESSION_APP: &str = "automation.app";

/// A build fetched for one Appium session; its files go when this is dropped.
pub struct SessionApp {
    /// What Appium installs: the `.apk` or `.ipa`, or the unpacked `.app` on a simulator.
    path: PathBuf,
    /// The simulator build's unpacked tree.
    _unpacked: Option<crate::sim_install::TempDir>,
    _file: TempFile,
}

impl SessionApp {
    /// The `.apk` or `.ipa`, or the unpacked `.app` on a simulator.
    pub fn path(&self) -> &Path {
        &self.path
    }
}

/// A downloaded build's file name, from the command id's hash: never a name the Hub or a user
/// chose.
fn file_stem(command_id: &str) -> String {
    Sha256::digest(command_id.as_bytes())
        .iter()
        .take(12)
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// What `app.install` needs from its params.
#[derive(Debug)]
struct InstallSpec {
    package_id: String,
    platform: Platform,
    size: u64,
    sha256: String,
    url: String,
}

fn install_spec(params: &Map<String, Value>) -> Result<InstallSpec, Failure> {
    let text = |key: &str| params.get(key).and_then(|v| v.as_str()).map(String::from);
    let platform = match text("platform").as_deref() {
        Some("android") => Platform::Android,
        Some("ios") => Platform::Ios,
        _ => return Err(fail("invalid_params", "platform must be android or ios")),
    };
    let package_id = text("package_id").unwrap_or_default();
    if !valid_package_id(platform, &package_id) {
        return Err(fail(
            "invalid_params",
            "package_id is not a package or bundle id",
        ));
    }
    let size = params
        .get("size_bytes")
        .and_then(|v| v.as_u64())
        .filter(|s| *s > 0 && *s <= MAX_APP_BYTES)
        .ok_or_else(|| fail("invalid_params", "size_bytes is missing or too large"))?;
    let sha256 = text("sha256")
        .filter(|s| is_sha256(s))
        .ok_or_else(|| fail("invalid_params", "sha256 must be 64 hex characters"))?
        .to_ascii_lowercase();
    let url = params
        .get("download")
        .and_then(|d| d.get("url"))
        .and_then(|u| u.as_str())
        .filter(|u| u.starts_with("https://") || u.starts_with("http://"))
        .ok_or_else(|| fail("invalid_params", "download.url is missing"))?
        .to_string();
    Ok(InstallSpec {
        package_id,
        platform,
        size,
        sha256,
        url,
    })
}

/// Stream `url` into `dest`, refusing more than `size` bytes, and check size and SHA-256.
async fn download(
    client: &reqwest::Client,
    url: &str,
    size: u64,
    sha256: &str,
    dest: &Path,
) -> Result<(), Failure> {
    // Never the URL in a message: it is a bearer secret until it expires.
    let mut response = client
        .get(url)
        .send()
        .await
        .map_err(|e| fail("download_failed", e.without_url().to_string()))?;
    if !response.status().is_success() {
        return Err(fail(
            "download_failed",
            format!("object store answered {}", response.status().as_u16()),
        ));
    }
    let mut options = tokio::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    options.mode(0o600);
    // No path in the message: a session's fetch failure reaches the test.
    let mut file = options.open(dest).await.map_err(|e| {
        fail(
            "download_failed",
            format!("cannot create the app's file: {e}"),
        )
    })?;
    let mut hasher = Sha256::new();
    let mut received = 0u64;
    // Room for a slow downlink: two minutes plus 256 KiB/s.
    let limit = Duration::from_secs(120 + size / (256 * 1024));
    let copied = timeout(limit, async {
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|e| fail("download_failed", e.without_url().to_string()))?
        {
            received += chunk.len() as u64;
            if received > size {
                return Err(fail(
                    "checksum_mismatch",
                    "the download is larger than declared",
                ));
            }
            hasher.update(&chunk);
            file.write_all(&chunk)
                .await
                .map_err(|e| fail("download_failed", format!("writing the app: {e}")))?;
        }
        file.flush()
            .await
            .map_err(|e| fail("download_failed", format!("writing the app: {e}")))
    })
    .await
    .map_err(|_| fail("download_failed", "the download did not finish in time"))?;
    copied?;
    if received != size {
        return Err(fail(
            "checksum_mismatch",
            format!("downloaded {received} bytes, expected {size}"),
        ));
    }
    let digest: String = hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    if digest != sha256 {
        return Err(fail(
            "checksum_mismatch",
            "the download's SHA-256 differs from the app's",
        ));
    }
    Ok(())
}

pub struct Apps {
    adb: String,
    ideviceinstaller: String,
    keep: Vec<String>,
    dir: PathBuf,
    client: reqwest::Client,
    book: Arc<Mutex<LeaseBook>>,
    locks: Arc<DeviceLocks>,
    instruments: Arc<dyn Instruments>,
    /// The apps a device had at its grant (cleanup's baseline), when known.
    baseline: Option<Baseline>,
    /// `XENON_SIMULATOR_APP_INSTALL=1`: library builds may be installed on simulators.
    simulator_installs: bool,
}

/// Looks up a device's baseline: the apps cleanup keeps.
pub type Baseline = Arc<dyn Fn(&str) -> Option<std::collections::BTreeSet<String>> + Send + Sync>;

/// An instruments failure as an app command's answer.
fn instruments_failure(e: InstrumentsError, failed: &'static str) -> Failure {
    match e {
        InstrumentsError::Unavailable(m) => fail("device_unreachable", m),
        InstrumentsError::NotLaunched(m) => fail("not_launchable", m),
        InstrumentsError::Failed(m) => fail(failed, m),
    }
}

impl Apps {
    pub fn new(
        adb: String,
        ideviceinstaller: String,
        keep: Vec<String>,
        dir: PathBuf,
        book: Arc<Mutex<LeaseBook>>,
        locks: Arc<DeviceLocks>,
    ) -> anyhow::Result<Self> {
        let client = reqwest::Client::builder()
            // A redirect would leave the signed request for somewhere else.
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(10))
            .read_timeout(Duration::from_secs(60))
            .build()
            .map_err(|e| anyhow::anyhow!(e.without_url().to_string()))?;
        // A relative `XENON_NODE_STATE` puts this beside the working directory, but a session's
        // build path is told to Appium and to the Hub, which accept only an absolute one.
        let dir = std::path::absolute(&dir).unwrap_or(dir);
        Ok(Apps {
            adb,
            ideviceinstaller,
            keep,
            dir,
            client,
            book,
            locks,
            instruments: Arc::new(IosInstruments),
            baseline: None,
            simulator_installs: false,
        })
    }

    /// Stand in for the iPhone's instruments services (tests).
    pub fn with_instruments(mut self, instruments: Arc<dyn Instruments>) -> Self {
        self.instruments = instruments;
        self
    }

    /// Where a simulator's baseline is read, so an install never replaces an app that was there
    /// before the lease.
    pub fn with_baseline(mut self, baseline: Baseline) -> Self {
        self.baseline = Some(baseline);
        self
    }

    /// Whether library builds may be installed on simulators (`XENON_SIMULATOR_APP_INSTALL=1`,
    /// docs/adr/0039): an installed simulator app runs as the Node's macOS user.
    pub fn with_simulator_installs(mut self, on: bool) -> Self {
        self.simulator_installs = on;
        self
    }

    /// Carry out an app command for a device on `platform` (None: not attached).
    pub async fn run(&self, command: &Command, platform: Option<Platform>) -> CommandResult {
        let id = &command.command_id;
        let udid = &command.device_udid;
        let Some(platform) = platform else {
            return CommandResult::error(id, "device_unreachable", "the device is not attached");
        };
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
        let outcome = match command.command_type {
            CommandType::AppInstall => self.install(command, platform).await,
            CommandType::AppUninstall => self.uninstall(command, platform).await,
            CommandType::AppLaunch => self.launch(command, platform).await,
            CommandType::AppTerminate => self.terminate(command, platform).await,
            other => Err(fail(
                "internal_error",
                format!("{} is not an app command", other.wire_name()),
            )),
        };
        match outcome {
            Ok(result) => {
                info!(
                    device = udid,
                    command = command.command_type.wire_name(),
                    "app command done"
                );
                CommandResult::ok(id, result)
            }
            Err(f) => {
                warn!(
                    device = udid,
                    command = command.command_type.wire_name(),
                    code = f.code,
                    error = f.message,
                    "app command failed"
                );
                CommandResult::error(id, f.code, f.message)
            }
        }
    }

    fn package_id(&self, command: &Command, platform: Platform) -> Result<String, Failure> {
        let id = command
            .params
            .get("package_id")
            .and_then(|v| v.as_str())
            .unwrap_or_default();
        if valid_package_id(platform, id) {
            Ok(id.to_string())
        } else {
            Err(fail(
                "invalid_params",
                "package_id is not a package or bundle id",
            ))
        }
    }

    /// What `app.install` and a session's app both refuse before anything is downloaded.
    fn refuse_build(
        &self,
        spec: &InstallSpec,
        udid: &str,
        platform: Platform,
    ) -> Result<(), Failure> {
        if spec.platform != platform {
            return Err(fail("platform_mismatch", "the app is for another platform"));
        }
        // The farm's own apps (its runners) are never replaced from the library: cleanup would
        // leave them on the device for every later lease. Only the built-in ids: a person's
        // XENON_CLEANUP_KEEP (even `*`) says what cleanup spares, not what may be installed.
        if is_kept(&spec.package_id, &[]) {
            return Err(fail(
                "protected_app",
                format!("{} belongs to the farm", spec.package_id),
            ));
        }
        if crate::simulator::is_simulator(udid) {
            if !self.simulator_installs {
                return Err(fail(
                    "unsupported",
                    "this Node does not install apps on simulators (XENON_SIMULATOR_APP_INSTALL)",
                ));
            }
            // Replacing an app that was there before the lease would leave the session's build
            // behind: cleanup keeps what the baseline lists.
            let baseline = self.baseline.as_ref().and_then(|b| b(udid));
            let Some(baseline) = baseline else {
                // Without it cleanup cannot tell this install from an app that was there, and
                // would keep it.
                return Err(fail(
                    "baseline_unknown",
                    "the simulator's apps at the grant are not recorded yet; try again",
                ));
            };
            if baseline.contains(&spec.package_id) {
                return Err(fail(
                    "baseline_app",
                    format!(
                        "{} was on the simulator before this lease; remove it there first",
                        spec.package_id
                    ),
                ));
            }
        }
        Ok(())
    }

    /// Where builds fetched for Appium sessions are kept while their session runs.
    fn session_dir(&self) -> PathBuf {
        self.dir.join("session-apps")
    }

    /// Fetch the library build an `automation.start` names in `app`, for Appium to install
    /// from a local file (docs/adr/0060). The same refusals and checked download as
    /// `app.install`, through the same no-redirect client, bounded by `deadline`. Nothing is
    /// installed here: Appium does that. The device is not locked: nothing here touches it.
    pub async fn fetch_for_session(
        &self,
        command: &Command,
        platform: Platform,
        deadline: Duration,
    ) -> Result<Option<SessionApp>, Failure> {
        let app = match command.params.get("app") {
            None | Some(Value::Null) => return Ok(None),
            Some(Value::Object(app)) => app,
            Some(_) => return Err(fail("invalid_params", "app must be an object")),
        };
        let spec = install_spec(app)?;
        let udid = command.device_udid.as_str();
        self.refuse_build(&spec, udid, platform)?;
        let dir = self.session_dir();
        let mut builder = std::fs::DirBuilder::new();
        builder.recursive(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        let created = builder.create(&dir).and_then(|()| {
            // An existing directory keeps its mode; this one is private whatever it was.
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700))?;
            }
            Ok(())
        });
        created.map_err(|e| {
            fail(
                "download_failed",
                format!("cannot create the Node's app directory: {e}"),
            )
        })?;
        let simulator = crate::simulator::is_simulator(udid);
        let extension = match platform {
            Platform::Android => "apk",
            Platform::Ios if simulator => "zip",
            Platform::Ios => "ipa",
        };
        let name = file_stem(&command.command_id);
        let path = dir.join(format!("{name}.{extension}"));
        let _ = std::fs::remove_file(&path);
        // Owned before the download creates the file: a timeout, a cancelled start or a failed
        // check all drop it, and the file with it.
        let file = TempFile(path);
        let fetched = timeout(deadline, async {
            // app.install's own codes (`download_failed`, `checksum_mismatch`), as the spec
            // asks of a session's fetch.
            download(&self.client, &spec.url, spec.size, &spec.sha256, &file.0).await?;
            if !simulator {
                return Ok(None);
            }
            // Appium never unpacks the zip itself: the Node checks every entry and answers the
            // `.app` it wrote.
            let unpacked = crate::sim_install::TempDir::create(dir.join(format!("{name}.d")))
                .map_err(|e| fail("install_failed", format!("cannot unpack the app: {e}")))?;
            let app = crate::sim_install::unpack(
                &file.0,
                unpacked.path(),
                crate::sim_install::MAX_UNPACKED_BYTES,
                &spec.package_id,
            )
            .await
            .map_err(|r| fail(r.code, r.message))?;
            Ok(Some((unpacked, app)))
        })
        .await
        .map_err(|_| fail("download_failed", "the build did not arrive in time"))??;
        info!(
            device = udid,
            package = spec.package_id,
            bytes = spec.size,
            "library app fetched for an Appium session"
        );
        Ok(Some(match fetched {
            Some((unpacked, app)) => SessionApp {
                path: app,
                _unpacked: Some(unpacked),
                _file: file,
            },
            None => SessionApp {
                path: file.0.clone(),
                _unpacked: None,
                _file: file,
            },
        }))
    }

    /// At Node start: remove the builds a Node that stopped mid-session left behind.
    pub fn clear_session_apps(&self) {
        let Ok(listing) = std::fs::read_dir(self.session_dir()) else {
            return;
        };
        let mut left = 0usize;
        for item in listing.flatten() {
            let path = item.path();
            let removed = match std::fs::symlink_metadata(&path) {
                Ok(meta) if meta.file_type().is_dir() => std::fs::remove_dir_all(&path),
                _ => std::fs::remove_file(&path),
            };
            if removed.is_err() {
                left += 1;
            }
        }
        if left > 0 {
            warn!(left, "cannot remove builds an earlier session left behind");
        }
    }

    async fn install(
        &self,
        command: &Command,
        platform: Platform,
    ) -> Result<Map<String, Value>, Failure> {
        let spec = install_spec(&command.params)?;
        self.refuse_build(&spec, &command.device_udid, platform)?;
        std::fs::create_dir_all(&self.dir).map_err(|e| {
            fail(
                "download_failed",
                format!("cannot create {}: {e}", self.dir.display()),
            )
        })?;
        let simulator = crate::simulator::is_simulator(&command.device_udid);
        if simulator {
            // simctl installs only on a booted simulator.
            crate::simulator::boot(&command.device_udid)
                .await
                .map_err(|e| fail("device_unreachable", format!("{e:#}")))?;
        }
        let extension = match platform {
            Platform::Android => "apk",
            Platform::Ios if simulator => "zip",
            Platform::Ios => "ipa",
        };
        let name = file_stem(&command.command_id);
        let path = self.dir.join(format!("{name}.{extension}"));
        let _ = std::fs::remove_file(&path);
        let file = TempFile(path);
        download(&self.client, &spec.url, spec.size, &spec.sha256, &file.0).await?;
        let path = file.0.display().to_string();
        let udid = command.device_udid.as_str();
        if simulator {
            let unpacked = crate::sim_install::TempDir::create(self.dir.join(format!("{name}.d")))
                .map_err(|e| fail("install_failed", format!("cannot unpack the app: {e}")))?;
            install_on_simulator(udid, &file.0, unpacked.path(), &spec.package_id).await?;
            return Ok(object(json!({ "package_id": spec.package_id })));
        }
        match platform {
            Platform::Android => {
                let (_, out) = tool(
                    &self.adb,
                    &["-s", udid, "install", "-r", &path],
                    INSTALL_TIMEOUT,
                )
                .await?;
                if !out.lines().any(|l| l.trim() == "Success") {
                    return Err(fail("install_failed", last_line(&out)));
                }
            }
            Platform::Ios => {
                let (ok, out) = tool(
                    &self.ideviceinstaller,
                    &["-u", udid, "install", &path],
                    INSTALL_TIMEOUT,
                )
                .await?;
                let (ok, out) = if !ok && looks_like_usage(&out) {
                    // ideviceinstaller before 1.1.2 knows only the flag form.
                    tool(
                        &self.ideviceinstaller,
                        &["-u", udid, "-i", &path],
                        INSTALL_TIMEOUT,
                    )
                    .await?
                } else {
                    (ok, out)
                };
                if !ok || out.contains("ERROR") {
                    return Err(fail("install_failed", last_line(&out)));
                }
            }
        }
        Ok(object(json!({ "package_id": spec.package_id })))
    }

    async fn uninstall(
        &self,
        command: &Command,
        platform: Platform,
    ) -> Result<Map<String, Value>, Failure> {
        let package = self.package_id(command, platform)?;
        if is_kept(&package, &self.keep) {
            return Err(fail(
                "protected_app",
                format!("{package} belongs to the farm"),
            ));
        }
        let udid = command.device_udid.as_str();
        if crate::simulator::is_simulator(udid) {
            let installed = simulator_ready(udid).await?;
            let removed = installed.contains(&package);
            if removed {
                crate::simulator::uninstall(udid, &package)
                    .await
                    .map_err(|e| fail("uninstall_failed", format!("{e:#}")))?;
            }
            return Ok(object(
                json!({ "package_id": package, "uninstalled": removed }),
            ));
        }
        let removed = match platform {
            Platform::Android => {
                if !self.android_installed(udid, &package).await? {
                    false
                } else {
                    let (_, out) = tool(
                        &self.adb,
                        &["-s", udid, "uninstall", &package],
                        UNINSTALL_TIMEOUT,
                    )
                    .await?;
                    if !out.lines().any(|l| l.trim() == "Success") {
                        return Err(fail("uninstall_failed", last_line(&out)));
                    }
                    true
                }
            }
            Platform::Ios => {
                let (ok, out) = tool(
                    &self.ideviceinstaller,
                    &["-u", udid, "uninstall", &package],
                    UNINSTALL_TIMEOUT,
                )
                .await?;
                let (ok, out) = if !ok && looks_like_usage(&out) {
                    tool(
                        &self.ideviceinstaller,
                        &["-u", udid, "-U", &package],
                        UNINSTALL_TIMEOUT,
                    )
                    .await?
                } else {
                    (ok, out)
                };
                if !ok || out.contains("ERROR") {
                    return Err(fail("uninstall_failed", last_line(&out)));
                }
                true
            }
        };
        Ok(object(
            json!({ "package_id": package, "uninstalled": removed }),
        ))
    }

    async fn launch(
        &self,
        command: &Command,
        platform: Platform,
    ) -> Result<Map<String, Value>, Failure> {
        let package = self.package_id(command, platform)?;
        let udid = command.device_udid.as_str();
        if crate::simulator::is_simulator(udid) {
            let installed = simulator_ready(udid).await?;
            // System apps (Settings, Safari) launch too; only an unknown user app is refused.
            if !installed.contains(&package) && !package.starts_with("com.apple.") {
                return Err(fail("not_installed", format!("{package} is not installed")));
            }
            crate::simulator::launch(udid, &package)
                .await
                .map_err(|e| fail("launch_failed", format!("{e:#}")))?;
            return Ok(object(json!({ "package_id": package })));
        }
        match platform {
            Platform::Android => {
                if !self.android_installed(udid, &package).await? {
                    return Err(fail("not_installed", format!("{package} is not installed")));
                }
                let (_, out) = tool(
                    &self.adb,
                    &[
                        "-s",
                        udid,
                        "shell",
                        "monkey",
                        "-p",
                        &package,
                        "-c",
                        "android.intent.category.LAUNCHER",
                        "1",
                    ],
                    STEP_TIMEOUT,
                )
                .await?;
                if !out.contains("Events injected: 1") {
                    return Err(fail(
                        "not_launchable",
                        format!("{package} has no launcher activity"),
                    ));
                }
                Ok(object(json!({ "package_id": package })))
            }
            // Through the instruments services, not devicectl, which drops the capture device
            // (ADR-0006), nor idevicedebug, which stopped working with iOS 17 (docs/adr/0019).
            Platform::Ios => {
                self.instruments
                    .launch(udid, &package)
                    .await
                    .map_err(|e| instruments_failure(e, "launch_failed"))?;
                Ok(object(json!({ "package_id": package })))
            }
        }
    }

    async fn terminate(
        &self,
        command: &Command,
        platform: Platform,
    ) -> Result<Map<String, Value>, Failure> {
        let package = self.package_id(command, platform)?;
        let udid = command.device_udid.as_str();
        if crate::simulator::is_simulator(udid) {
            simulator_ready(udid).await?;
            crate::simulator::terminate(udid, &package)
                .await
                .map_err(|e| fail("terminate_failed", format!("{e:#}")))?;
            return Ok(object(json!({ "package_id": package })));
        }
        match platform {
            Platform::Android => {
                let (ok, out) = tool(
                    &self.adb,
                    &["-s", udid, "shell", "am", "force-stop", &package],
                    STEP_TIMEOUT,
                )
                .await?;
                if !ok {
                    return Err(fail("terminate_failed", last_line(&out)));
                }
                Ok(object(json!({ "package_id": package })))
            }
            // Like `am force-stop`, stopping an app that is not running succeeds.
            Platform::Ios => {
                self.instruments
                    .terminate(udid, &package)
                    .await
                    .map_err(|e| instruments_failure(e, "terminate_failed"))?;
                Ok(object(json!({ "package_id": package })))
            }
        }
    }

    async fn android_installed(&self, udid: &str, package: &str) -> Result<bool, Failure> {
        let (_, out) = tool(
            &self.adb,
            &["-s", udid, "shell", "pm", "path", package],
            STEP_TIMEOUT,
        )
        .await?;
        Ok(out.lines().any(|l| l.starts_with("package:")))
    }
}

fn looks_like_usage(out: &str) -> bool {
    out.contains("Usage") || out.contains("unrecognized") || out.contains("ERROR: Unknown")
}

fn last_line(out: &str) -> String {
    let line = out
        .lines()
        .rev()
        .find(|l| !l.trim().is_empty())
        .unwrap_or("no output");
    line.chars().take(300).collect()
}

/// Install the downloaded, verified archive `zip` on the booted simulator `udid`: check it,
/// unpack it into `dest`, check what was written and the bundle, then `simctl install`
/// (sim_install.rs). An IPA is refused `wrong_target`.
async fn install_on_simulator(
    udid: &str,
    zip: &Path,
    dest: &Path,
    package_id: &str,
) -> Result<(), Failure> {
    use crate::sim_install::{unpack, Refusal, MAX_UNPACKED_BYTES};
    let refused = |r: Refusal| fail(r.code, r.message);
    // Unpacked in-process and the bundle checked, off the runtime (sim_install.rs).
    let app = unpack(zip, dest, MAX_UNPACKED_BYTES, package_id)
        .await
        .map_err(refused)?;
    let app = app.to_string_lossy().to_string();
    crate::simulator::simctl(&["install", udid, &app], INSTALL_TIMEOUT)
        .await
        .map_err(|e| fail("install_failed", format!("{e:#}")))?;
    Ok(())
}

/// A simulator booted (app commands need it running), with its user apps.
async fn simulator_ready(udid: &str) -> Result<std::collections::BTreeSet<String>, Failure> {
    crate::simulator::boot(udid)
        .await
        .map_err(|e| fail("device_unreachable", format!("{e:#}")))?;
    crate::simulator::user_apps(udid)
        .await
        .map_err(|e| fail("device_unreachable", format!("{e:#}")))
}

fn object(value: Value) -> Map<String, Value> {
    match value {
        Value::Object(map) => map,
        _ => Map::new(),
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use tokio::io::AsyncReadExt;
    use tokio::net::TcpListener;

    #[test]
    fn accepts_only_package_and_bundle_ids() {
        assert!(valid_package_id(Platform::Android, "com.example.shop"));
        assert!(valid_package_id(Platform::Android, "com.example.shop_2"));
        assert!(!valid_package_id(Platform::Android, "shop"));
        assert!(!valid_package_id(Platform::Android, "com.example;reboot"));
        assert!(!valid_package_id(Platform::Android, "com.1example.shop"));
        assert!(!valid_package_id(Platform::Android, "com..shop"));
        assert!(!valid_package_id(Platform::Android, "com.ex ample"));
        assert!(valid_package_id(Platform::Ios, "com.example.Shop-Beta"));
        assert!(!valid_package_id(Platform::Ios, "-rf"));
        assert!(!valid_package_id(Platform::Ios, "com.example/../x"));
        assert!(!valid_package_id(Platform::Ios, "com.example.$(id)"));
        assert!(!valid_package_id(Platform::Ios, ""));
    }

    /// Serves `body` once over plain HTTP; returns the URL.
    pub(crate) async fn serve_once(body: Vec<u8>, status: u16) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            if let Ok((mut socket, _)) = listener.accept().await {
                let mut buf = [0u8; 4096];
                let _ = socket.read(&mut buf).await;
                let head = format!(
                    "HTTP/1.1 {status} X\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = socket.write_all(head.as_bytes()).await;
                let _ = socket.write_all(&body).await;
            }
        });
        format!("http://127.0.0.1:{port}/orgs/o/artifacts/a?X-Amz-Signature=secret-signature")
    }

    /// A fake adb that logs its calls and answers like a phone.
    #[cfg(unix)]
    fn fake_adb(dir: &Path) -> PathBuf {
        let log = dir.join("calls.log");
        let script = format!(
            r#"#!/bin/sh
echo "$@" >> "{log}"
case "$*" in
  *" install -r "*) [ -f "${{5}}" ] && echo Success || echo "Failure [no file]" ;;
  *"pm path com.example.shop"*) echo package:/data/app/base.apk ;;
  *"pm path"*) ;;
  *"uninstall com.example.shop"*) echo Success ;;
  *"monkey -p com.example.shop"*) echo "Events injected: 1" ;;
  *"force-stop"*) ;;
esac
"#,
            log = log.display()
        );
        let path = dir.join("adb");
        crate::test_support::write_script(&path, &script);
        path
    }

    pub(crate) fn sha(bytes: &[u8]) -> String {
        Sha256::digest(bytes)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect()
    }

    fn command(kind: CommandType, token: u64, params: Value) -> Command {
        Command {
            command_id: format!("{}:1", kind.wire_name()),
            command_type: kind,
            device_udid: "SER".into(),
            fencing_token: token.to_string(),
            deadline: "2999-01-01T00:00:00Z".into(),
            params: object(params),
        }
    }

    /// A book where SER is under the lease with token 7.
    fn granted() -> Arc<Mutex<LeaseBook>> {
        let mut book = LeaseBook::default();
        book.apply(&command(
            CommandType::LeaseGrant,
            7,
            json!({"lease_id": "l7"}),
        ));
        Arc::new(Mutex::new(book))
    }

    struct Setup {
        _dir: tempfile::TempDir,
        apps: Apps,
        calls: PathBuf,
        downloads: PathBuf,
    }

    #[cfg(unix)]
    fn setup(book: Arc<Mutex<LeaseBook>>, locks: Arc<DeviceLocks>) -> Setup {
        let dir = tempfile::tempdir().unwrap();
        let adb = fake_adb(dir.path());
        let downloads = dir.path().join("apps");
        let apps = Apps::new(
            adb.display().to_string(),
            "/nonexistent/ideviceinstaller".into(),
            Vec::new(),
            downloads.clone(),
            book,
            locks,
        )
        .unwrap();
        Setup {
            calls: dir.path().join("calls.log"),
            _dir: dir,
            apps,
            downloads,
        }
    }

    pub(crate) fn install_params(url: &str, body: &[u8], sha256: &str) -> Value {
        json!({
            "app_id": "app-1",
            "platform": "android",
            "package_id": "com.example.shop",
            "size_bytes": body.len(),
            "sha256": sha256,
            "download": { "url": url, "expires_at": "2999-01-01T00:00:00Z" },
        })
    }

    pub(crate) fn leftovers(dir: &Path) -> usize {
        std::fs::read_dir(dir).map(|d| d.count()).unwrap_or(0)
    }

    #[test]
    fn a_relative_state_path_still_gives_appium_an_absolute_build_path() {
        // XENON_NODE_STATE=node.json puts the apps beside it, relative to the working directory;
        // the Hub accepts only an absolute path from the Node.
        let apps = Apps::new(
            "adb".into(),
            "/nonexistent/ideviceinstaller".into(),
            Vec::new(),
            PathBuf::from("node.apps"),
            granted(),
            Arc::default(),
        )
        .unwrap();
        let dir = apps.session_dir();
        assert!(dir.is_absolute(), "{}", dir.display());
        assert!(dir.ends_with("node.apps/session-apps"), "{}", dir.display());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn installs_a_verified_download_and_deletes_it() {
        let s = setup(granted(), Arc::default());
        let body = b"PK\x03\x04 pretend apk".to_vec();
        let url = serve_once(body.clone(), 200).await;
        let install = command(
            CommandType::AppInstall,
            7,
            install_params(&url, &body, &sha(&body)),
        );
        let result = s.apps.run(&install, Some(Platform::Android)).await;
        assert_eq!(result.status, xenon_proto::CommandStatus::Ok, "{result:?}");
        assert_eq!(result.result.unwrap()["package_id"], "com.example.shop");
        let calls = std::fs::read_to_string(&s.calls).unwrap();
        assert!(calls.contains("-s SER install -r "), "{calls}");
        assert_eq!(leftovers(&s.downloads), 0, "the download is deleted");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn refuses_a_download_whose_checksum_differs_without_installing() {
        let s = setup(granted(), Arc::default());
        let body = b"tampered".to_vec();
        let url = serve_once(body.clone(), 200).await;
        let install = command(
            CommandType::AppInstall,
            7,
            install_params(&url, &body, &sha(b"original")),
        );
        let result = s.apps.run(&install, Some(Platform::Android)).await;
        let error = result.error.unwrap();
        assert_eq!(error.code, "checksum_mismatch");
        assert!(!std::fs::read_to_string(&s.calls)
            .unwrap_or_default()
            .contains("install"));
        assert_eq!(leftovers(&s.downloads), 0);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn never_puts_the_signed_url_in_an_error() {
        let s = setup(granted(), Arc::default());
        let url = serve_once(b"denied".to_vec(), 403).await;
        let install = command(
            CommandType::AppInstall,
            7,
            install_params(&url, b"x", &sha(b"x")),
        );
        let error = s
            .apps
            .run(&install, Some(Platform::Android))
            .await
            .error
            .unwrap();
        assert_eq!(error.code, "download_failed");
        assert!(
            !error.message.contains("secret-signature"),
            "{}",
            error.message
        );
        // And a connection error, where reqwest would name the URL.
        let gone = "http://127.0.0.1:9/x?X-Amz-Signature=secret-signature";
        let install = command(
            CommandType::AppInstall,
            7,
            install_params(gone, b"x", &sha(b"x")),
        );
        let error = s
            .apps
            .run(&install, Some(Platform::Android))
            .await
            .error
            .unwrap();
        assert!(
            !error.message.contains("secret-signature"),
            "{}",
            error.message
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn refuses_a_command_once_the_lease_has_ended() {
        let book = granted();
        let s = setup(book.clone(), Arc::default());
        // Cleanup after the lease clears it; an app command that was waiting must not run.
        book.lock()
            .unwrap()
            .apply(&command(CommandType::DeviceCleanup, 7, json!({})));
        let launch = command(
            CommandType::AppLaunch,
            7,
            json!({"package_id": "com.example.shop"}),
        );
        let error = s
            .apps
            .run(&launch, Some(Platform::Android))
            .await
            .error
            .unwrap();
        assert_eq!(error.code, "lease_not_current");
        assert!(!s.calls.exists(), "adb was not called");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn waits_for_the_device_lock_held_by_cleanup_and_then_sees_the_lease_gone() {
        let book = granted();
        let locks: Arc<DeviceLocks> = Arc::default();
        let s = setup(book.clone(), locks.clone());
        let cleanup = locks.lock("SER").await;
        let launch = command(
            CommandType::AppLaunch,
            7,
            json!({"package_id": "com.example.shop"}),
        );
        let pending = s.apps.run(&launch, Some(Platform::Android));
        tokio::pin!(pending);
        // Still waiting while cleanup holds the device.
        assert!(timeout(Duration::from_millis(100), &mut pending)
            .await
            .is_err());
        book.lock()
            .unwrap()
            .apply(&command(CommandType::DeviceCleanup, 8, json!({})));
        drop(cleanup);
        let error = pending.await.error.unwrap();
        assert_eq!(error.code, "lease_not_current");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn uninstalls_launches_and_terminates_on_android() {
        let s = setup(granted(), Arc::default());
        let p = json!({"package_id": "com.example.shop"});
        for kind in [
            CommandType::AppLaunch,
            CommandType::AppTerminate,
            CommandType::AppUninstall,
        ] {
            let result = s
                .apps
                .run(&command(kind, 7, p.clone()), Some(Platform::Android))
                .await;
            assert_eq!(
                result.status,
                xenon_proto::CommandStatus::Ok,
                "{kind:?}: {result:?}"
            );
        }
        let calls = std::fs::read_to_string(&s.calls).unwrap();
        assert!(calls
            .contains("shell monkey -p com.example.shop -c android.intent.category.LAUNCHER 1"));
        assert!(calls.contains("shell am force-stop com.example.shop"));
        assert!(calls.contains("-s SER uninstall com.example.shop"));
        // Uninstalling an app that is not there is not an error, and says so.
        let other = json!({"package_id": "com.example.gone"});
        let result = s
            .apps
            .run(
                &command(CommandType::AppUninstall, 7, other.clone()),
                Some(Platform::Android),
            )
            .await;
        assert_eq!(result.result.unwrap()["uninstalled"], false);
        let error = s
            .apps
            .run(
                &command(CommandType::AppLaunch, 7, other),
                Some(Platform::Android),
            )
            .await
            .error
            .unwrap();
        assert_eq!(error.code, "not_installed");
    }

    /// An install of a farm app, of an app the simulator had before the lease, or on a Node
    /// that did not opt in, is refused before anything is downloaded.
    #[cfg(unix)]
    #[tokio::test]
    async fn refuses_installing_farm_apps_baseline_apps_and_unless_opted_in() {
        let udid = "SIM-APPS-REFUSE";
        crate::simulator::mark_for_test(udid);
        let mut book = LeaseBook::default();
        for device in ["SER", udid] {
            let mut grant = command(CommandType::LeaseGrant, 7, json!({"lease_id": "l7"}));
            grant.device_udid = device.into();
            book.apply(&grant);
        }
        let s = setup(Arc::new(Mutex::new(book)), Arc::default());
        let install = |device: &str, platform: &str, package: &str| {
            let mut params = install_params("http://127.0.0.1:9/never", b"x", &sha(b"x"));
            params["platform"] = json!(platform);
            params["package_id"] = json!(package);
            let mut c = command(CommandType::AppInstall, 7, params);
            c.device_udid = device.into();
            c
        };
        let code = |r: CommandResult| r.error.map(|e| e.code).unwrap_or_default();
        // The farm's own apps, on a phone as on a simulator.
        for package in ["dev.xenon.InputAgent", "io.appium.settings"] {
            let r = s
                .apps
                .run(&install("SER", "android", package), Some(Platform::Android))
                .await;
            assert_eq!(code(r), "protected_app", "{package}");
        }
        for package in [
            "com.facebook.WebDriverAgentRunner.xctrunner",
            "dev.xenon.Tiny",
        ] {
            let r = s
                .apps
                .run(&install(udid, "ios", package), Some(Platform::Ios))
                .await;
            assert_eq!(code(r), "protected_app", "{package}");
        }
        // Not opted in: no simulator install at all.
        let r = s
            .apps
            .run(
                &install(udid, "ios", "com.example.Shop"),
                Some(Platform::Ios),
            )
            .await;
        assert_eq!(code(r), "unsupported");
        // Opted in: an app the simulator had at its grant is not replaced.
        let apps = setup(
            {
                let mut book = LeaseBook::default();
                let mut grant = command(CommandType::LeaseGrant, 7, json!({"lease_id": "l7"}));
                grant.device_udid = udid.into();
                book.apply(&grant);
                Arc::new(Mutex::new(book))
            },
            Arc::default(),
        );
        let opted = apps
            .apps
            .with_simulator_installs(true)
            .with_baseline(Arc::new(|_: &str| {
                Some(["com.example.Shop".to_string()].into_iter().collect())
            }));
        let r = opted
            .run(
                &install(udid, "ios", "com.example.Shop"),
                Some(Platform::Ios),
            )
            .await;
        assert_eq!(code(r), "baseline_app");
        // No baseline recorded: refused, never assumed empty.
        let unknown = setup(
            {
                let mut book = LeaseBook::default();
                let mut grant = command(CommandType::LeaseGrant, 7, json!({"lease_id": "l7"}));
                grant.device_udid = udid.into();
                book.apply(&grant);
                Arc::new(Mutex::new(book))
            },
            Arc::default(),
        );
        let unknown_apps = unknown
            .apps
            .with_simulator_installs(true)
            .with_baseline(Arc::new(|_: &str| None));
        let r = unknown_apps
            .run(
                &install(udid, "ios", "com.example.Other"),
                Some(Platform::Ios),
            )
            .await;
        assert_eq!(code(r), "baseline_unknown");
        assert_eq!(leftovers(&s.downloads), 0, "nothing was downloaded");
    }

    /// `XENON_CLEANUP_KEEP='*'` (a personal phone) keeps every app at cleanup; it must not stop
    /// the library installing one.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_keep_everything_list_does_not_refuse_installs() {
        let dir = tempfile::tempdir().unwrap();
        let adb = fake_adb(dir.path());
        let apps = Apps::new(
            adb.display().to_string(),
            "/nonexistent/ideviceinstaller".into(),
            vec!["*".into()],
            dir.path().join("apps"),
            granted(),
            Arc::default(),
        )
        .unwrap();
        let body = b"apk bytes".to_vec();
        let url = serve_once(body.clone(), 200).await;
        let r = apps
            .run(
                &command(
                    CommandType::AppInstall,
                    7,
                    install_params(&url, &body, &sha(&body)),
                ),
                Some(Platform::Android),
            )
            .await;
        assert_eq!(r.status, xenon_proto::CommandStatus::Ok, "{r:?}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn refuses_bad_ids_protected_apps_and_wrong_platforms() {
        let s = setup(granted(), Arc::default());
        let run = |kind, params: Value, platform| {
            let c = command(kind, 7, params);
            let apps = &s.apps;
            async move { apps.run(&c, Some(platform)).await.error.unwrap().code }
        };
        let evil = json!({"package_id": "com.example.shop; reboot"});
        assert_eq!(
            run(CommandType::AppLaunch, evil, Platform::Android).await,
            "invalid_params"
        );
        let helper = json!({"package_id": "io.appium.settings"});
        assert_eq!(
            run(CommandType::AppUninstall, helper, Platform::Android).await,
            "protected_app"
        );
        let android_app = install_params("http://127.0.0.1:9/x", b"x", &sha(b"x"));
        assert_eq!(
            run(CommandType::AppInstall, android_app, Platform::Ios).await,
            "platform_mismatch"
        );
        assert!(!s.calls.exists(), "no tool ran");
    }

    /// Answers once with headers for `total` bytes and only `prefix` of them, then holds the
    /// connection: the download has begun writing its file and never finishes.
    pub(crate) async fn serve_stalled(prefix: Vec<u8>, total: usize) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            if let Ok((mut socket, _)) = listener.accept().await {
                let mut buf = [0u8; 4096];
                let _ = socket.read(&mut buf).await;
                let head = format!("HTTP/1.1 200 OK\r\nContent-Length: {total}\r\n\r\n");
                let _ = socket.write_all(head.as_bytes()).await;
                let _ = socket.write_all(&prefix).await;
                let _ = socket.flush().await;
                tokio::time::sleep(Duration::from_secs(120)).await;
            }
        });
        format!("http://127.0.0.1:{port}/orgs/o/artifacts/a?X-Amz-Signature=secret-signature")
    }

    /// Answers once with a redirect to `location`.
    async fn serve_redirect(location: String) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            if let Ok((mut socket, _)) = listener.accept().await {
                let mut buf = [0u8; 4096];
                let _ = socket.read(&mut buf).await;
                let head = format!(
                    "HTTP/1.1 302 Found\r\nLocation: {location}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                );
                let _ = socket.write_all(head.as_bytes()).await;
            }
        });
        format!("http://127.0.0.1:{port}/orgs/o/artifacts/a?X-Amz-Signature=secret-signature")
    }

    /// An `automation.start` on `udid` naming the library build `app`.
    pub(crate) fn session_start(udid: &str, app: Value) -> Command {
        let mut c = command(
            CommandType::AutomationStart,
            7,
            json!({"tunnel_id": "t1", "platform": "android", "app": app}),
        );
        c.device_udid = udid.into();
        c
    }

    const DEADLINE: Duration = Duration::from_secs(30);

    #[cfg(unix)]
    #[tokio::test]
    async fn fetches_a_session_app_into_a_private_directory_until_it_is_dropped() {
        use std::os::unix::fs::PermissionsExt;
        let s = setup(granted(), Arc::default());
        let body = b"PK\x03\x04 the session's apk".to_vec();
        let url = serve_once(body.clone(), 200).await;
        let start = session_start("SER", install_params(&url, &body, &sha(&body)));
        let app = s
            .apps
            .fetch_for_session(&start, Platform::Android, DEADLINE)
            .await
            .unwrap()
            .expect("a build");
        let dir = s.downloads.join("session-apps");
        let path = app.path().to_path_buf();
        assert_eq!(path.parent(), Some(dir.as_path()));
        let name = path.file_name().unwrap().to_str().unwrap();
        let stem = name.strip_suffix(".apk").expect(name);
        assert!(
            stem.len() == 24 && stem.chars().all(|c| c.is_ascii_hexdigit()),
            "{name}"
        );
        assert_eq!(std::fs::read(&path).unwrap(), body);
        let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&path), 0o600);
        assert_eq!(mode(&dir), 0o700);
        drop(app);
        assert!(!path.exists(), "dropping the session's app removes it");
        assert_eq!(leftovers(&dir), 0);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_start_without_an_app_fetches_nothing() {
        let s = setup(granted(), Arc::default());
        let mut start = session_start("SER", Value::Null);
        assert!(s
            .apps
            .fetch_for_session(&start, Platform::Android, DEADLINE)
            .await
            .unwrap()
            .is_none());
        start.params.remove("app");
        assert!(s
            .apps
            .fetch_for_session(&start, Platform::Android, DEADLINE)
            .await
            .unwrap()
            .is_none());
        assert_eq!(leftovers(&s.downloads), 0);
    }

    /// A wrong checksum, more bytes than declared and a redirect (to the right bytes) are all
    /// refused with app.install's codes, with nothing left on disk and neither the URL nor a
    /// local path in the message.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_session_app_that_fails_its_checks_leaves_nothing_behind() {
        let s = setup(granted(), Arc::default());
        let body = b"the real apk".to_vec();
        let wrong_sha = install_params(&serve_once(body.clone(), 200).await, &body, &sha(b"x"));
        let mut too_big = install_params(&serve_once(body.clone(), 200).await, &body, &sha(&body));
        too_big["size_bytes"] = json!(body.len() - 1);
        let elsewhere = serve_once(body.clone(), 200).await;
        let redirected = install_params(&serve_redirect(elsewhere).await, &body, &sha(&body));
        for (case, app, expected) in [
            ("wrong sha", wrong_sha, "checksum_mismatch"),
            ("too big", too_big, "checksum_mismatch"),
            ("redirect", redirected, "download_failed"),
        ] {
            let failure = s
                .apps
                .fetch_for_session(&session_start("SER", app), Platform::Android, DEADLINE)
                .await
                .err()
                .unwrap_or_else(|| panic!("{case}: fetched"));
            assert_eq!(failure.code, expected, "{case}: {failure:?}");
            assert!(!failure.message.contains("secret-signature"), "{case}");
            assert!(
                !failure.message.contains(s.downloads.to_str().unwrap())
                    && !failure.message.contains('/'),
                "{case}: a path in {}",
                failure.message
            );
            assert_eq!(leftovers(&s.downloads.join("session-apps")), 0, "{case}");
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_session_app_slower_than_the_deadline_is_refused_and_removed() {
        let s = setup(granted(), Arc::default());
        let body = vec![7u8; 4096];
        let url = serve_stalled(body[..1024].to_vec(), body.len()).await;
        let started = std::time::Instant::now();
        let failure = s
            .apps
            .fetch_for_session(
                &session_start("SER", install_params(&url, &body, &sha(&body))),
                Platform::Android,
                Duration::from_millis(500),
            )
            .await
            .err()
            .expect("fetched");
        assert_eq!(failure.code, "download_failed");
        assert!(started.elapsed() < Duration::from_secs(10));
        assert_eq!(leftovers(&s.downloads.join("session-apps")), 0);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_session_app_is_refused_as_app_install_refuses_it() {
        let udid = "SIM-SESSION-APP";
        crate::simulator::mark_for_test(udid);
        let s = setup(granted(), Arc::default());
        let code = |r: Result<Option<SessionApp>, Failure>| r.err().map(|f| f.code);
        let never = |platform: &str, package: &str| {
            let mut app = install_params("http://127.0.0.1:9/never", b"x", &sha(b"x"));
            app["platform"] = json!(platform);
            app["package_id"] = json!(package);
            app
        };
        async fn fetch(
            apps: &Apps,
            udid: &str,
            platform: Platform,
            app: Value,
        ) -> Result<Option<SessionApp>, Failure> {
            let start = session_start(udid, app);
            apps.fetch_for_session(&start, platform, DEADLINE).await
        }
        assert_eq!(
            code(
                fetch(
                    &s.apps,
                    "SER",
                    Platform::Android,
                    never("android", "dev.xenon.agent")
                )
                .await
            ),
            Some("protected_app")
        );
        assert_eq!(
            code(
                fetch(
                    &s.apps,
                    "SER",
                    Platform::Android,
                    never("ios", "com.example.Shop")
                )
                .await
            ),
            Some("platform_mismatch")
        );
        assert_eq!(
            code(
                fetch(
                    &s.apps,
                    udid,
                    Platform::Ios,
                    never("ios", "com.example.Shop")
                )
                .await
            ),
            Some("unsupported")
        );
        let opted = setup(granted(), Arc::default())
            .apps
            .with_simulator_installs(true)
            .with_baseline(Arc::new(|_: &str| {
                Some(["com.example.Shop".to_string()].into_iter().collect())
            }));
        assert_eq!(
            code(
                fetch(
                    &opted,
                    udid,
                    Platform::Ios,
                    never("ios", "com.example.Shop")
                )
                .await
            ),
            Some("baseline_app")
        );
        assert_eq!(leftovers(&s.downloads), 0, "nothing was downloaded");
    }

    /// On a simulator the Node unpacks the zipped `.app` and answers it, never the zip.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_simulator_session_app_is_answered_unpacked() {
        use crate::sim_install::tests::{file, info_plist, zip};
        let udid = "SIM-SESSION-APP-OK";
        crate::simulator::mark_for_test(udid);
        let s = setup(granted(), Arc::default());
        let apps = s
            .apps
            .with_simulator_installs(true)
            .with_baseline(Arc::new(|_: &str| Some(Default::default())));
        let plist = info_plist("com.example.Tiny", "iPhoneSimulator");
        let body = zip(&[
            file("Tiny.app/", b""),
            file("Tiny.app/Info.plist", &plist),
            file("Tiny.app/Tiny", b"binary"),
        ]);
        let url = serve_once(body.clone(), 200).await;
        let mut app = install_params(&url, &body, &sha(&body));
        app["platform"] = json!("ios");
        app["package_id"] = json!("com.example.Tiny");
        let fetched = apps
            .fetch_for_session(&session_start(udid, app), Platform::Ios, DEADLINE)
            .await
            .unwrap()
            .unwrap();
        let path = fetched.path().to_path_buf();
        assert!(path.ends_with("Tiny.app") && path.is_dir(), "{path:?}");
        assert_eq!(std::fs::read(path.join("Tiny")).unwrap(), b"binary");
        let dir = s.downloads.join("session-apps");
        assert!(path.starts_with(&dir));
        drop(fetched);
        assert_eq!(leftovers(&dir), 0, "the zip and the unpacked app both go");

        // A bundle that is not the library's app: refused by the unpack's checks, with no
        // local path in the message, and nothing left.
        let url = serve_once(body.clone(), 200).await;
        let mut other = install_params(&url, &body, &sha(&body));
        other["platform"] = json!("ios");
        other["package_id"] = json!("com.example.Other");
        let mut start = session_start(udid, other);
        start.command_id = "automation.start:2".into();
        let failure = apps
            .fetch_for_session(&start, Platform::Ios, DEADLINE)
            .await
            .err()
            .expect("fetched");
        assert!(
            !failure.message.contains(s.downloads.to_str().unwrap()),
            "{failure:?}"
        );
        assert_eq!(leftovers(&dir), 0);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn clearing_session_apps_at_start_empties_their_directory() {
        let s = setup(granted(), Arc::default());
        let dir = s.downloads.join("session-apps");
        std::fs::create_dir_all(dir.join("0123.d/Tiny.app")).unwrap();
        std::fs::write(dir.join("0123.apk"), b"left").unwrap();
        s.apps.clear_session_apps();
        assert_eq!(leftovers(&dir), 0);
        // No directory yet: nothing to do.
        setup(granted(), Arc::default()).apps.clear_session_apps();
    }

    /// The iPhone as instruments sees it: what is running, and what launch and terminate did.
    #[derive(Default)]
    struct FakeInstruments {
        running: Mutex<Vec<String>>,
        installed: Vec<&'static str>,
        /// Developer Mode off, or not unlocked since a restart.
        unavailable: bool,
    }

    impl Instruments for FakeInstruments {
        fn launch<'a>(
            &'a self,
            _udid: &'a str,
            bundle: &'a str,
        ) -> futures_util::future::BoxFuture<'a, Result<u64, InstrumentsError>> {
            Box::pin(async move {
                if self.unavailable {
                    return Err(InstrumentsError::Unavailable("PasswordProtected".into()));
                }
                if !self.installed.contains(&bundle) {
                    return Err(InstrumentsError::NotLaunched(format!(
                        "{bundle} not installed"
                    )));
                }
                let mut running = self.running.lock().unwrap();
                if !running.iter().any(|b| b == bundle) {
                    running.push(bundle.to_string());
                }
                Ok(42)
            })
        }

        fn terminate<'a>(
            &'a self,
            _udid: &'a str,
            bundle: &'a str,
        ) -> futures_util::future::BoxFuture<'a, Result<bool, InstrumentsError>> {
            Box::pin(async move {
                let mut running = self.running.lock().unwrap();
                let before = running.len();
                running.retain(|b| b != bundle);
                Ok(running.len() != before)
            })
        }

        fn screenshot<'a>(
            &'a self,
            _udid: &'a str,
        ) -> futures_util::future::BoxFuture<'a, Result<Vec<u8>, InstrumentsError>> {
            Box::pin(async { Err(InstrumentsError::Failed("not used".into())) })
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn launches_and_terminates_on_ios_through_instruments() {
        let phone = Arc::new(FakeInstruments {
            installed: vec!["com.example.Shop"],
            ..Default::default()
        });
        let mut s = setup(granted(), Arc::default());
        s.apps = s.apps.with_instruments(phone.clone());
        let run = |kind, package: &str| {
            let c = command(kind, 7, json!({ "package_id": package }));
            let apps = &s.apps;
            async move { apps.run(&c, Some(Platform::Ios)).await }
        };
        let launched = run(CommandType::AppLaunch, "com.example.Shop").await;
        assert_eq!(launched.result.unwrap()["package_id"], "com.example.Shop");
        assert_eq!(*phone.running.lock().unwrap(), ["com.example.Shop"]);
        assert!(run(CommandType::AppTerminate, "com.example.Shop")
            .await
            .error
            .is_none());
        assert!(phone.running.lock().unwrap().is_empty());
        // Stopping an app that is not running succeeds, as `am force-stop` does.
        assert!(run(CommandType::AppTerminate, "com.example.Shop")
            .await
            .error
            .is_none());
        let missing = run(CommandType::AppLaunch, "com.example.Gone").await;
        assert_eq!(missing.error.unwrap().code, "not_launchable");
        assert!(!s.calls.exists(), "no tool ran");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn says_when_the_iphones_developer_services_are_unreachable() {
        let mut s = setup(granted(), Arc::default());
        s.apps = s.apps.with_instruments(Arc::new(FakeInstruments {
            unavailable: true,
            ..Default::default()
        }));
        let c = command(
            CommandType::AppLaunch,
            7,
            json!({"package_id": "com.example.Shop"}),
        );
        let error = s.apps.run(&c, Some(Platform::Ios)).await.error.unwrap();
        assert_eq!(error.code, "device_unreachable");
        assert!(error.message.contains("PasswordProtected"));
    }

    /// On a real Android device: `XENON_TEST_ADB_SERIAL=<serial> XENON_TEST_APK=<apk>
    /// XENON_TEST_APK_PACKAGE=<package> cargo test -p xenon-node real_device -- --ignored`.
    /// Installs, launches, terminates and uninstalls the APK; use one that is not on the device.
    #[cfg(unix)]
    #[tokio::test]
    #[ignore]
    async fn real_device_install_launch_terminate_uninstall() {
        let serial = std::env::var("XENON_TEST_ADB_SERIAL").expect("XENON_TEST_ADB_SERIAL");
        let apk = std::fs::read(std::env::var("XENON_TEST_APK").expect("XENON_TEST_APK")).unwrap();
        let package = std::env::var("XENON_TEST_APK_PACKAGE").expect("XENON_TEST_APK_PACKAGE");
        let dir = tempfile::tempdir().unwrap();
        let mut book = LeaseBook::default();
        let mut grant = command(CommandType::LeaseGrant, 7, json!({"lease_id": "l7"}));
        grant.device_udid = serial.clone();
        book.apply(&grant);
        let apps = Apps::new(
            std::env::var("XENON_ADB").unwrap_or_else(|_| "adb".into()),
            "ideviceinstaller".into(),
            Vec::new(),
            dir.path().join("apps"),
            Arc::new(Mutex::new(book)),
            Arc::default(),
        )
        .unwrap();
        let url = serve_once(apk.clone(), 200).await;
        let mut params = install_params(&url, &apk, &sha(&apk));
        params["package_id"] = json!(package);
        let p = json!({ "package_id": package });
        let steps = [
            (CommandType::AppInstall, params),
            (CommandType::AppLaunch, p.clone()),
            (CommandType::AppTerminate, p.clone()),
            (CommandType::AppUninstall, p.clone()),
        ];
        for (kind, params) in steps {
            let mut c = command(kind, 7, params);
            c.device_udid = serial.clone();
            let result = apps.run(&c, Some(Platform::Android)).await;
            assert_eq!(
                result.status,
                xenon_proto::CommandStatus::Ok,
                "{kind:?}: {result:?}"
            );
            println!("{kind:?}: {:?}", result.result);
        }
        assert_eq!(leftovers(&dir.path().join("apps")), 0);
    }

    /// Build a tiny simulator app with swiftc (nothing downloaded) and zip it as a person
    /// would: `ditto -c -k --keepParent Tiny.app Tiny.zip`. Returns the zip's bytes.
    #[cfg(target_os = "macos")]
    fn tiny_simulator_app(dir: &Path, bundle_id: &str) -> Vec<u8> {
        use std::process::Command as Std;
        let app = dir.join("Tiny.app");
        std::fs::create_dir_all(&app).unwrap();
        let source = dir.join("main.swift");
        std::fs::write(
            &source,
            "import UIKit\n\
             class D: UIResponder, UIApplicationDelegate { var window: UIWindow? }\n\
             UIApplicationMain(CommandLine.argc, CommandLine.unsafeArgv, nil, NSStringFromClass(D.self))\n",
        )
        .unwrap();
        let arch = if cfg!(target_arch = "aarch64") {
            "arm64"
        } else {
            "x86_64"
        };
        let built = Std::new("xcrun")
            .args(["-sdk", "iphonesimulator", "swiftc", "-target"])
            .arg(format!("{arch}-apple-ios15.0-simulator"))
            .arg("-o")
            .arg(app.join("Tiny"))
            .arg(&source)
            .status()
            .unwrap();
        assert!(built.success(), "swiftc failed");
        std::fs::write(
            app.join("Info.plist"),
            format!(
                r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>{bundle_id}</string>
<key>CFBundleExecutable</key><string>Tiny</string>
<key>CFBundleName</key><string>Tiny</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>1.0</string>
<key>CFBundleVersion</key><string>1</string>
<key>CFBundleSupportedPlatforms</key><array><string>iPhoneSimulator</string></array>
<key>MinimumOSVersion</key><string>15.0</string>
<key>UIDeviceFamily</key><array><integer>1</integer></array>
</dict></plist>"#
            ),
        )
        .unwrap();
        let zip = dir.join("Tiny.zip");
        let zipped = Std::new("ditto")
            .args(["-c", "-k", "--keepParent"])
            .arg(&app)
            .arg(&zip)
            .status()
            .unwrap();
        assert!(zipped.success(), "ditto failed");
        std::fs::read(zip).unwrap()
    }

    /// On a simulator of this Mac (XEN-188), through the Node's own install path without a Hub:
    ///   XENON_TEST_SIMULATOR=<udid> cargo test -p xenon-node simulator_live_install \
    ///     -- --ignored --nocapture
    /// Builds a tiny app, installs it from a served zip, checks `simctl listapps` shows it,
    /// refuses an IPA, then uninstalls it. The simulator is booted if it is not.
    #[cfg(target_os = "macos")]
    #[tokio::test]
    #[ignore]
    async fn simulator_live_install_from_a_zipped_app() {
        let udid = std::env::var("XENON_TEST_SIMULATOR").expect("XENON_TEST_SIMULATOR");
        crate::simulator::mark_for_test(&udid);
        let bundle = "com.example.xenontest.TinySim";
        let dir = tempfile::tempdir().unwrap();
        let zip = tiny_simulator_app(dir.path(), bundle);
        let mut book = LeaseBook::default();
        let mut grant = command(CommandType::LeaseGrant, 7, json!({"lease_id": "l7"}));
        grant.device_udid = udid.clone();
        book.apply(&grant);
        let downloads = dir.path().join("apps");
        let apps = Apps::new(
            "adb".into(),
            "ideviceinstaller".into(),
            Vec::new(),
            downloads.clone(),
            Arc::new(Mutex::new(book)),
            Arc::default(),
        )
        .unwrap()
        .with_simulator_installs(true)
        .with_baseline(Arc::new(|_: &str| Some(Default::default())));
        let run = |kind: CommandType, params: Value| {
            let mut c = command(kind, 7, params);
            c.device_udid = udid.clone();
            c
        };

        let started = std::time::Instant::now();
        let url = serve_once(zip.clone(), 200).await;
        let mut params = install_params(&url, &zip, &sha(&zip));
        params["platform"] = json!("ios");
        params["package_id"] = json!(bundle);
        let result = apps
            .run(&run(CommandType::AppInstall, params), Some(Platform::Ios))
            .await;
        assert_eq!(
            result.status,
            xenon_proto::CommandStatus::Ok,
            "install: {result:?}"
        );
        println!("installed in {:.1} s", started.elapsed().as_secs_f64());
        assert_eq!(leftovers(&downloads), 0, "zip and unpacked tree deleted");
        let installed = crate::simulator::user_apps(&udid).await.unwrap();
        assert!(installed.contains(bundle), "listapps: {installed:?}");

        // An IPA is refused before anything is unpacked.
        let ipa = crate::sim_install::tests::zip(&[crate::sim_install::tests::file(
            "Payload/Tiny.app/Info.plist",
            b"<plist/>",
        )]);
        let url = serve_once(ipa.clone(), 200).await;
        let mut params = install_params(&url, &ipa, &sha(&ipa));
        params["platform"] = json!("ios");
        params["package_id"] = json!(bundle);
        let mut ipa_command = run(CommandType::AppInstall, params);
        ipa_command.command_id = "app.install:2".into();
        let refused = apps.run(&ipa_command, Some(Platform::Ios)).await;
        assert_eq!(refused.status, xenon_proto::CommandStatus::Error);
        assert_eq!(
            refused.error.as_ref().map(|e| e.code.as_str()),
            Some("wrong_target"),
            "{refused:?}"
        );
        assert_eq!(leftovers(&downloads), 0);

        let removed = apps
            .run(
                &run(CommandType::AppUninstall, json!({ "package_id": bundle })),
                Some(Platform::Ios),
            )
            .await;
        assert_eq!(
            removed.status,
            xenon_proto::CommandStatus::Ok,
            "{removed:?}"
        );
        assert!(!crate::simulator::user_apps(&udid)
            .await
            .unwrap()
            .contains(bundle));
    }
}
