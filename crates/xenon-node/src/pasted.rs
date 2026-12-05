//! Which devices had text pasted into them through Remote control, and so have it to be cleared
//! from their clipboard at cleanup (docs/adr/0029). Kept on disk: a Node restarted between a
//! paste and its lease's end must not hand the text to the next user. Never the text itself.

use anyhow::{Context, Result};
use std::collections::BTreeSet;
use std::path::PathBuf;
use std::sync::Mutex;
use tracing::warn;

pub struct Pastes {
    path: Option<PathBuf>,
    devices: Mutex<BTreeSet<String>>,
}

impl Pastes {
    /// Read from `path` if it exists.
    pub fn open(path: PathBuf) -> Pastes {
        let devices = match std::fs::read_to_string(&path) {
            Ok(text) => serde_json::from_str(&text).map_err(anyhow::Error::from),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(BTreeSet::new()),
            Err(e) => Err(e.into()),
        }
        .unwrap_or_else(|e: anyhow::Error| {
            warn!(error = %e, path = %path.display(), "cannot read which devices were pasted into; their clipboards will not be overwritten");
            BTreeSet::new()
        });
        Pastes {
            path: Some(path),
            devices: Mutex::new(devices),
        }
    }

    /// Not written anywhere (tests and tools without Node state).
    pub fn in_memory() -> Pastes {
        Pastes {
            path: None,
            devices: Mutex::default(),
        }
    }

    pub fn contains(&self, udid: &str) -> bool {
        self.devices.lock().unwrap().contains(udid)
    }

    /// Record that `udid` is about to be pasted into; an error means it is not on disk, and
    /// nothing must be pasted.
    pub fn record(&self, udid: &str) -> Result<()> {
        let mut all = self.devices.lock().unwrap();
        if !all.insert(udid.to_string()) {
            return Ok(());
        }
        if let Err(e) = self.write(&all) {
            all.remove(udid);
            return Err(e);
        }
        Ok(())
    }

    /// Drop the record once the clipboard is cleared.
    pub fn forget(&self, udid: &str) {
        let mut all = self.devices.lock().unwrap();
        if all.remove(udid) {
            if let Err(e) = self.write(&all) {
                warn!(error = %e, "could not persist the pasted devices");
            }
        }
    }

    /// Called with the lock held.
    fn write(&self, all: &BTreeSet<String>) -> Result<()> {
        let Some(path) = &self.path else {
            return Ok(());
        };
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let tmp = path.with_extension(format!("json.{}.tmp", std::process::id()));
        {
            use std::io::Write;
            let mut file = std::fs::File::create(&tmp)
                .with_context(|| format!("writing {}", tmp.display()))?;
            file.write_all(&serde_json::to_vec_pretty(all)?)?;
            file.sync_all()?;
        }
        std::fs::rename(&tmp, path).with_context(|| format!("writing {}", path.display()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_pasted_device_is_remembered_across_a_restart_until_cleared() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("node.pasted.json");
        let pastes = Pastes::open(path.clone());
        assert!(!pastes.contains("SER"));
        pastes.record("SER").unwrap();
        assert!(Pastes::open(path.clone()).contains("SER"));
        pastes.forget("SER");
        assert!(!Pastes::open(path).contains("SER"));
    }

    #[test]
    fn a_record_that_cannot_be_written_is_an_error_so_nothing_is_pasted() {
        let dir = tempfile::tempdir().unwrap();
        // A directory where the file should be.
        let pastes = Pastes::open(dir.path().to_path_buf());
        assert!(pastes.record("SER").is_err());
        assert!(!pastes.contains("SER"));
    }
}
