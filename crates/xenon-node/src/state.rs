use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// What a Node must remember across restarts: its identity, and the newest fencing token it has
/// seen per device, so a restart cannot make it accept a command from a superseded lease.
#[derive(Debug, Default, Clone, Serialize, Deserialize)]
pub struct State {
    pub node_id: Option<String>,
    pub credential: Option<String>,
    #[serde(default)]
    pub newest_tokens: BTreeMap<String, u64>,
    #[serde(skip)]
    path: PathBuf,
}

impl State {
    pub fn load(path: &Path) -> Result<Self> {
        let mut state: State = match std::fs::read_to_string(path) {
            Ok(text) => serde_json::from_str(&text)
                .with_context(|| format!("reading {}", path.display()))?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => State::default(),
            Err(e) => return Err(e).with_context(|| format!("reading {}", path.display())),
        };
        state.path = path.to_path_buf();
        Ok(state)
    }

    /// Write atomically, readable only by this user: the file holds the Node's credential.
    pub fn save(&self) -> Result<()> {
        if let Some(dir) = self.path.parent() {
            std::fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
        }
        let tmp = self.path.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_vec_pretty(self)?)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600))?;
        }
        std::fs::rename(&tmp, &self.path)
            .with_context(|| format!("writing {}", self.path.display()))
    }

    pub fn forget_credential(&mut self) {
        self.credential = None;
    }
}

#[cfg(test)]
mod tests {
    use super::State;

    #[test]
    fn round_trips_through_disk_with_private_permissions() {
        let dir = std::env::temp_dir().join(format!("xenon-node-state-{}", std::process::id()));
        let path = dir.join("node.json");
        let mut state = State::load(&path).unwrap();
        assert!(state.credential.is_none());
        state.node_id = Some("n-1".into());
        state.credential = Some("secret".into());
        state.newest_tokens.insert("pixel".into(), 42);
        state.save().unwrap();

        let again = State::load(&path).unwrap();
        assert_eq!(again.credential.as_deref(), Some("secret"));
        assert_eq!(again.newest_tokens.get("pixel"), Some(&42));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        std::fs::remove_dir_all(dir).unwrap();
    }
}
