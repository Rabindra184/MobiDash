use crate::tls::{identity_paths, load_or_create_identity, HubTls};
use anyhow::{bail, Context, Result};
use std::path::PathBuf;
use tracing::info;

/// Node settings, all from environment variables.
#[derive(Debug, Clone)]
pub struct Config {
    /// WebSocket URL of the Hub's Node endpoint.
    pub hub_url: String,
    pub name: String,
    /// Bootstrap secret, needed only until this Node has its own credential: an organisation's
    /// single-use `xne_…` token, or the Hub's shared XENON_NODE_TOKEN (legacy).
    pub enrollment_token: Option<String>,
    /// How channels to the Hub are opened; for `wss://`, TLS with this Node's client certificate
    /// (`<state>.cert.pem` / `<state>.key.pem`, made on first start; docs/adr/0016).
    pub tls: HubTls,
    /// Where the credential and fencing state are kept between runs.
    pub state_path: PathBuf,
    pub adb: String,
    /// XenonCapture.app (native/ios-capture); without it iOS devices are listed but not streamed.
    pub ios_capture_app: Option<PathBuf>,
    /// xctestrun of the Xenon input runner; without it iOS streams are view-only.
    pub ios_input_xctestrun: Option<PathBuf>,
    /// First local port for input runners; each iOS device uses two from here.
    pub ios_input_port_base: u16,
    /// xctestrun of the WebDriverAgent that iOS WebDriver sessions run on (native/ios-wda);
    /// without it the Node refuses iOS sessions.
    pub ios_wda_xctestrun: Option<PathBuf>,
    /// `iproxy` binary, forwarding a local port to WebDriverAgent on the iPhone.
    pub iproxy: String,
    /// Appium binary started per automation session.
    pub appium: String,
    /// Extra Appium arguments, e.g. "--use-plugins xenon-orchestrator".
    pub appium_args: Vec<String>,
    /// `ideviceinstaller` binary, used by iOS cleanup.
    pub ideviceinstaller: String,
    /// Package or bundle ids cleanup never removes or clears (`*` suffix: prefix match).
    pub cleanup_keep: Vec<String>,
    /// The Appium Settings APK (`io.appium.settings`), which sets an Android device's locale and
    /// simulated location (docs/adr/0022). `XENON_ANDROID_SETTINGS_APK`, else the copy Appium's
    /// UiAutomator2 driver installed under `~/.appium`; without one, neither is offered.
    pub android_settings_apk: Option<PathBuf>,
}

impl Config {
    pub fn from_env() -> Result<Self> {
        let hub = std::env::var("XENON_HUB_URL").context("XENON_HUB_URL is required")?;
        let name = match std::env::var("XENON_NODE_NAME") {
            Ok(name) if !name.is_empty() => name,
            _ => hostname()?,
        };
        let state_path = match std::env::var("XENON_NODE_STATE") {
            Ok(path) if !path.is_empty() => PathBuf::from(path),
            _ => {
                let home =
                    std::env::var("HOME").context("HOME is not set; set XENON_NODE_STATE")?;
                PathBuf::from(home)
                    .join(".xenon")
                    .join(format!("node-{name}.json"))
            }
        };
        let hub_url = node_endpoint(&hub)?;
        let tls = if hub_url.starts_with("wss://") {
            let (cert, key) = identity_paths(&state_path);
            let identity = load_or_create_identity(&cert, &key, &name)?;
            info!(certificate_sha256 = identity.sha256(), path = %cert.display(), "Node client certificate");
            HubTls::new(identity, path_var("XENON_HUB_CA_FILE").as_deref())?
        } else {
            HubTls::plain()
        };
        Ok(Config {
            hub_url,
            tls,
            name,
            enrollment_token: std::env::var("XENON_ENROLLMENT_TOKEN")
                .ok()
                .filter(|t| !t.is_empty()),
            state_path,
            adb: std::env::var("XENON_ADB").unwrap_or_else(|_| "adb".to_string()),
            ios_capture_app: path_var("XENON_IOS_CAPTURE_APP"),
            ios_input_xctestrun: path_var("XENON_IOS_INPUT_XCTESTRUN"),
            ios_input_port_base: std::env::var("XENON_IOS_INPUT_PORT_BASE")
                .ok()
                .and_then(|p| p.parse().ok())
                .unwrap_or(8200),
            ios_wda_xctestrun: path_var("XENON_IOS_WDA_XCTESTRUN"),
            iproxy: std::env::var("XENON_IPROXY").unwrap_or_else(|_| "iproxy".to_string()),
            appium: std::env::var("XENON_APPIUM").unwrap_or_else(|_| "appium".to_string()),
            appium_args: std::env::var("XENON_APPIUM_ARGS")
                .map(|a| a.split_whitespace().map(String::from).collect())
                .unwrap_or_default(),
            ideviceinstaller: std::env::var("XENON_IDEVICEINSTALLER")
                .unwrap_or_else(|_| "ideviceinstaller".to_string()),
            cleanup_keep: std::env::var("XENON_CLEANUP_KEEP")
                .map(|k| {
                    k.split(',')
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(String::from)
                        .collect()
                })
                .unwrap_or_default(),
            android_settings_apk: path_var("XENON_ANDROID_SETTINGS_APK").or_else(|| {
                let home = PathBuf::from(std::env::var("HOME").ok()?);
                let apk = home.join(APPIUM_SETTINGS_APK);
                apk.is_file().then_some(apk)
            }),
        })
    }
}

/// Where Appium's UiAutomator2 driver keeps the Appium Settings APK, under the home directory.
const APPIUM_SETTINGS_APK: &str = ".appium/node_modules/appium-uiautomator2-driver/node_modules/io.appium.settings/apks/settings_apk-debug.apk";

/// Accept the Hub's base URL in any of its usual forms and point it at the Node endpoint.
pub fn node_endpoint(hub: &str) -> Result<String> {
    let hub = hub.trim().trim_end_matches('/');
    let (scheme, rest) = hub
        .split_once("://")
        .context("XENON_HUB_URL must include a scheme")?;
    let scheme = match scheme {
        "http" | "ws" => "ws",
        "https" | "wss" => "wss",
        other => bail!("unsupported XENON_HUB_URL scheme {other:?}"),
    };
    let has_path = rest.contains('/');
    Ok(if has_path {
        format!("{scheme}://{rest}")
    } else {
        format!("{scheme}://{rest}{}", xenon_proto::NODE_WS_PATH)
    })
}

fn path_var(name: &str) -> Option<PathBuf> {
    std::env::var(name)
        .ok()
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

fn hostname() -> Result<String> {
    let output = std::process::Command::new("hostname")
        .output()
        .context("running hostname")?;
    let name = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if name.is_empty() {
        bail!("could not determine a Node name; set XENON_NODE_NAME");
    }
    Ok(name)
}

#[cfg(test)]
mod tests {
    use super::node_endpoint;

    #[test]
    fn normalizes_hub_urls() {
        assert_eq!(
            node_endpoint("http://hub:4723").unwrap(),
            "ws://hub:4723/ws/nodes"
        );
        assert_eq!(
            node_endpoint("https://hub.example.com/").unwrap(),
            "wss://hub.example.com/ws/nodes"
        );
        assert_eq!(
            node_endpoint("ws://127.0.0.1:4723/ws/nodes").unwrap(),
            "ws://127.0.0.1:4723/ws/nodes"
        );
        assert!(node_endpoint("hub:4723").is_err());
        assert!(node_endpoint("ftp://hub").is_err());
    }
}
