//! The Android agent's APKs on the Node and on a device (ADR-0009, ADR-0049): where they are,
//! which ABIs carry the shaper, and installing them only when they changed.
//!
//! Shared by `run-test` (`native/agent.rs`) and on-phone shaping (`vpn_shaping.rs`). Both keep
//! the same digest file on the device, so neither reinstalls what the other just installed.

use anyhow::{anyhow, bail, Context, Result};
use sha2::Digest;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::process::Command;
use tokio::time::timeout;

pub const PACKAGE: &str = "dev.xenon.agent";
pub const TEST_PACKAGE: &str = "dev.xenon.agent.test";
/// SHA-256 of the agent APKs last installed on the device.
pub const DIGEST_FILE: &str = "/data/local/tmp/xenon-agent.sha256";
const SHAPER_LIB: &str = "libxenon_shaper.so";

/// `XENON_ANDROID_AGENT`: a directory holding agent-debug.apk and agent-debug-androidTest.apk
/// (searched one level down too), by default the repository's build output.
pub fn apk_dir() -> PathBuf {
    std::env::var("XENON_ANDROID_AGENT")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("native/android-agent/agent/build/outputs/apk"))
}

/// The main and test APKs under `dir`.
pub fn apks_in(dir: &Path) -> Result<(PathBuf, PathBuf)> {
    let find = |name: &str| -> Option<PathBuf> {
        [
            dir.join(name),
            dir.join("debug").join(name),
            dir.join("androidTest/debug").join(name),
        ]
        .into_iter()
        .find(|p| p.is_file())
    };
    match (find("agent-debug.apk"), find("agent-debug-androidTest.apk")) {
        (Some(app), Some(test)) => Ok((app, test)),
        _ => bail!(
            "Android agent APKs not found under {} (build native/android-agent, or set XENON_ANDROID_AGENT)",
            dir.display()
        ),
    }
}

pub fn apks() -> Result<(PathBuf, PathBuf)> {
    apks_in(&apk_dir())
}

/// The entry names of a zip file, from its central directory. Enough of the format for an APK:
/// no zip64, no multi-disk archives.
pub fn zip_entries(path: &Path) -> Result<Vec<String>> {
    let mut f = std::fs::File::open(path).with_context(|| format!("opening {}", path.display()))?;
    let len = f.seek(SeekFrom::End(0))?;
    // The end-of-central-directory record is in the last 22 + 65535 bytes (its comment).
    let tail = len.min(22 + 65_535);
    f.seek(SeekFrom::Start(len - tail))?;
    let mut buf = vec![0u8; tail as usize];
    f.read_exact(&mut buf)?;
    let eocd = (0..buf.len().saturating_sub(21))
        .rev()
        .find(|&i| buf[i..i + 4] == [0x50, 0x4b, 0x05, 0x06])
        .ok_or_else(|| anyhow!("{} is not a zip file", path.display()))?;
    let le16 = |b: &[u8], i: usize| u16::from_le_bytes([b[i], b[i + 1]]) as usize;
    let le32 = |b: &[u8], i: usize| u32::from_le_bytes([b[i], b[i + 1], b[i + 2], b[i + 3]]) as u64;
    let count = le16(&buf, eocd + 10);
    let size = le32(&buf, eocd + 12);
    let offset = le32(&buf, eocd + 16);
    if offset + size > len || size > 64 * 1024 * 1024 {
        bail!("{}: central directory out of range", path.display());
    }
    f.seek(SeekFrom::Start(offset))?;
    let mut dir = vec![0u8; size as usize];
    f.read_exact(&mut dir)?;
    let mut names = Vec::with_capacity(count);
    let mut at = 0;
    for _ in 0..count {
        if at + 46 > dir.len() || dir[at..at + 4] != [0x50, 0x4b, 0x01, 0x02] {
            bail!("{}: bad central directory entry", path.display());
        }
        let (n, extra, comment) = (
            le16(&dir, at + 28),
            le16(&dir, at + 30),
            le16(&dir, at + 32),
        );
        let end = at + 46 + n;
        if end > dir.len() {
            bail!("{}: truncated entry name", path.display());
        }
        names.push(String::from_utf8_lossy(&dir[at + 46..end]).into_owned());
        at = end + extra + comment;
    }
    Ok(names)
}

/// The ABIs whose `lib/<abi>/libxenon_shaper.so` the APK carries.
pub fn shaper_abis(apk: &Path) -> Result<Vec<String>> {
    Ok(zip_entries(apk)?
        .into_iter()
        .filter_map(|n| {
            let abi = n
                .strip_prefix("lib/")?
                .strip_suffix(&format!("/{SHAPER_LIB}"))?;
            (!abi.is_empty() && !abi.contains('/')).then(|| abi.to_string())
        })
        .collect())
}

/// The ABIs of the configured agent APK that carry the shaper; empty without one. Read once.
pub fn configured_shaper_abis() -> &'static [String] {
    static ABIS: std::sync::OnceLock<Vec<String>> = std::sync::OnceLock::new();
    ABIS.get_or_init(|| {
        apks()
            .and_then(|(app, _)| shaper_abis(&app))
            .unwrap_or_default()
    })
}

/// The digest the device keeps: both APKs, in order.
pub fn digest_of(app: &Path, test: &Path) -> Result<String> {
    let mut digest = sha2::Sha256::new();
    for apk in [app, test] {
        digest.update(std::fs::read(apk).with_context(|| format!("reading {}", apk.display()))?);
    }
    Ok(format!("{:x}", digest.finalize()))
}

async fn adb(adb: &str, udid: &str, args: &[&str], limit: Duration) -> Result<String> {
    let out = timeout(
        limit,
        Command::new(adb)
            .args(["-s", udid])
            .args(args)
            .stdin(Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(|_| {
        anyhow!(
            "adb {} took over {limit:?} (a dialog on the device may be waiting)",
            args.first().copied().unwrap_or_default()
        )
    })?
    .context("running adb")?;
    let text = format!(
        "{}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    if !out.status.success() || text.contains("Failure [") {
        bail!("adb {} failed: {}", args.join(" "), text.trim());
    }
    Ok(text)
}

/// Whether an install failed because the device holds the agent signed by another key (built
/// on another machine).
pub fn incompatible(error: &str) -> bool {
    error.contains("INSTALL_FAILED_UPDATE_INCOMPATIBLE")
        || error.contains("signatures do not match")
}

/// Installs both APKs unless the device's digest says they are there already. On a signature
/// mismatch it uninstalls Xenon's own two packages and installs again. Each install is bounded
/// by `limit`: a Play Protect dialog blocks it until someone answers on the phone. Returns
/// whether it installed.
pub async fn ensure_installed(
    adb_path: &str,
    udid: &str,
    app: &Path,
    test: &Path,
    limit: Duration,
) -> Result<bool> {
    let digest = digest_of(app, test)?;
    let installed = adb(adb_path, udid, &["shell", "cat", DIGEST_FILE], limit)
        .await
        .unwrap_or_default();
    let present = |pkg: &'static str| {
        let adb_path = adb_path.to_string();
        let udid = udid.to_string();
        async move {
            adb(&adb_path, &udid, &["shell", "pm", "path", pkg], limit)
                .await
                .is_ok_and(|out| out.contains("package:"))
        }
    };
    if installed.trim() == digest && present(PACKAGE).await && present(TEST_PACKAGE).await {
        return Ok(false);
    }
    for apk in [app, test] {
        let path = apk.to_string_lossy();
        match adb(adb_path, udid, &["install", "-r", "-t", &path], limit).await {
            Ok(_) => {}
            Err(e) if incompatible(&format!("{e:#}")) => {
                // Another machine's debug key: these two packages are Xenon's own.
                let _ = adb(adb_path, udid, &["uninstall", TEST_PACKAGE], limit).await;
                let _ = adb(adb_path, udid, &["uninstall", PACKAGE], limit).await;
                adb(adb_path, udid, &["install", "-r", "-t", &path], limit)
                    .await
                    .with_context(|| format!("installing {}", apk.display()))?;
            }
            Err(e) => return Err(e.context(format!("installing {}", apk.display()))),
        }
    }
    adb(
        adb_path,
        udid,
        &["shell", &format!("echo {digest} > {DIGEST_FILE}")],
        limit,
    )
    .await?;
    Ok(true)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// A stored (uncompressed) zip of the given names, written by hand.
    pub(crate) fn zip(path: &Path, names: &[&str]) {
        let mut local = Vec::new();
        let mut central = Vec::new();
        for n in names {
            let offset = local.len() as u32;
            local.extend_from_slice(&[0x50, 0x4b, 0x03, 0x04, 20, 0, 0, 0, 0, 0]);
            local.extend_from_slice(&[0; 16]);
            local.extend_from_slice(&(n.len() as u16).to_le_bytes());
            local.extend_from_slice(&0u16.to_le_bytes());
            local.extend_from_slice(n.as_bytes());
            central.extend_from_slice(&[0x50, 0x4b, 0x01, 0x02, 20, 0, 20, 0, 0, 0, 0, 0]);
            central.extend_from_slice(&[0; 16]);
            central.extend_from_slice(&(n.len() as u16).to_le_bytes());
            central.extend_from_slice(&[0; 12]);
            central.extend_from_slice(&offset.to_le_bytes());
            central.extend_from_slice(n.as_bytes());
        }
        let mut out = local.clone();
        let cd_offset = out.len() as u32;
        out.extend_from_slice(&central);
        out.extend_from_slice(&[0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0]);
        out.extend_from_slice(&(names.len() as u16).to_le_bytes());
        out.extend_from_slice(&(names.len() as u16).to_le_bytes());
        out.extend_from_slice(&(central.len() as u32).to_le_bytes());
        out.extend_from_slice(&cd_offset.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        std::fs::write(path, out).unwrap();
    }

    #[test]
    fn lists_the_shaper_abis_an_apk_carries() {
        let dir = tempfile::tempdir().unwrap();
        let apk = dir.path().join("a.apk");
        zip(
            &apk,
            &[
                "AndroidManifest.xml",
                "classes.dex",
                "lib/arm64-v8a/libxenon_shaper.so",
                "lib/x86_64/libxenon_shaper.so",
                "lib/x86_64/libother.so",
            ],
        );
        assert_eq!(zip_entries(&apk).unwrap().len(), 5);
        assert_eq!(shaper_abis(&apk).unwrap(), vec!["arm64-v8a", "x86_64"]);
        let none = dir.path().join("b.apk");
        zip(&none, &["classes.dex"]);
        assert!(shaper_abis(&none).unwrap().is_empty());
        std::fs::write(dir.path().join("c.apk"), b"not a zip").unwrap();
        assert!(zip_entries(&dir.path().join("c.apk")).is_err());
    }

    #[test]
    fn knows_a_signature_mismatch() {
        assert!(incompatible(
            "adb install failed: Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: Package dev.xenon.agent signatures do not match previously installed version; ignoring!]"
        ));
        assert!(!incompatible(
            "Failure [INSTALL_FAILED_INSUFFICIENT_STORAGE]"
        ));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn installs_by_digest_and_reinstalls_over_another_machines_key() {
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("log");
        let state = dir.path().join("state");
        std::fs::create_dir_all(&state).unwrap();
        // A fake adb: `install` fails once with a signature mismatch while `state/foreign` exists.
        let script = format!(
            r#"#!/bin/sh
shift 2
echo "$*" >> "{log}"
case "$1" in
  install)
    if [ -f "{state}/foreign" ]; then echo "Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: x]"; exit 1; fi
    touch "{state}/installed"; echo Success ;;
  uninstall) rm -f "{state}/foreign"; echo Success ;;
  shell)
    case "$2" in
      cat) cat "{state}/digest" 2>/dev/null ;;
      pm) [ -f "{state}/installed" ] && echo "package:/data/app/x/base.apk" ;;
      *) sh -c "$(echo "$2" | sed 's#{digest_file}#{state}/digest#')" ;;
    esac ;;
esac
"#,
            log = log.display(),
            state = state.display(),
            digest_file = DIGEST_FILE,
        );
        let adb_path = dir.path().join("adb");
        crate::test_support::write_script(&adb_path, &script);
        let (app, test) = (dir.path().join("a.apk"), dir.path().join("t.apk"));
        std::fs::write(&app, b"app").unwrap();
        std::fs::write(&test, b"test").unwrap();
        let adb_path = adb_path.display().to_string();
        let limit = Duration::from_secs(10);
        std::fs::write(state.join("foreign"), "").unwrap();
        assert!(ensure_installed(&adb_path, "S", &app, &test, limit)
            .await
            .unwrap());
        let calls = std::fs::read_to_string(&log).unwrap();
        assert!(calls.contains("uninstall dev.xenon.agent.test"), "{calls}");
        assert!(calls.contains("uninstall dev.xenon.agent\n"), "{calls}");
        assert_eq!(
            std::fs::read_to_string(state.join("digest"))
                .unwrap()
                .trim(),
            digest_of(&app, &test).unwrap()
        );
        // Same APKs: nothing installed.
        std::fs::write(&log, "").unwrap();
        assert!(!ensure_installed(&adb_path, "S", &app, &test, limit)
            .await
            .unwrap());
        assert!(!std::fs::read_to_string(&log)
            .unwrap()
            .contains("install -r"));
    }
}
