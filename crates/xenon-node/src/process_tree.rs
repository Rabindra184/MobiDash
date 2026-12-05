//! A child process together with everything it starts. Appium spawns helpers (chromedriver, adb
//! shell clients for the UiAutomator2 server, xcodebuild for WebDriverAgent) that outlive it when
//! only Appium itself is killed, which is all `kill_on_drop` does.
//!
//! On Unix the child leads a new process group, and a small watchdog shell in a group of its own
//! holds the other end of a pipe only the Node can write to. When the pipe closes, because the
//! tree was stopped, dropped (an aborted task), or the Node exited or was killed outright, the
//! watchdog sends SIGTERM to the group, gives it a grace period, then SIGKILLs what is left. So a
//! Node crash cleans up the same way as a quit, and one code path does all of it.
//!
//! Processes that leave the group on purpose (the adb server daemonizes with `setsid`) are not
//! touched; the adb server is shared with the Node and its streams and must stay up.

use anyhow::{Context, Result};
use std::ffi::OsStr;
use std::process::Stdio;
use std::time::Duration;
use tokio::process::{Child, Command};

#[cfg(unix)]
use tokio::process::ChildStdin;

/// Waits for the Node to close stdin, then terminates the process group `$1`: SIGTERM, up to `$2`
/// tenths of a second for the group to empty, then SIGKILL. It ignores the signals a terminal or
/// service manager would send, so it outlives the Node it is guarding.
#[cfg(unix)]
const WATCHDOG: &str = r#"trap '' INT TERM HUP
read -r _ || :
kill -TERM "-$1" 2>/dev/null || exit 0
i=0
while kill -0 "-$1" 2>/dev/null; do
  [ "$i" -ge "$2" ] && { kill -KILL "-$1" 2>/dev/null; exit 0; }
  sleep 0.1
  i=$((i + 1))
done"#;

pub struct ProcessTree {
    child: Child,
    #[cfg(unix)]
    watchdog: Child,
    /// The Node's end of the watchdog's pipe; closing it starts the shutdown.
    #[cfg(unix)]
    trigger: Option<ChildStdin>,
    grace: Duration,
}

impl ProcessTree {
    /// Start `command` (whose stdio the caller has set) so that it and its descendants can be
    /// ended together.
    pub fn spawn(mut command: Command, grace: Duration) -> Result<ProcessTree> {
        #[cfg(unix)]
        {
            command.process_group(0);
            // The watchdog does the killing; the Node reaps the leader in stop().
            command.kill_on_drop(false);
        }
        // Without process groups this is the best available: the child itself, not its helpers.
        #[cfg(not(unix))]
        command.kill_on_drop(true);
        let child = command.spawn()?;
        #[cfg(unix)]
        {
            let mut child = child;
            let Some(pgid) = child.id() else {
                anyhow::bail!("the process exited at once");
            };
            let tenths = (grace.as_millis() / 100).max(1).to_string();
            let watchdog = Command::new("/bin/sh")
                .args([
                    OsStr::new("-c"),
                    OsStr::new(WATCHDOG),
                    OsStr::new("xenon-watchdog"),
                ])
                .arg(pgid.to_string())
                .arg(tenths)
                // A pipe, so its write end is close-on-exec and only this process ever holds it.
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .process_group(0)
                .spawn();
            let mut watchdog = match watchdog {
                Ok(w) => w,
                Err(e) => {
                    kill_group(pgid, libc::SIGKILL);
                    let _ = child.start_kill();
                    return Err(e).context("starting the process watchdog");
                }
            };
            let trigger = watchdog.stdin.take();
            Ok(ProcessTree {
                child,
                watchdog,
                trigger,
                grace,
            })
        }
        #[cfg(not(unix))]
        Ok(ProcessTree { child, grace })
    }

    /// The process id of the child, which is also its process group id on Unix.
    pub fn id(&self) -> Option<u32> {
        self.child.id()
    }

    /// Whether the child itself has exited (its helpers may still be running).
    pub fn has_exited(&mut self) -> bool {
        !matches!(self.child.try_wait(), Ok(None))
    }

    /// How the child itself ended, once it has.
    pub fn exit_status(&mut self) -> Option<std::process::ExitStatus> {
        self.child.try_wait().ok().flatten()
    }

    /// End the child and everything it started, and wait until they have gone: SIGTERM first, so
    /// Appium can delete its sessions (removing its port forwards), SIGKILL after the grace period.
    pub async fn stop(mut self) {
        #[cfg(unix)]
        {
            let pgid = self.child.id();
            drop(self.trigger.take());
            // Reap the leader while the watchdog works, so a zombie never keeps the group alive.
            let done = async {
                let _ = tokio::join!(self.child.wait(), self.watchdog.wait());
            };
            if tokio::time::timeout(self.grace + Duration::from_secs(5), done)
                .await
                .is_err()
            {
                // The watchdog itself is stuck; the leader is not reaped, so its group id is
                // still ours to signal.
                if let Some(pgid) = pgid {
                    kill_group(pgid, libc::SIGKILL);
                }
                let _ = self.watchdog.start_kill();
            }
        }
        #[cfg(not(unix))]
        {
            let _ = self.child.start_kill();
            let _ = tokio::time::timeout(self.grace, self.child.wait()).await;
        }
    }
}

impl ProcessTree {
    /// The child's stdout, if the caller piped it; taken once.
    pub fn take_stdout(&mut self) -> Option<tokio::process::ChildStdout> {
        self.child.stdout.take()
    }

    /// The child's stderr, if the caller piped it; taken once. A piped stderr must be read to
    /// the end, or the child blocks once the pipe fills.
    pub fn take_stderr(&mut self) -> Option<tokio::process::ChildStderr> {
        self.child.stderr.take()
    }
}

#[cfg(unix)]
fn kill_group(pgid: u32, signal: libc::c_int) {
    // SAFETY: kill(2) has no memory-safety preconditions.
    unsafe {
        libc::kill(-(pgid as libc::pid_t), signal);
    }
}

/// A fake Appium for tests here and in `automation`.
#[cfg(all(test, unix))]
pub(crate) mod test_support {
    use std::path::Path;
    use std::process::Stdio;
    use std::time::{Duration, Instant};
    use tokio::process::Command;

    /// Whether a process with this id is still running. A zombie counts as gone: a killed
    /// helper is reparented to init, which may reap it late (it does on CI runners), and
    /// kill(2) still finds it until then.
    pub fn alive(pid: u32) -> bool {
        // SAFETY: kill(2) with signal 0 only checks for existence.
        if unsafe { libc::kill(pid as libc::pid_t, 0) } != 0 {
            return false;
        }
        let stat = std::process::Command::new("ps")
            .args(["-o", "stat=", "-p", &pid.to_string()])
            .output()
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
            .unwrap_or_default();
        !(stat.is_empty() || stat.starts_with('Z'))
    }

    /// A stand-in for Appium: starts a helper that sleeps (one that ignores SIGTERM when asked),
    /// writes both pids, records a SIGTERM it receives, and sleeps.
    const FAKE_APPIUM: &str = r#"dir=$1
if [ "$2" = stubborn ]; then
  ( trap '' TERM; while :; do sleep 1; done ) &
else
  sleep 300 &
fi
echo $! > "$dir/helper.pid"
trap 'echo term > "$dir/appium.term"; kill $! 2>/dev/null; exit 0' TERM
echo $$ > "$dir/appium.pid"
while :; do sleep 1; done"#;

    pub fn fake_appium(dir: &Path, mode: &str) -> Command {
        let mut command = Command::new("/bin/sh");
        command
            .args(["-c", FAKE_APPIUM, "fake-appium"])
            .arg(dir)
            .arg(mode)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        command
    }

    async fn read_pid(path: &Path) -> u32 {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            if let Ok(text) = std::fs::read_to_string(path) {
                if let Ok(pid) = text.trim().parse() {
                    return pid;
                }
            }
            assert!(
                Instant::now() < deadline,
                "{} never written",
                path.display()
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    pub async fn pids(dir: &Path) -> (u32, u32) {
        (
            read_pid(&dir.join("appium.pid")).await,
            read_pid(&dir.join("helper.pid")).await,
        )
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::test_support::*;
    use super::*;
    use std::path::Path;
    use std::time::Instant;

    async fn gone_within(pid: u32, limit: Duration) -> bool {
        let deadline = Instant::now() + limit;
        while alive(pid) {
            if Instant::now() > deadline {
                return false;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        true
    }

    #[tokio::test]
    async fn stopping_ends_the_child_and_its_helpers_with_sigterm_first() {
        let dir = tempfile::tempdir().unwrap();
        let tree =
            ProcessTree::spawn(fake_appium(dir.path(), "plain"), Duration::from_secs(5)).unwrap();
        let (appium, helper) = pids(dir.path()).await;
        assert!(alive(helper));
        let started = Instant::now();
        tree.stop().await;
        assert!(gone_within(appium, Duration::from_secs(2)).await);
        assert!(gone_within(helper, Duration::from_secs(2)).await);
        assert!(dir.path().join("appium.term").exists(), "no SIGTERM first");
        assert!(
            started.elapsed() < Duration::from_secs(4),
            "waited the full grace"
        );
    }

    #[tokio::test]
    async fn dropping_the_tree_still_ends_the_helpers() {
        // What an aborted tunnel task does: no stop(), only a drop.
        let dir = tempfile::tempdir().unwrap();
        let tree =
            ProcessTree::spawn(fake_appium(dir.path(), "plain"), Duration::from_secs(5)).unwrap();
        let (appium, helper) = pids(dir.path()).await;
        drop(tree);
        assert!(gone_within(helper, Duration::from_secs(5)).await);
        assert!(gone_within(appium, Duration::from_secs(5)).await);
    }

    #[tokio::test]
    async fn a_helper_that_ignores_sigterm_is_killed_after_the_grace_period() {
        let dir = tempfile::tempdir().unwrap();
        let tree = ProcessTree::spawn(
            fake_appium(dir.path(), "stubborn"),
            Duration::from_millis(500),
        )
        .unwrap();
        let (_, helper) = pids(dir.path()).await;
        let started = Instant::now();
        tree.stop().await;
        assert!(gone_within(helper, Duration::from_secs(1)).await);
        // The watchdog's SIGKILL, not stop()'s backstop for a stuck watchdog.
        assert!(started.elapsed() < Duration::from_secs(3));
    }

    #[tokio::test]
    async fn a_child_that_already_exited_stops_cleanly() {
        let mut command = Command::new("/bin/sh");
        command.args(["-c", "exit 0"]).stdin(Stdio::null());
        let tree = ProcessTree::spawn(command, Duration::from_secs(5)).unwrap();
        tokio::time::sleep(Duration::from_millis(200)).await;
        let started = Instant::now();
        tree.stop().await;
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[tokio::test]
    async fn the_childs_stdout_can_be_taken_once() {
        use tokio::io::AsyncReadExt;
        let mut command = Command::new("/bin/sh");
        command
            .args(["-c", "echo hello"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped());
        let mut tree = ProcessTree::spawn(command, Duration::from_secs(1)).unwrap();
        let mut out = tree.take_stdout().unwrap();
        assert!(tree.take_stdout().is_none());
        let mut text = String::new();
        out.read_to_string(&mut text).await.unwrap();
        assert_eq!(text, "hello\n");
        tree.stop().await;
    }

    /// Run in a child copy of the test binary by the crash test below: start a tree, report its
    /// pids, and wait to be killed with SIGKILL, so no code of ours runs at the end.
    #[test]
    fn crash_helper() {
        let Ok(dir) = std::env::var("XENON_TEST_CRASH_DIR") else {
            return;
        };
        let runtime = tokio::runtime::Runtime::new().unwrap();
        runtime.block_on(async {
            let _tree = ProcessTree::spawn(
                fake_appium(Path::new(&dir), "plain"),
                Duration::from_secs(5),
            )
            .unwrap();
            std::fs::write(Path::new(&dir).join("ready"), "").unwrap();
            tokio::time::sleep(Duration::from_secs(300)).await;
        });
    }

    #[tokio::test]
    async fn a_node_killed_outright_leaves_no_helpers() {
        let dir = tempfile::tempdir().unwrap();
        let mut node = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "process_tree::tests::crash_helper",
                "--nocapture",
            ])
            .env("XENON_TEST_CRASH_DIR", dir.path())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let (appium, helper) = pids(dir.path()).await;
        read_pid_ready(&dir.path().join("ready")).await;
        node.kill().unwrap(); // SIGKILL
        node.wait().unwrap();
        assert!(gone_within(helper, Duration::from_secs(5)).await);
        assert!(gone_within(appium, Duration::from_secs(5)).await);
    }

    async fn read_pid_ready(path: &Path) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while !path.exists() {
            assert!(Instant::now() < deadline, "the crash helper never started");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
}
