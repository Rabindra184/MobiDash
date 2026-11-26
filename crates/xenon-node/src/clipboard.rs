//! `device.clipboard` (docs/adr/0029): read the device's clipboard as plain text.
//!
//! Android 10 and later let only the default input method read the clipboard, so Appium
//! Settings' input method is made the default for the length of one broadcast and the one before
//! it is put back, on every path. Cleanup records `default_input_method` at the grant and
//! restores it too, so a Node that dies in between leaves nothing behind for the next lease.
//! iPhones are not offered this: iOS gives the clipboard only to the app in front, and bringing
//! WebDriverAgent to the front would take the screen from the app under test.

use crate::apps::DeviceLocks;
use crate::device_config::{ensure_settings_app, shell};
use anyhow::{bail, Result};
use base64::Engine;
use serde_json::{json, Map, Value};
use std::path::PathBuf;
use std::sync::Arc;
use tracing::warn;
use xenon_proto::{Command, CommandResult, Platform};

/// The most text a read answers with; longer clipboards are cut (on a character boundary).
pub const MAX_BYTES: usize = 65536;
const IME: &str = "io.appium.settings/.AppiumIME";
const RECEIVER: &str = "io.appium.settings/.receivers.ClipboardReceiver";
const GET_ACTION: &str = "io.appium.settings.clipboard.get";

pub struct Clipboard {
    adb: String,
    settings_apk: Option<PathBuf>,
    locks: Arc<DeviceLocks>,
}

/// The text of the answer to Appium Settings' clipboard broadcast:
/// `Broadcast completed: result=-1, data="<base64>"`. `result=-1` is RESULT_OK; anything else
/// means the read was refused (no focus for the input method, for one).
pub fn parse_broadcast(output: &str) -> Result<String> {
    let Some(line) = output.lines().find(|l| l.contains("Broadcast completed")) else {
        bail!("Appium Settings did not answer the clipboard broadcast");
    };
    if !line.contains("result=-1") {
        bail!(
            "Appium Settings could not read the clipboard ({})",
            line.trim()
        );
    }
    let data = line
        .split_once("data=\"")
        .and_then(|(_, rest)| rest.rsplit_once('"'))
        .map(|(d, _)| d)
        .unwrap_or("");
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data.trim())
        .map_err(|e| anyhow::anyhow!("the clipboard answer is not base64: {e}"))?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

/// Cut `text` to `MAX_BYTES`; true when something was cut.
pub fn limit(mut text: String) -> (String, bool) {
    if text.len() <= MAX_BYTES {
        return (text, false);
    }
    let mut end = MAX_BYTES;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    text.truncate(end);
    (text, true)
}

/// An input method id as `settings` prints it, safe to hand back to `ime set`.
fn component(value: &str) -> Option<&str> {
    let v = value.trim();
    let ok = !v.is_empty()
        && v != "null"
        && v.contains('/')
        && v.chars()
            .all(|c| c.is_ascii_alphanumeric() || "._/$".contains(c));
    ok.then_some(v)
}

impl Clipboard {
    pub fn new(adb: String, settings_apk: Option<PathBuf>, locks: Arc<DeviceLocks>) -> Self {
        Clipboard {
            adb,
            settings_apk,
            locks,
        }
    }

    /// `busy`: an Appium session runs on the device, whose own keyboard switching this would
    /// fight; it reads the clipboard through Appium instead.
    pub async fn run(
        &self,
        command: &Command,
        platform: Option<Platform>,
        busy: bool,
    ) -> CommandResult {
        let id = &command.command_id;
        let udid = &command.device_udid;
        match platform {
            Some(Platform::Android) => {}
            Some(Platform::Ios) => {
                return CommandResult::error(
                    id,
                    "unsupported",
                    "iOS gives the clipboard only to the app in front",
                )
            }
            None => {
                return CommandResult::error(id, "unknown_device", "the device is not attached")
            }
        }
        if busy {
            return CommandResult::error(
                id,
                "busy",
                "an Appium session is running on this device; read the clipboard through it (mobile: getClipboard)",
            );
        }
        let _device = self.locks.lock(udid).await;
        if let Err(f) =
            ensure_settings_app(&self.adb, self.settings_apk.as_ref(), udid, false, false).await
        {
            return CommandResult::error(id, f.code, f.message);
        }
        match self.android_read(udid).await {
            Ok(text) => {
                let (text, truncated) = limit(text);
                CommandResult::ok(id, object(json!({ "text": text, "truncated": truncated })))
            }
            Err(e) => {
                // The reason only: never the clipboard.
                warn!(device = udid, error = %e, "clipboard not read");
                CommandResult::error(id, "clipboard_failed", format!("{e:#}"))
            }
        }
    }

    async fn android_read(&self, udid: &str) -> Result<String> {
        let (adb, settings) = (&self.adb, "settings get secure");
        let previous = shell(adb, udid, &format!("{settings} default_input_method")).await?;
        let enabled = shell(adb, udid, &format!("{settings} enabled_input_methods")).await?;
        let previous = component(&previous).map(String::from);
        let was_enabled = enabled.split(':').any(|m| m.trim() == IME);
        let read = async {
            shell(adb, udid, &format!("ime enable {IME} && ime set {IME}")).await?;
            let out = shell(
                adb,
                udid,
                &format!("am broadcast -n {RECEIVER} -a {GET_ACTION}"),
            )
            .await?;
            parse_broadcast(&out)
        }
        .await;
        // Put the keyboard back whatever happened above.
        let mut restore = Vec::new();
        if let Some(previous) = previous.as_deref().filter(|p| *p != IME) {
            restore.push(format!("ime set {previous}"));
        }
        if !was_enabled {
            restore.push(format!("ime disable {IME}"));
        }
        if !restore.is_empty() {
            if let Err(e) = shell(adb, udid, &restore.join("; ")).await {
                warn!(device = udid, error = %e, "keyboard not put back after a clipboard read; cleanup will");
            }
        }
        read
    }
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

    #[test]
    fn reads_the_text_from_the_broadcast_answer() {
        let ok = "Broadcasting: Intent { act=io.appium.settings.clipboard.get }\n\
                  Broadcast completed: result=-1, data=\"T1JERVItMTIzNCDDqQ==\"\n";
        assert_eq!(parse_broadcast(ok).unwrap(), "ORDER-1234 é");
        let empty = "Broadcast completed: result=-1, data=\"\"\n";
        assert_eq!(parse_broadcast(empty).unwrap(), "");
        assert!(parse_broadcast("Broadcast completed: result=0\n").is_err());
        assert!(parse_broadcast("Error: no receiver\n").is_err());
    }

    #[test]
    fn cuts_a_long_clipboard_on_a_character_boundary() {
        let (text, cut) = limit("é".repeat(MAX_BYTES));
        assert!(cut && text.len() <= MAX_BYTES && text.chars().all(|c| c == 'é'));
        assert_eq!(limit("short".into()), ("short".to_string(), false));
    }

    #[test]
    fn hands_back_only_an_input_method_id() {
        assert_eq!(
            component("com.samsung.android.honeyboard/.service.HoneyBoardService\n"),
            Some("com.samsung.android.honeyboard/.service.HoneyBoardService")
        );
        assert_eq!(component("null"), None);
        assert_eq!(component("a/b; reboot"), None);
    }
}
