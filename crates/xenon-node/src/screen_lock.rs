//! A screen-lock PIN a session sets on an Android device (CFG-015, docs/adr/0055), through
//! `cmd lock_settings`, and removed by cleanup.
//!
//! Removing a PIN takes the PIN, and a phone whose PIN is lost can only be reset to factory
//! settings. So the PIN is written to `ScreenLocks` (a 0600 file beside the Node state) before
//! it is set, and dropped only once the device reads back as having no lock; a Node that stops
//! in between still knows it. The Node never sets a PIN over a lock it did not set, and never
//! guesses one: each removal tries the recorded PIN once, so Android's throttling of wrong
//! attempts is never reached by the Node.
//!
//! `cmd lock_settings` echoes the PIN in what it prints (`Pin set to '1234'`, `Old password
//! '1234' didn't match`), so its output is thrown away on the device and only a marker the
//! script prints is read. Measured on an API 33 emulator: `verify` without `--old` succeeds only
//! while there is no lock; with one, every command needs `--old`; `clear --old` works with the
//! keyguard showing and after a reboot.

use anyhow::{anyhow, bail, Context, Result};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Mutex;
use std::time::Duration;
use tokio::process::Command as Process;
use tokio::time::timeout;
use tracing::warn;

const STEP_TIMEOUT: Duration = Duration::from_secs(30);

/// A PIN of 4 to 16 digits, the range Android accepts. It reaches `adb shell`, so nothing else
/// passes. Never printed: `Debug` hides it.
#[derive(Clone, PartialEq, Eq)]
pub struct Pin(String);

impl Pin {
    pub fn parse(text: &str) -> Option<Pin> {
        ((4..=16).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_digit()))
            .then(|| Pin(text.to_string()))
    }

    fn as_str(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Debug for Pin {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Pin(..)")
    }
}

/// Whether a device has a lock credential (PIN, password or pattern).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LockState {
    None,
    Set,
    /// `cmd lock_settings` is not there (below Android 8) or does not answer.
    Unavailable,
}

/// The PINs the Node set, by device, until a removal is read back. Kept in a file so a restart
/// does not lose one; every change is written before it returns.
pub struct ScreenLocks {
    path: Option<PathBuf>,
    map: Mutex<BTreeMap<String, String>>,
}

impl ScreenLocks {
    /// Read from `path` if it exists.
    pub fn open(path: PathBuf) -> ScreenLocks {
        let map = std::fs::read_to_string(&path)
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default();
        ScreenLocks {
            path: Some(path),
            map: Mutex::new(map),
        }
    }

    /// Not written anywhere (tests and tools without Node state).
    pub fn in_memory() -> ScreenLocks {
        ScreenLocks {
            path: None,
            map: Mutex::default(),
        }
    }

    pub fn get(&self, udid: &str) -> Option<Pin> {
        self.map.lock().unwrap().get(udid).cloned().map(Pin)
    }

    /// Record `pin` for `udid`; an error means it is not on disk, and the PIN must not be set.
    pub fn record(&self, udid: &str, pin: &Pin) -> Result<()> {
        let mut all = self.map.lock().unwrap();
        let before = all.insert(udid.to_string(), pin.as_str().to_string());
        if let Err(e) = self.write(&all) {
            match before {
                Some(old) => all.insert(udid.to_string(), old),
                None => all.remove(udid),
            };
            return Err(e);
        }
        Ok(())
    }

    /// Drop the record once the device has no lock.
    pub fn forget(&self, udid: &str) {
        let mut all = self.map.lock().unwrap();
        if all.remove(udid).is_some() {
            if let Err(e) = self.write(&all) {
                warn!(error = %e, "could not persist the screen locks");
            }
        }
    }

    /// Called with the lock held. Owner-only from the start: it holds PINs.
    fn write(&self, all: &BTreeMap<String, String>) -> Result<()> {
        let Some(path) = &self.path else {
            return Ok(());
        };
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let text = serde_json::to_vec_pretty(all)?;
        let tmp = path.with_extension(format!("json.{}.tmp", std::process::id()));
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        {
            use std::io::Write;
            let mut file = options
                .open(&tmp)
                .with_context(|| format!("writing {}", tmp.display()))?;
            file.write_all(&text)?;
            file.sync_all()?;
        }
        std::fs::rename(&tmp, path).with_context(|| format!("writing {}", path.display()))
    }
}

/// Run `script` in the device's shell and return the `@@` marker it printed. The script must
/// send everything else to /dev/null: only the marker is read, so no PIN can come back.
async fn marker(adb: &str, udid: &str, script: &str) -> Result<String> {
    let mut child = Process::new(adb);
    child
        .args(["-s", udid, "shell", script])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let output = timeout(STEP_TIMEOUT, child.output())
        .await
        .map_err(|_| anyhow!("adb shell timed out"))?
        .map_err(|e| anyhow!("running {adb}: {e}"))?;
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .find_map(|l| l.trim_end_matches('\r').strip_prefix("@@"))
        .map(str::to_string)
        .ok_or_else(|| anyhow!("adb shell answered nothing readable"))
}

/// Whether the service is there is read from the service list: with a lock set, every
/// `lock_settings` command fails without `--old`, `get-disabled` and `help`'s exit code included.
const STATE_SCRIPT: &str =
    "cmd -l 2>/dev/null | grep -q '^ *lock_settings$' || { echo @@unavailable; exit 0; }; \
     cmd lock_settings verify >/dev/null 2>&1 && echo @@none || echo @@set";

pub async fn state(adb: &str, udid: &str) -> Result<LockState> {
    match marker(adb, udid, STATE_SCRIPT).await?.as_str() {
        "none" => Ok(LockState::None),
        "set" => Ok(LockState::Set),
        "unavailable" => Ok(LockState::Unavailable),
        other => bail!("unexpected answer from the device: {other}"),
    }
}

/// Set `pin` on a device with no lock, and read it back: a lock is on (`verify` without `--old`
/// fails) and it is this PIN (`verify --old`), never trusting `set-pin`'s exit code.
/// The caller recorded it first.
pub async fn set(adb: &str, udid: &str, pin: &Pin) -> Result<()> {
    let pin = pin.as_str();
    let script = format!(
        "cmd lock_settings set-pin {pin} >/dev/null 2>&1; \
         if cmd lock_settings verify >/dev/null 2>&1; then echo @@unlocked; \
         elif cmd lock_settings verify --old {pin} >/dev/null 2>&1; then echo @@ok; \
         else echo @@failed; fi"
    );
    if marker(adb, udid, &script).await? != "ok" {
        bail!("the device did not take the PIN");
    }
    Ok(())
}

/// Remove `pin`, the one the Node set, and read back that no lock is left.
pub async fn clear(adb: &str, udid: &str, pin: &Pin) -> Result<()> {
    let pin = pin.as_str();
    let script = format!(
        "cmd lock_settings clear --old {pin} >/dev/null 2>&1; \
         cmd lock_settings verify >/dev/null 2>&1 && echo @@none || echo @@set"
    );
    if marker(adb, udid, &script).await? != "none" {
        bail!("the device still has a screen lock");
    }
    Ok(())
}

/// What removing the recorded lock did.
#[derive(Debug, PartialEq, Eq)]
pub enum Removed {
    /// No PIN was recorded for the device.
    NoneRecorded,
    /// One was recorded but never reached the device (or something else removed it).
    NotOn,
    Removed,
}

/// Remove the lock the Node recorded for `udid`, if any, and drop the record once the device
/// reads back as unlocked. A device with no record is left alone, whatever lock it has.
pub async fn remove_recorded(adb: &str, udid: &str, locks: &ScreenLocks) -> Result<Removed> {
    let Some(pin) = locks.get(udid) else {
        return Ok(Removed::NoneRecorded);
    };
    match state(adb, udid).await? {
        LockState::None => {
            locks.forget(udid);
            Ok(Removed::NotOn)
        }
        LockState::Unavailable => {
            bail!(
                "the device does not answer `cmd lock_settings`; its screen lock is still recorded"
            )
        }
        LockState::Set => {
            clear(adb, udid, &pin).await?;
            locks.forget(udid);
            Ok(Removed::Removed)
        }
    }
}

/// A fake `adb` whose device keeps its PIN in `<dir>/pin`, answering `cmd lock_settings` as the
/// API 33 emulator did, PIN echoes included, so a test sees whether any reach the Node.
#[cfg(all(test, unix))]
pub(crate) mod fake {
    use std::path::{Path, PathBuf};

    /// A shell function `name` answering `cmd lock_settings ...`, its PIN in `<store>/pin`.
    pub fn lock_settings_function(store: &Path, name: &str) -> String {
        format!(
            r#"{name}() {{
  if [ "$1" = -l ]; then echo "  activity"; [ -f "{s}/no_lock_settings" ] || echo "  lock_settings"; return 0; fi
  [ "$1" = lock_settings ] || return 0
  [ -f "{s}/no_lock_settings" ] && {{ echo "Can't find service: lock_settings"; return 255; }}
  shift
  op="$1"; shift; old=""
  if [ "$1" = --old ]; then old="$2"; shift 2; fi
  pin=""; [ -f "{s}/pin" ] && pin=$(cat "{s}/pin")
  # As the emulator does: --old must match the PIN, and with no lock any --old fails.
  if [ "$old" != "$pin" ]; then
    echo "Old password '$old' didn't match"; return 255
  fi
  case "$op" in
    get-disabled) echo false ;;
    verify) echo "Lock credential verified successfully" ;;
    set-pin) [ -f "{s}/refuse_pin" ] && return 255; printf '%s' "$1" > "{s}/pin"; echo "Pin set to '$1'" ;;
    clear) [ -f "{s}/refuse_clear" ] && return 255; rm -f "{s}/pin"; echo "Lock credential cleared" ;;
  esac
}}"#,
            s = store.display()
        )
    }

    pub struct FakeLockDevice {
        pub adb: PathBuf,
        pub store: PathBuf,
    }

    impl FakeLockDevice {
        pub fn new(dir: &Path) -> FakeLockDevice {
            let store = dir.join("lockdev");
            std::fs::create_dir_all(&store).unwrap();
            let script = format!(
                "#!/bin/sh\n{}\nshift 3\neval \"$*\"\n",
                lock_settings_function(&store, "cmd")
            );
            let adb = dir.join("adb");
            crate::test_support::write_script(&adb, &script);
            FakeLockDevice { adb, store }
        }

        pub fn pin(&self) -> Option<String> {
            std::fs::read_to_string(self.store.join("pin")).ok()
        }

        pub fn flag(&self, name: &str) {
            std::fs::write(self.store.join(name), "").unwrap();
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::fake::FakeLockDevice;
    use super::*;

    #[test]
    fn takes_only_four_to_sixteen_digits_and_never_prints_one() {
        assert!(Pin::parse("1234").is_some());
        assert!(Pin::parse("1234567890123456").is_some());
        for bad in [
            "123",
            "12345678901234567",
            "12a4",
            "1234; reboot",
            "",
            "１２３４",
        ] {
            assert!(Pin::parse(bad).is_none(), "{bad}");
        }
        assert_eq!(format!("{:?}", Pin::parse("2468").unwrap()), "Pin(..)");
    }

    #[tokio::test]
    async fn sets_reads_back_and_removes_only_its_own_pin() {
        let dir = tempfile::tempdir().unwrap();
        let device = FakeLockDevice::new(dir.path());
        let adb = device.adb.to_str().unwrap();
        let locks = ScreenLocks::open(dir.path().join("locks.json"));
        assert_eq!(state(adb, "SER").await.unwrap(), LockState::None);
        assert_eq!(
            remove_recorded(adb, "SER", &locks).await.unwrap(),
            Removed::NoneRecorded
        );

        let pin = Pin::parse("2468").unwrap();
        locks.record("SER", &pin).unwrap();
        set(adb, "SER", &pin).await.unwrap();
        assert_eq!(device.pin().as_deref(), Some("2468"));
        assert_eq!(state(adb, "SER").await.unwrap(), LockState::Set);

        // A restarted Node still knows it, and the file is the owner's alone.
        let reopened = ScreenLocks::open(dir.path().join("locks.json"));
        assert_eq!(reopened.get("SER"), Some(pin));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(dir.path().join("locks.json"))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        assert_eq!(
            remove_recorded(adb, "SER", &reopened).await.unwrap(),
            Removed::Removed
        );
        assert_eq!(device.pin(), None);
        assert_eq!(reopened.get("SER"), None);
    }

    #[tokio::test]
    async fn a_pin_recorded_but_never_set_is_dropped_without_a_guess() {
        let dir = tempfile::tempdir().unwrap();
        let device = FakeLockDevice::new(dir.path());
        let adb = device.adb.to_str().unwrap();
        let locks = ScreenLocks::in_memory();
        locks.record("SER", &Pin::parse("1111").unwrap()).unwrap();
        assert_eq!(
            remove_recorded(adb, "SER", &locks).await.unwrap(),
            Removed::NotOn
        );
        assert_eq!(locks.get("SER"), None);
    }

    #[tokio::test]
    async fn a_failed_removal_keeps_the_record_and_says_nothing_of_the_pin() {
        let dir = tempfile::tempdir().unwrap();
        let device = FakeLockDevice::new(dir.path());
        let adb = device.adb.to_str().unwrap();
        let locks = ScreenLocks::in_memory();
        let pin = Pin::parse("97531").unwrap();
        locks.record("SER", &pin).unwrap();
        set(adb, "SER", &pin).await.unwrap();
        device.flag("refuse_clear");
        let error = remove_recorded(adb, "SER", &locks).await.unwrap_err();
        assert!(!format!("{error:#}").contains("97531"), "{error:#}");
        assert_eq!(locks.get("SER"), Some(pin));
    }

    #[tokio::test]
    async fn a_device_without_lock_settings_is_unavailable() {
        let dir = tempfile::tempdir().unwrap();
        let device = FakeLockDevice::new(dir.path());
        device.flag("no_lock_settings");
        let adb = device.adb.to_str().unwrap();
        assert_eq!(state(adb, "SER").await.unwrap(), LockState::Unavailable);
    }
}
