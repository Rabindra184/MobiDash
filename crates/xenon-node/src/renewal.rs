//! Keeps the iOS runners' provisioning profiles from running out (ADR-0022, XEN-046).
//!
//! The input runner and WebDriverAgent are XCTest runners signed by the lab's own Apple team. A
//! free team's profiles last 7 days; after that `xcodebuild test-without-building` exits at once
//! and iOS streams go view-only and iOS sessions fail. The Node reads the expiry date from the
//! profile embedded in each built runner and, when little time is left, runs the operator's
//! renewal command (`native/ios-renew-runner.sh`), which rebuilds the runner with a fresh profile.
//!
//! A renewal replaces the files a running `xcodebuild` reads, so it runs only while no runner is
//! in use: every runner holds [`InUse`] for as long as it lives, and a renewal needs the gate to
//! itself. A runner that starts during a renewal waits for it to finish.

use crate::process_tree::ProcessTree;
use anyhow::{bail, Context, Result};
use chrono::{DateTime, Utc};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tokio::process::Command;
use tokio::sync::{OwnedRwLockReadGuard, RwLock};
use tokio::time::{sleep, Instant};
use tracing::{info, warn};

/// How long a renewal (an `xcodebuild` build) may take before it is stopped.
const RENEW_TIMEOUT: Duration = Duration::from_secs(20 * 60);
/// How often the profiles are looked at while none is due.
const CHECK_EVERY: Duration = Duration::from_secs(30 * 60);
/// How often a due renewal is tried again while runners are in use.
const RETRY_BUSY: Duration = Duration::from_secs(60);
/// How long to wait after a failed renewal: each attempt asks Apple for a profile.
const RETRY_FAILED: Duration = Duration::from_secs(60 * 60);

pub type Gate = Arc<RwLock<()>>;
/// Held by a running runner; a renewal waits for every one of these to be dropped.
pub type InUse = OwnedRwLockReadGuard<()>;

/// The Node's one gate between runners and renewals.
pub fn gate() -> Gate {
    static GATE: OnceLock<Gate> = OnceLock::new();
    GATE.get_or_init(|| Arc::new(RwLock::new(()))).clone()
}

/// Call before starting a runner and keep the result until it has stopped.
pub async fn in_use() -> InUse {
    gate().read_owned().await
}

/// The expiry date in a provisioning profile: a signed envelope around a readable property list.
pub fn parse_expiry(profile: &[u8]) -> Option<DateTime<Utc>> {
    let text = String::from_utf8_lossy(profile);
    let after_key = text.split_once("<key>ExpirationDate</key>")?.1;
    let date = after_key.split_once("<date>")?.1.split_once("</date>")?.0;
    DateTime::parse_from_rfc3339(date.trim())
        .ok()
        .map(|d| d.with_timezone(&Utc))
}

/// The profile embedded in the runner app that `xctestrun` runs: built products sit beside it,
/// in `<configuration>-iphoneos/<name>-Runner.app`.
pub fn embedded_profile(xctestrun: &Path) -> Option<PathBuf> {
    let products = xctestrun.parent()?;
    for configuration in std::fs::read_dir(products).ok()?.flatten() {
        if !configuration
            .file_name()
            .to_string_lossy()
            .ends_with("-iphoneos")
        {
            continue;
        }
        for app in std::fs::read_dir(configuration.path()).ok()?.flatten() {
            let profile = app.path().join("embedded.mobileprovision");
            if app.file_name().to_string_lossy().ends_with("-Runner.app") && profile.is_file() {
                return Some(profile);
            }
        }
    }
    None
}

pub fn expiry_of(xctestrun: &Path) -> Option<DateTime<Utc>> {
    parse_expiry(&std::fs::read(embedded_profile(xctestrun)?).ok()?)
}

/// Put the real reason in front of a runner's start failure when its profile has run out, so the
/// operator is not left guessing between that and a locked phone.
pub fn explain(error: anyhow::Error, xctestrun: &Path) -> anyhow::Error {
    match expiry_of(xctestrun) {
        Some(expiry) if expiry <= Utc::now() => error.context(format!(
            "the runner's provisioning profile expired on {}; renew it with native/ios-renew-runner.sh (or set XENON_IOS_RENEW_COMMAND so the Node does)",
            expiry.format("%Y-%m-%d %H:%M UTC")
        )),
        _ => error,
    }
}

/// One runner the Node was configured with.
#[derive(Debug, Clone)]
pub struct Runner {
    /// "input" or "wda": what `native/ios-renew-runner.sh` takes.
    pub kind: &'static str,
    pub xctestrun: PathBuf,
}

#[derive(Debug, Clone)]
pub struct Settings {
    /// Shell command that renews one runner; it gets XENON_RENEW_RUNNER and
    /// XENON_RENEW_XCTESTRUN. Without it the Node only warns.
    pub command: Option<String>,
    /// Renew when less than this is left.
    pub before: Duration,
}

/// Whether a profile ending at `expiry` is due for renewal at `now`.
pub fn due(expiry: DateTime<Utc>, now: DateTime<Utc>, before: Duration) -> bool {
    let before = chrono::Duration::from_std(before).unwrap_or(chrono::Duration::MAX);
    expiry.signed_duration_since(now) < before
}

#[derive(Debug, PartialEq)]
pub enum Outcome {
    Renewed,
    /// A runner is in use; nothing was started.
    Busy,
}

/// Run the renewal command for `runner` if no runner is in use.
pub async fn renew(
    gate: &Gate,
    command: &str,
    runner: &Runner,
    timeout: Duration,
    log: &Path,
) -> Result<Outcome> {
    let Ok(_alone) = gate.clone().try_write_owned() else {
        return Ok(Outcome::Busy);
    };
    let log_file = std::fs::File::create(log)?;
    let mut shell = Command::new("/bin/sh");
    shell
        .args(["-c", command])
        .env("XENON_RENEW_RUNNER", runner.kind)
        .env("XENON_RENEW_XCTESTRUN", &runner.xctestrun)
        .stdin(Stdio::null())
        .stdout(log_file.try_clone()?)
        .stderr(log_file);
    // A process tree, so a Node that stops or is killed takes the build with it.
    let mut tree = ProcessTree::spawn(shell, Duration::from_secs(5))
        .context("starting the renewal command")?;
    let started = Instant::now();
    loop {
        if let Some(status) = tree.exit_status() {
            tree.stop().await;
            if status.success() {
                return Ok(Outcome::Renewed);
            }
            bail!(
                "the renewal command failed ({status}); see {}",
                log.display()
            );
        }
        if started.elapsed() > timeout {
            tree.stop().await;
            bail!(
                "the renewal command did not finish within {} s and was stopped; see {}",
                timeout.as_secs(),
                log.display()
            );
        }
        sleep(Duration::from_millis(500)).await;
    }
}

/// What was last said about a runner, so the log has one line per change, not one per check.
#[derive(PartialEq)]
enum Said {
    Valid(DateTime<Utc>),
    NoProfile,
    DueNoCommand(DateTime<Utc>),
    DueBusy(DateTime<Utc>),
}

/// Watch the runners' profiles for the life of the Node.
pub async fn watch(runners: Vec<Runner>, settings: Settings) {
    let gate = gate();
    let mut said: Vec<Option<Said>> = runners.iter().map(|_| None).collect();
    let mut failed_at: Vec<Option<Instant>> = runners.iter().map(|_| None).collect();
    loop {
        let mut waiting = false;
        for (i, runner) in runners.iter().enumerate() {
            let kind = runner.kind;
            let say = |now: Said, said: &mut Option<Said>| {
                let changed = said.as_ref() != Some(&now);
                *said = Some(now);
                changed
            };
            let Some(expiry) = expiry_of(&runner.xctestrun) else {
                if say(Said::NoProfile, &mut said[i]) {
                    warn!(runner = kind, xctestrun = %runner.xctestrun.display(), "no provisioning profile found beside the xctestrun; cannot tell when it expires");
                }
                continue;
            };
            if !due(expiry, Utc::now(), settings.before) {
                if say(Said::Valid(expiry), &mut said[i]) {
                    info!(runner = kind, expires = %expiry.to_rfc3339(), "iOS runner provisioning profile");
                }
                continue;
            }
            let Some(command) = settings.command.as_deref() else {
                if say(Said::DueNoCommand(expiry), &mut said[i]) {
                    warn!(runner = kind, expires = %expiry.to_rfc3339(), "iOS runner provisioning profile is running out; run native/ios-renew-runner.sh, or set XENON_IOS_RENEW_COMMAND so the Node renews it");
                }
                continue;
            };
            if failed_at[i].is_some_and(|at| at.elapsed() < RETRY_FAILED) {
                continue;
            }
            let log = std::env::temp_dir().join(format!("xenon-ios-renew-{kind}.log"));
            match renew(&gate, command, runner, RENEW_TIMEOUT, &log).await {
                Ok(Outcome::Busy) => {
                    waiting = true;
                    if say(Said::DueBusy(expiry), &mut said[i]) {
                        info!(runner = kind, expires = %expiry.to_rfc3339(), "iOS runner provisioning profile is due for renewal; waiting until no iOS runner is in use");
                    }
                }
                Ok(Outcome::Renewed) => {
                    failed_at[i] = None;
                    match expiry_of(&runner.xctestrun) {
                        Some(new) if new > expiry => {
                            said[i] = Some(Said::Valid(new));
                            info!(runner = kind, was = %expiry.to_rfc3339(), expires = %new.to_rfc3339(), "iOS runner provisioning profile renewed");
                        }
                        // Say it once an hour at most, like a failure: the command is not doing its job.
                        _ => {
                            failed_at[i] = Some(Instant::now());
                            warn!(runner = kind, expires = %expiry.to_rfc3339(), log = %log.display(), "the renewal command succeeded but the profile's expiry did not move");
                        }
                    }
                }
                Err(e) => {
                    failed_at[i] = Some(Instant::now());
                    warn!(runner = kind, expires = %expiry.to_rfc3339(), "renewing the iOS runner's provisioning profile failed: {e:#}");
                }
            }
        }
        sleep(if waiting { RETRY_BUSY } else { CHECK_EVERY }).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PROFILE: &str = "0\u{1}binary<?xml version=\"1.0\"?><plist><dict>\n\t<key>CreationDate</key>\n\t<date>2026-11-24T18:21:34Z</date>\n\t<key>ExpirationDate</key>\n\t<date>2026-12-01T18:21:34Z</date>\n\t<key>Name</key><string>x</string></dict></plist>trailer";

    fn at(s: &str) -> DateTime<Utc> {
        DateTime::parse_from_rfc3339(s).unwrap().with_timezone(&Utc)
    }

    /// A built runner as xcodebuild lays it out, with `profile` embedded.
    fn built(dir: &Path, profile: Option<&[u8]>) -> PathBuf {
        let app = dir.join("Debug-iphoneos/WebDriverAgentRunner-Runner.app");
        std::fs::create_dir_all(&app).unwrap();
        // Not the runner: a framework beside it must not be mistaken for it.
        std::fs::create_dir_all(dir.join("Debug-iphoneos/WebDriverAgentLib.framework")).unwrap();
        if let Some(profile) = profile {
            std::fs::write(app.join("embedded.mobileprovision"), profile).unwrap();
        }
        let xctestrun = dir.join("WebDriverAgentRunner_iphoneos26.5-arm64.xctestrun");
        std::fs::write(&xctestrun, "").unwrap();
        xctestrun
    }

    #[test]
    fn reads_the_expiry_date_not_the_creation_date() {
        let mut bytes = PROFILE.as_bytes().to_vec();
        // The envelope is not UTF-8.
        bytes.splice(0..0, [0x30, 0x82, 0xff, 0xfe]);
        assert_eq!(parse_expiry(&bytes), Some(at("2026-12-01T18:21:34Z")));
    }

    #[test]
    fn a_file_without_an_expiry_date_has_none() {
        assert_eq!(parse_expiry(b"not a profile"), None);
        assert_eq!(
            parse_expiry(b"<key>ExpirationDate</key><date>soon</date>"),
            None
        );
        assert_eq!(
            parse_expiry(b"<key>ExpirationDate</key><date>2026-12-"),
            None
        );
    }

    #[test]
    fn finds_the_profile_of_the_runner_beside_the_xctestrun() {
        let dir = tempfile::tempdir().unwrap();
        let xctestrun = built(dir.path(), Some(PROFILE.as_bytes()));
        assert_eq!(expiry_of(&xctestrun), Some(at("2026-12-01T18:21:34Z")));

        let bare = tempfile::tempdir().unwrap();
        assert_eq!(expiry_of(&built(bare.path(), None)), None);
        assert_eq!(expiry_of(Path::new("/nowhere/x.xctestrun")), None);
    }

    #[test]
    fn a_profile_is_due_inside_the_margin_and_once_expired() {
        let expiry = at("2026-12-01T18:00:00Z");
        let two_days = Duration::from_secs(48 * 3600);
        assert!(!due(expiry, at("2026-11-29T17:59:00Z"), two_days));
        assert!(due(expiry, at("2026-11-29T18:01:00Z"), two_days));
        assert!(due(expiry, at("2026-12-02T00:00:00Z"), two_days));
    }

    #[test]
    fn a_start_failure_names_an_expired_profile_and_only_then() {
        let expired = tempfile::tempdir().unwrap();
        let old = PROFILE.replace("2026-12-01", "2001-12-01");
        let xctestrun = built(expired.path(), Some(old.as_bytes()));
        let message = format!(
            "{:#}",
            explain(anyhow::anyhow!("xcodebuild exited"), &xctestrun)
        );
        assert!(
            message.contains("expired on 2001-12-01 18:21 UTC"),
            "{message}"
        );
        assert!(message.contains("xcodebuild exited"), "{message}");

        let valid = tempfile::tempdir().unwrap();
        let new = PROFILE.replace("2026-12-01", "2999-12-01");
        let xctestrun = built(valid.path(), Some(new.as_bytes()));
        let message = format!(
            "{:#}",
            explain(anyhow::anyhow!("xcodebuild exited"), &xctestrun)
        );
        assert_eq!(message, "xcodebuild exited");
    }

    fn runner(dir: &Path) -> Runner {
        Runner {
            kind: "wda",
            xctestrun: dir.join("r.xctestrun"),
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn the_renewal_command_gets_the_runner_and_its_xctestrun() {
        let dir = tempfile::tempdir().unwrap();
        let gate: Gate = Arc::new(RwLock::new(()));
        let seen = dir.path().join("seen");
        let command = format!(
            "echo \"$XENON_RENEW_RUNNER $XENON_RENEW_XCTESTRUN\" > '{}'",
            seen.display()
        );
        let outcome = renew(
            &gate,
            &command,
            &runner(dir.path()),
            Duration::from_secs(10),
            &dir.path().join("log"),
        )
        .await
        .unwrap();
        assert_eq!(outcome, Outcome::Renewed);
        assert_eq!(
            std::fs::read_to_string(seen).unwrap().trim(),
            format!("wda {}", dir.path().join("r.xctestrun").display())
        );
        // The gate is free again for runners.
        assert!(gate.try_read().is_ok());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn no_renewal_starts_while_a_runner_is_in_use() {
        let dir = tempfile::tempdir().unwrap();
        let gate: Gate = Arc::new(RwLock::new(()));
        let ran = dir.path().join("ran");
        let command = format!("touch '{}'", ran.display());
        let in_use = gate.clone().read_owned().await;
        let outcome = renew(
            &gate,
            &command,
            &runner(dir.path()),
            Duration::from_secs(10),
            &dir.path().join("log"),
        )
        .await
        .unwrap();
        assert_eq!(outcome, Outcome::Busy);
        assert!(!ran.exists());

        drop(in_use);
        let outcome = renew(
            &gate,
            &command,
            &runner(dir.path()),
            Duration::from_secs(10),
            &dir.path().join("log"),
        )
        .await
        .unwrap();
        assert_eq!(outcome, Outcome::Renewed);
        assert!(ran.exists());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_runner_that_starts_during_a_renewal_waits_for_it() {
        let dir = tempfile::tempdir().unwrap();
        let gate: Gate = Arc::new(RwLock::new(()));
        let renewing = {
            let gate = gate.clone();
            let runner = runner(dir.path());
            let log = dir.path().join("log");
            tokio::spawn(async move {
                renew(&gate, "sleep 1", &runner, Duration::from_secs(10), &log).await
            })
        };
        // Let the renewal take the gate.
        while gate.try_read().is_ok() {
            sleep(Duration::from_millis(10)).await;
        }
        let waited = Instant::now();
        let _in_use = gate.clone().read_owned().await;
        assert!(renewing.is_finished() || waited.elapsed() >= Duration::from_millis(300));
        assert_eq!(renewing.await.unwrap().unwrap(), Outcome::Renewed);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_failing_or_stuck_renewal_is_an_error_and_frees_the_gate() {
        let dir = tempfile::tempdir().unwrap();
        let gate: Gate = Arc::new(RwLock::new(()));
        let log = dir.path().join("log");
        let failed = renew(
            &gate,
            "echo 'no network' >&2; exit 3",
            &runner(dir.path()),
            Duration::from_secs(10),
            &log,
        )
        .await
        .unwrap_err();
        assert!(format!("{failed:#}").contains("failed"), "{failed:#}");
        assert_eq!(std::fs::read_to_string(&log).unwrap().trim(), "no network");

        let stuck = renew(
            &gate,
            "sleep 30",
            &runner(dir.path()),
            Duration::from_millis(300),
            &log,
        )
        .await
        .unwrap_err();
        assert!(format!("{stuck:#}").contains("did not finish"), "{stuck:#}");
        assert!(gate.try_write().is_ok());
    }
}
