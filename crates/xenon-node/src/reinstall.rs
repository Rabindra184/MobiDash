//! Fetching an app's build from the Hub's app library during cleanup (docs/adr/0013): on an
//! iPhone, the data of an app that is not development-signed can only be cleared by uninstalling
//! the app and installing the same build again, and only the Hub has that build.
//!
//! The Node asks for one installed app at a time (`app.reinstall_request`); the Hub answers with
//! a short-lived signed download for the organisation's build of exactly that version, or says it
//! has none. The file is fetched and its size and SHA-256 checked before cleanup removes anything.
//! The signed URL is a bearer secret: never logged, and stripped from every error.

use crate::apps::{fetch_verified, TempFile};
use anyhow::{anyhow, bail, Result};
use futures_util::future::BoxFuture;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use tokio::sync::{mpsc, oneshot};
use tokio::time::timeout;
use tracing::warn;
use xenon_proto::{AppReinstallRequest, Body, HubAppReinstall, ReinstallStatus};

/// The Hub answers from its database and signs one URL.
const ANSWER_TIMEOUT: Duration = Duration::from_secs(20);

/// An installed app, as the Hub's library identifies a build.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Installed {
    pub package_id: String,
    pub version: Option<String>,
    pub build_number: Option<String>,
}

/// The answer to "is there a build of this app to reinstall?".
pub enum Fetched {
    /// The verified file, deleted when dropped.
    Build(TempFile),
    /// No build for this device; the reason is the Hub's.
    None(String),
}

/// Where cleanup gets builds from, so tests can stand in for the Hub.
pub trait BuildSource: Send + Sync {
    /// `command_id` is the `device.cleanup` command being carried out.
    fn fetch<'a>(
        &'a self,
        command_id: &'a str,
        udid: &'a str,
        app: &'a Installed,
    ) -> BoxFuture<'a, Result<Fetched>>;
}

/// Builds from the Hub, over the Node's connection to it. The connection loop calls
/// [`HubBuilds::attach`] when a connection is up, [`HubBuilds::deliver`] for every
/// `hub.app_reinstall`, and [`HubBuilds::detach`] when it ends.
pub struct HubBuilds {
    outgoing: Mutex<Option<mpsc::Sender<Body>>>,
    waiting: Mutex<HashMap<String, oneshot::Sender<HubAppReinstall>>>,
    client: reqwest::Client,
    /// Private directory the builds are downloaded into.
    dir: PathBuf,
}

impl HubBuilds {
    pub fn new(dir: PathBuf) -> Result<Self> {
        Ok(HubBuilds {
            outgoing: Mutex::new(None),
            waiting: Mutex::new(HashMap::new()),
            client: crate::artifacts::client().map_err(|e| anyhow!("{e}"))?,
            dir,
        })
    }

    pub fn attach(&self, outgoing: mpsc::Sender<Body>) {
        *self.outgoing.lock().unwrap() = Some(outgoing);
    }

    /// The connection ended: every waiting request fails (its sender is dropped).
    pub fn detach(&self) {
        *self.outgoing.lock().unwrap() = None;
        self.waiting.lock().unwrap().clear();
    }

    /// Hand a `hub.app_reinstall` to the request waiting for it; an unexpected one is dropped.
    pub fn deliver(&self, answer: HubAppReinstall) {
        match self.waiting.lock().unwrap().remove(&answer.request_id) {
            Some(waiter) => {
                let _ = waiter.send(answer);
            }
            None => warn!(
                request_id = answer.request_id,
                "hub.app_reinstall for no pending request"
            ),
        }
    }

    async fn ask(&self, command_id: &str, udid: &str, app: &Installed) -> Result<HubAppReinstall> {
        // Unique per question, and nothing the Hub or a user chose.
        let request_id: String = Sha256::digest(
            format!(
                "{command_id}\n{udid}\n{}\n{:?}",
                app.package_id,
                std::time::Instant::now()
            )
            .as_bytes(),
        )
        .iter()
        .take(16)
        .map(|b| format!("{b:02x}"))
        .collect();
        let outgoing = self.outgoing.lock().unwrap().clone();
        let Some(outgoing) = outgoing else {
            bail!("the Hub is not connected");
        };
        let (tx, rx) = oneshot::channel();
        self.waiting.lock().unwrap().insert(request_id.clone(), tx);
        let request = Body::AppReinstallRequest(AppReinstallRequest {
            request_id: request_id.clone(),
            device_udid: udid.to_string(),
            command_id: command_id.to_string(),
            package_id: app.package_id.clone(),
            version: app.version.clone(),
            build_number: app.build_number.clone(),
        });
        let answer = async {
            outgoing
                .send(request)
                .await
                .map_err(|_| anyhow!("the Hub connection closed"))?;
            timeout(ANSWER_TIMEOUT, rx)
                .await
                .map_err(|_| anyhow!("the Hub did not answer"))?
                .map_err(|_| anyhow!("the Hub connection closed"))
        }
        .await;
        self.waiting.lock().unwrap().remove(&request_id);
        answer
    }
}

impl BuildSource for HubBuilds {
    fn fetch<'a>(
        &'a self,
        command_id: &'a str,
        udid: &'a str,
        app: &'a Installed,
    ) -> BoxFuture<'a, Result<Fetched>> {
        Box::pin(async move {
            let answer = self.ask(command_id, udid, app).await?;
            let build = match (answer.status, answer.app) {
                (ReinstallStatus::Ok, Some(build)) => build,
                (ReinstallStatus::Ok, None) => bail!("the Hub named no build"),
                (ReinstallStatus::None, _) => {
                    return Ok(Fetched::None(
                        answer.reason.unwrap_or_else(|| "no build".into()),
                    ))
                }
                (ReinstallStatus::Error, _) => bail!(
                    "the Hub refused: {}",
                    answer
                        .error
                        .map(|e| format!("{}: {}", e.code, e.message))
                        .unwrap_or_else(|| "no reason given".into())
                ),
            };
            std::fs::create_dir_all(&self.dir)
                .map_err(|e| anyhow!("cannot create {}: {e}", self.dir.display()))?;
            let path = build_path(&self.dir, command_id, udid, &app.package_id);
            let _ = std::fs::remove_file(&path);
            let file = TempFile::new(path);
            fetch_verified(
                &self.client,
                &build.download.url,
                build.size_bytes,
                &build.sha256,
                file.path(),
            )
            .await
            .map_err(|message| anyhow!("{message}"))?;
            Ok(Fetched::Build(file))
        })
    }
}

/// Where one cleanup keeps one app's build while it reinstalls it. Its own file per cleanup
/// command, device and app: two iPhones on a Node may be reinstalling the same build at once, and
/// neither may delete the file the other is about to install. Never a name the Hub or a user
/// chose.
fn build_path(dir: &Path, command_id: &str, udid: &str, package_id: &str) -> PathBuf {
    let name: String = Sha256::digest(format!("{command_id}\n{udid}\n{package_id}").as_bytes())
        .iter()
        .take(12)
        .map(|b| format!("{b:02x}"))
        .collect();
    dir.join(format!("{name}.ipa"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[test]
    fn each_cleanup_device_and_app_downloads_to_its_own_file() {
        let dir = Path::new("/builds");
        let path = build_path(dir, "cleanup:1", "PHONE-A", "com.corp.beta");
        assert_eq!(
            path,
            build_path(dir, "cleanup:1", "PHONE-A", "com.corp.beta")
        );
        assert_eq!(path.parent(), Some(dir));
        // The same build for another phone, another round or another app is another file.
        for other in [
            build_path(dir, "cleanup:2", "PHONE-B", "com.corp.beta"),
            build_path(dir, "cleanup:1", "PHONE-B", "com.corp.beta"),
            build_path(dir, "cleanup:2", "PHONE-A", "com.corp.beta"),
            build_path(dir, "cleanup:1", "PHONE-A", "com.corp.other"),
        ] {
            assert_ne!(path, other);
        }
        let name = path.file_name().unwrap().to_str().unwrap();
        assert!(!name.contains("corp") && !name.contains("PHONE"), "{name}");
    }

    fn app() -> Installed {
        Installed {
            package_id: "com.corp.beta".into(),
            version: Some("2.4.1".into()),
            build_number: Some("241".into()),
        }
    }

    /// A Hub that answers each request with `answer`.
    fn hub(
        builds: &Arc<HubBuilds>,
        answer: impl Fn(&AppReinstallRequest) -> Option<HubAppReinstall> + Send + 'static,
    ) -> mpsc::UnboundedReceiver<AppReinstallRequest> {
        let (tx, mut rx) = mpsc::channel(8);
        let (seen_tx, seen_rx) = mpsc::unbounded_channel();
        builds.attach(tx);
        let builds = builds.clone();
        tokio::spawn(async move {
            while let Some(Body::AppReinstallRequest(request)) = rx.recv().await {
                let _ = seen_tx.send(request.clone());
                if let Some(answer) = answer(&request) {
                    builds.deliver(answer);
                }
            }
        });
        seen_rx
    }

    fn builds() -> (Arc<HubBuilds>, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        (
            Arc::new(HubBuilds::new(dir.path().join("builds")).unwrap()),
            dir,
        )
    }

    #[tokio::test]
    async fn asks_the_hub_for_exactly_the_installed_build() {
        let (builds, _dir) = builds();
        let mut seen = hub(&builds, |request| {
            Some(HubAppReinstall {
                request_id: request.request_id.clone(),
                status: ReinstallStatus::None,
                reason: Some("no build of com.corp.beta with that version".into()),
                app: None,
                error: None,
            })
        });
        let answer = builds.fetch("cleanup:7", "UDID", &app()).await.unwrap();
        assert!(matches!(answer, Fetched::None(reason) if reason.contains("no build")));
        let request = seen.recv().await.unwrap();
        assert_eq!(request.command_id, "cleanup:7");
        assert_eq!(request.device_udid, "UDID");
        assert_eq!(request.package_id, "com.corp.beta");
        assert_eq!(request.version.as_deref(), Some("2.4.1"));
        assert_eq!(request.build_number.as_deref(), Some("241"));
    }

    #[tokio::test]
    async fn a_refusal_or_a_lost_hub_is_an_error_not_a_build() {
        let (builds, _dir) = builds();
        let _seen = hub(&builds, |request| {
            Some(HubAppReinstall {
                request_id: request.request_id.clone(),
                status: ReinstallStatus::Error,
                reason: None,
                app: None,
                error: Some(xenon_proto::CommandError {
                    code: "not_cleaning".into(),
                    message: "the device is not in that cleanup round".into(),
                }),
            })
        });
        let error = builds
            .fetch("cleanup:7", "UDID", &app())
            .await
            .err()
            .unwrap();
        assert!(error.to_string().contains("not_cleaning"), "{error}");

        builds.detach();
        let error = builds
            .fetch("cleanup:7", "UDID", &app())
            .await
            .err()
            .unwrap();
        assert_eq!(error.to_string(), "the Hub is not connected");
    }
}
