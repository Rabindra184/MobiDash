//! `device.screenshot`: capture the screen as PNG and store it as a screenshot artifact of the
//! session that holds the device (docs/adr/0012 says how a Node-made file reaches storage).
//!
//! Android uses `adb exec-out screencap -p`, which needs nothing on the device. iOS asks the
//! device's input runner (ADR-0007) for a full-resolution PNG when a stream has started one, and
//! otherwise the instruments screenshot service (`ios_instruments.rs`, docs/adr/0019), which
//! needs Developer Mode and a phone unlocked since it started. While an Appium session
//! runs on the iPhone and no stream does, its own WebDriverAgent takes the still (XEN-123).

use crate::artifacts::{UploadError, UploadSpec, Uploads};
use crate::ios::InputRunner;
use crate::ios_instruments::{Instruments, InstrumentsError, IosInstruments};
use serde_json::{json, Map, Value};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;
use tokio::process::Command as Process;
use tokio::time::timeout;
use tracing::{info, warn};
use xenon_proto::{ArtifactKind, Command, CommandResult, Platform};

/// `screencap` on a large phone takes about a second; allow for a busy one.
const CAPTURE_TIMEOUT: Duration = Duration::from_secs(20);
/// No phone screen comes near this; anything larger is not a screenshot.
const MAX_BYTES: usize = 64 * 1024 * 1024;
const PNG_SIGNATURE: &[u8] = b"\x89PNG\r\n\x1a\n";

/// Width and height from a PNG's header, or `None` when the bytes are not a PNG.
pub fn png_size(data: &[u8]) -> Option<(u32, u32)> {
    // Signature, then the IHDR chunk: length (4), type (4), width (4), height (4).
    if data.len() < 24 || !data.starts_with(PNG_SIGNATURE) || &data[12..16] != b"IHDR" {
        return None;
    }
    let width = u32::from_be_bytes(data[16..20].try_into().ok()?);
    let height = u32::from_be_bytes(data[20..24].try_into().ok()?);
    (width > 0 && height > 0).then_some((width, height))
}

pub struct Screenshots {
    adb: String,
    uploads: Arc<Uploads>,
    instruments: Arc<dyn Instruments>,
}

/// A temporary file removed when dropped, on every path.
struct TempFile(PathBuf);

impl Drop for TempFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

impl Screenshots {
    pub fn new(adb: String, uploads: Arc<Uploads>) -> Self {
        Screenshots {
            adb,
            uploads,
            instruments: Arc::new(IosInstruments),
        }
    }

    /// Stand in for the iPhone's instruments services (tests).
    pub fn with_instruments(mut self, instruments: Arc<dyn Instruments>) -> Self {
        self.instruments = instruments;
        self
    }

    /// `ios_runner` is the device's running input runner, if a stream started one; `wda_port` the
    /// WebDriverAgent of an Appium session on it, if one runs.
    pub async fn run(
        &self,
        command: &Command,
        platform: Option<Platform>,
        ios_runner: Option<Arc<InputRunner>>,
        wda_port: Option<u16>,
    ) -> CommandResult {
        let id = &command.command_id;
        let udid = &command.device_udid;
        let Some(session_id) = command
            .params
            .get("session_id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            return CommandResult::error(id, "invalid_params", "session_id is required");
        };
        let png = match platform {
            // A simulator answers simctl, booted by the session that holds it (docs/adr/0039).
            Some(Platform::Ios) if crate::simulator::is_simulator(udid) => {
                match crate::simulator::screenshot(udid).await {
                    Ok(png) if png.len() <= MAX_BYTES => png,
                    Ok(_) => {
                        return CommandResult::error(
                            id,
                            "screenshot_failed",
                            "the simulator returned an implausibly large image",
                        )
                    }
                    Err(e) => {
                        warn!(device = udid, error = %e, "screenshot failed");
                        return CommandResult::error(id, "screenshot_failed", format!("{e:#}"));
                    }
                }
            }
            Some(Platform::Android) => match android_png(&self.adb, udid).await {
                Ok(png) => png,
                Err(message) => {
                    warn!(device = udid, error = message, "screenshot failed");
                    return CommandResult::error(id, "screenshot_failed", message);
                }
            },
            Some(Platform::Ios) if ios_runner.is_none() && wda_port.is_some() => {
                match wda_png(wda_port.unwrap_or_default()).await {
                    Ok(png) => png,
                    Err(e) => {
                        warn!(device = udid, error = %e, "screenshot failed");
                        return CommandResult::error(id, "screenshot_failed", format!("{e:#}"));
                    }
                }
            }
            // The stream's runner when one is up, as before; otherwise instruments.
            Some(Platform::Ios) => match ios_runner {
                None => match self.instruments.screenshot(udid).await {
                    Ok(png) if png.len() <= MAX_BYTES => png,
                    Ok(_) => {
                        return CommandResult::error(
                            id,
                            "screenshot_failed",
                            "the phone returned an implausibly large image",
                        )
                    }
                    Err(e) => {
                        warn!(device = udid, error = %e, "screenshot failed");
                        let code = match e {
                            InstrumentsError::Unavailable(_) => "device_unreachable",
                            _ => "screenshot_failed",
                        };
                        return CommandResult::error(id, code, e.to_string());
                    }
                },
                Some(runner) => match timeout(CAPTURE_TIMEOUT, runner.screenshot()).await {
                    Ok(Ok(png)) if png.len() <= MAX_BYTES => png,
                    Ok(Ok(_)) => {
                        return CommandResult::error(
                            id,
                            "screenshot_failed",
                            "the input runner returned an implausibly large image",
                        )
                    }
                    Ok(Err(e)) => {
                        warn!(device = udid, error = %e, "screenshot failed");
                        return CommandResult::error(id, "screenshot_failed", e.to_string());
                    }
                    Err(_) => {
                        return CommandResult::error(
                            id,
                            "screenshot_failed",
                            "the input runner did not answer",
                        )
                    }
                },
            },
            None => {
                return CommandResult::error(id, "device_unreachable", "the device is not attached")
            }
        };
        let Some((width, height)) = png_size(&png) else {
            return CommandResult::error(id, "screenshot_failed", "the capture is not a PNG");
        };

        let file = TempFile(std::env::temp_dir().join(format!(
            "xenon-screenshot-{}.png",
            id.chars()
                .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
                .take(64)
                .collect::<String>()
        )));
        if let Err(e) = tokio::fs::write(&file.0, &png).await {
            return CommandResult::error(id, "screenshot_failed", format!("writing it: {e}"));
        }
        let taken = chrono::Utc::now().format("%Y%m%d-%H%M%S");
        let spec = UploadSpec {
            // From the command id: a replayed command stores the same artifact, not a second one.
            request_id: format!("screenshot:{id}"),
            device_udid: udid.clone(),
            session_id: Some(session_id.to_string()),
            kind: ArtifactKind::Screenshot,
            content_type: "image/png".into(),
            name: Some(format!("screenshot-{taken}.png")),
            path: file.0.clone(),
            media_started_at: None,
        };
        match self.uploads.upload(&spec).await {
            Ok(artifact_id) => {
                info!(
                    device = udid,
                    session = session_id,
                    artifact = artifact_id,
                    width,
                    height,
                    "screenshot stored"
                );
                CommandResult::ok(
                    id,
                    object(json!({
                        "artifact_id": artifact_id,
                        "width": width,
                        "height": height,
                        "size_bytes": png.len(),
                    })),
                )
            }
            Err(UploadError::Refused { code, message }) => {
                CommandResult::error(id, "upload_refused", format!("{code}: {message}"))
            }
            Err(e) => CommandResult::error(id, "upload_failed", e.to_string()),
        }
    }
}

/// `adb exec-out screencap -p`, checked to be a plausible PNG.
pub async fn android_png(adb: &str, udid: &str) -> Result<Vec<u8>, String> {
    let output = timeout(
        CAPTURE_TIMEOUT,
        Process::new(adb)
            .args(["-s", udid, "exec-out", "screencap", "-p"])
            .stdin(Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(|_| "screencap timed out".to_string())?
    .map_err(|e| format!("running adb: {e}"))?;
    // adb writes some failures to stdout with a zero exit, so the bytes are checked too.
    if !output.status.success() || !output.stdout.starts_with(PNG_SIGNATURE) {
        let mut said = String::from_utf8_lossy(&output.stderr).trim().to_string();
        if said.is_empty() {
            said = String::from_utf8_lossy(&output.stdout[..output.stdout.len().min(200)])
                .trim()
                .to_string();
        }
        return Err(format!("screencap failed: {said}"));
    }
    if output.stdout.len() > MAX_BYTES {
        return Err("screencap returned an implausibly large image".into());
    }
    Ok(output.stdout)
}

/// A still from a WebDriverAgent on `port` (`GET /screenshot`, base64 PNG; no session needed).
pub async fn wda_png(port: u16) -> anyhow::Result<Vec<u8>> {
    use base64::Engine;
    let reply = crate::http::request(port, "GET", "/screenshot", None, CAPTURE_TIMEOUT).await?;
    if reply.status != 200 {
        anyhow::bail!("WebDriverAgent answered {}", reply.status);
    }
    let value: Value = serde_json::from_str(&reply.body)?;
    let encoded = value
        .get("value")
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow::anyhow!("WebDriverAgent sent no image"))?;
    if encoded.len() > MAX_BYTES * 4 / 3 + 4 {
        anyhow::bail!("WebDriverAgent returned an implausibly large image");
    }
    let png = base64::engine::general_purpose::STANDARD.decode(encoded)?;
    if !png.starts_with(PNG_SIGNATURE) {
        anyhow::bail!("WebDriverAgent's image is not a PNG");
    }
    Ok(png)
}

fn object(value: Value) -> Map<String, Value> {
    match value {
        Value::Object(map) => map,
        _ => Map::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn png_header(width: u32, height: u32) -> Vec<u8> {
        let mut data = PNG_SIGNATURE.to_vec();
        data.extend(13u32.to_be_bytes());
        data.extend(b"IHDR");
        data.extend(width.to_be_bytes());
        data.extend(height.to_be_bytes());
        data.extend([8, 6, 0, 0, 0]);
        data
    }

    #[test]
    fn reads_the_size_of_a_png() {
        assert_eq!(png_size(&png_header(1008, 2244)), Some((1008, 2244)));
        assert_eq!(png_size(b"error: device offline"), None);
        assert_eq!(png_size(&png_header(0, 10)), None);
        let mut not_ihdr = png_header(1, 1);
        not_ihdr[12..16].copy_from_slice(b"IDAT");
        assert_eq!(png_size(&not_ihdr), None);
    }

    fn command(params: Value) -> Command {
        Command {
            command_id: "c1".into(),
            command_type: xenon_proto::CommandType::DeviceScreenshot,
            device_udid: "SER".into(),
            fencing_token: "5".into(),
            deadline: "2999-01-01T00:00:00Z".into(),
            params: params.as_object().unwrap().clone(),
        }
    }

    /// The iPhone's instruments screenshot service, answering with `answer`.
    struct FakeInstruments(fn() -> Result<Vec<u8>, InstrumentsError>);

    impl Instruments for FakeInstruments {
        fn launch<'a>(
            &'a self,
            _: &'a str,
            _: &'a str,
        ) -> futures_util::future::BoxFuture<'a, Result<u64, InstrumentsError>> {
            unreachable!()
        }
        fn terminate<'a>(
            &'a self,
            _: &'a str,
            _: &'a str,
        ) -> futures_util::future::BoxFuture<'a, Result<bool, InstrumentsError>> {
            unreachable!()
        }
        fn screenshot<'a>(
            &'a self,
            _: &'a str,
        ) -> futures_util::future::BoxFuture<'a, Result<Vec<u8>, InstrumentsError>> {
            Box::pin(async move { (self.0)() })
        }
    }

    #[tokio::test]
    async fn refuses_without_a_session_or_an_attached_device() {
        let shots = Screenshots::new("adb".into(), Arc::new(Uploads::new().unwrap()));
        let missing = shots
            .run(&command(json!({})), Some(Platform::Android), None, None)
            .await;
        assert_eq!(missing.error.unwrap().code, "invalid_params");
        let gone = shots
            .run(&command(json!({ "session_id": "s" })), None, None, None)
            .await;
        assert_eq!(gone.error.unwrap().code, "device_unreachable");
    }

    #[tokio::test]
    async fn an_iphone_without_a_stream_is_captured_through_instruments() {
        let ios = |answer| {
            let shots = Screenshots::new("adb".into(), Arc::new(Uploads::new().unwrap()))
                .with_instruments(Arc::new(FakeInstruments(answer)));
            async move {
                shots
                    .run(
                        &command(json!({ "session_id": "s" })),
                        Some(Platform::Ios),
                        None,
                        None,
                    )
                    .await
                    .error
                    .unwrap()
            }
        };
        // Developer Mode off, or not unlocked since a restart.
        let unmounted = ios(|| Err(InstrumentsError::Unavailable("unlock the phone".into()))).await;
        assert_eq!(unmounted.code, "device_unreachable");
        assert!(
            unmounted.message.contains("unlock"),
            "{}",
            unmounted.message
        );
        // What instruments returned reaches the PNG check.
        let garbage = ios(|| Ok(b"not a png".to_vec())).await;
        assert_eq!(garbage.code, "screenshot_failed");
        assert!(garbage.message.contains("not a PNG"), "{}", garbage.message);
    }

    /// A fake adb whose screencap prints an error on stdout and exits 0, as adb can.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_capture_that_is_not_a_png_fails_cleanly() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let adb = dir.path().join("adb");
        std::fs::write(
            &adb,
            "#!/bin/sh\necho 'error: no devices/emulators found'\n",
        )
        .unwrap();
        std::fs::set_permissions(&adb, std::fs::Permissions::from_mode(0o755)).unwrap();
        let shots = Screenshots::new(adb.display().to_string(), Arc::new(Uploads::new().unwrap()));
        let result = shots
            .run(
                &command(json!({ "session_id": "s" })),
                Some(Platform::Android),
                None,
                None,
            )
            .await;
        let error = result.error.unwrap();
        assert_eq!(error.code, "screenshot_failed");
        assert!(error.message.contains("no devices"), "{}", error.message);
    }
}
