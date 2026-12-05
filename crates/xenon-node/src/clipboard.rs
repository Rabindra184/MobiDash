//! `device.clipboard` (docs/adr/0029): read the device's clipboard as plain text.
//!
//! Android 10 and later let only the default input method read the clipboard, so Appium
//! Settings' input method is made the default for the length of one broadcast and the one before
//! it is put back, on every path. Cleanup records `default_input_method` at the grant and
//! restores it too, so a Node that dies in between leaves nothing behind for the next lease.
//!
//! An iPhone's is read through CoreDevice (`ios_pasteboard.rs`), whatever app is in front. It
//! outlives leases, so the Node empties it when it grants one and reads it only under a lease it
//! emptied it for: nothing the lease before copied can be read.

use crate::apps::DeviceLocks;
use crate::device_config::{ensure_settings_app, shell};
use crate::ios_pasteboard::{IosPasteboard, Pasteboard};
use anyhow::{bail, Result};
use base64::Engine;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::Poll;
use tokio::sync::OwnedMutexGuard;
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
    pasteboard: Arc<dyn Pasteboard>,
    emptied: Mutex<HashMap<String, Slot>>,
}

/// The fencing token an iPhone's clipboard was last emptied for. Held while a grant empties it.
type Slot = Arc<tokio::sync::Mutex<Option<u64>>>;

/// A grant's place in line for an iPhone's clipboard.
pub type Turn = Pin<Box<dyn Future<Output = OwnedMutexGuard<Option<u64>>> + Send>>;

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
            pasteboard: Arc::new(IosPasteboard),
            emptied: Mutex::default(),
        }
    }

    /// Another way to the iPhone's pasteboard, for tests.
    pub fn with_pasteboard(mut self, pasteboard: Arc<dyn Pasteboard>) -> Self {
        self.pasteboard = pasteboard;
        self
    }

    fn slot(&self, udid: &str) -> Slot {
        let mut slots = self.emptied.lock().unwrap();
        slots.entry(udid.to_string()).or_default().clone()
    }

    /// Take a place in line for the iPhone's clipboard before its grant is answered, so a read of
    /// the new lease waits for the clear; pass what this returns to `clear_for_grant`. It does not
    /// wait for its turn: a slow call of the lease before must not hold up the grant's answer,
    /// which the Hub gives seconds.
    pub async fn begin_grant(&self, udid: &str) -> Turn {
        let mut turn: Turn = Box::pin(self.slot(udid).lock_owned());
        // Polled once, which is what joins the queue.
        match futures_util::poll!(turn.as_mut()) {
            Poll::Ready(emptied) => Box::pin(std::future::ready(emptied)),
            Poll::Pending => turn,
        }
    }

    /// Empty the iPhone's clipboard for the lease with `token`. A grant sent again for the same
    /// lease leaves what its user copied. A failure leaves the lease without clipboard reads.
    pub async fn clear_for_grant(&self, udid: &str, token: u64, turn: Turn) {
        let mut emptied = turn.await;
        if *emptied == Some(token) {
            return;
        }
        *emptied = None;
        match self.pasteboard.clear(udid).await {
            Ok(()) => *emptied = Some(token),
            Err(e) => {
                warn!(device = udid, error = %e, "clipboard not emptied at the grant; it will not be read")
            }
        }
    }

    async fn iphone_read(&self, command: &Command) -> CommandResult {
        let id = &command.command_id;
        let udid = &command.device_udid;
        if crate::simulator::is_simulator(udid) {
            return CommandResult::error(
                id,
                "unsupported",
                "a simulator's clipboard is not read here",
            );
        }
        let slot = self.slot(udid);
        let emptied = slot.lock().await;
        let token = command.fencing_token();
        if *emptied != Some(token) {
            return CommandResult::error(
                id,
                "clipboard_failed",
                "the clipboard was not emptied when this lease started, so it is not read",
            );
        }
        answer(id, udid, self.pasteboard.read_text(udid).await)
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
            // Reading an iPhone's disturbs nothing, so an Appium session does not refuse it.
            Some(Platform::Ios) => return self.iphone_read(command).await,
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
        answer(id, udid, self.android_read(udid).await)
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

fn answer(id: &str, udid: &str, read: Result<String>) -> CommandResult {
    match read {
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

fn object(value: Value) -> Map<String, Value> {
    match value {
        Value::Object(map) => map,
        _ => Map::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use xenon_proto::CommandStatus;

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

    use crate::ios_pasteboard::Pasteboard;
    use futures_util::future::BoxFuture;
    use std::sync::Mutex;

    /// An iPhone's pasteboard in memory.
    #[derive(Default)]
    struct FakePasteboard {
        text: Mutex<String>,
        clears: Mutex<u32>,
        clear_fails: bool,
    }

    impl Pasteboard for FakePasteboard {
        fn read_text<'a>(&'a self, _udid: &'a str) -> BoxFuture<'a, Result<String>> {
            Box::pin(async move { Ok(self.text.lock().unwrap().clone()) })
        }
        fn clear<'a>(&'a self, _udid: &'a str) -> BoxFuture<'a, Result<()>> {
            Box::pin(async move {
                if self.clear_fails {
                    bail!("no pasteboard service");
                }
                *self.clears.lock().unwrap() += 1;
                self.text.lock().unwrap().clear();
                Ok(())
            })
        }
    }

    fn iphones(pasteboard: &Arc<FakePasteboard>) -> Clipboard {
        Clipboard::new("adb".into(), None, Arc::default()).with_pasteboard(pasteboard.clone())
    }

    fn read(udid: &str, token: u64) -> Command {
        serde_json::from_value(json!({
            "command_id": "c1",
            "command_type": "device.clipboard",
            "device_udid": udid,
            "fencing_token": token.to_string(),
            "deadline": "2099-01-01T00:00:00Z",
            "params": {},
        }))
        .unwrap()
    }

    async fn grant(clipboard: &Clipboard, udid: &str, token: u64) {
        let slot = clipboard.begin_grant(udid).await;
        clipboard.clear_for_grant(udid, token, slot).await;
    }

    #[tokio::test]
    async fn an_iphone_is_emptied_at_the_grant_and_then_read_for_that_lease() {
        let pasteboard = Arc::new(FakePasteboard::default());
        *pasteboard.text.lock().unwrap() = "the last user's one-time code".into();
        let clipboard = iphones(&pasteboard);
        grant(&clipboard, "IPHONE-1", 7).await;
        assert_eq!(*pasteboard.text.lock().unwrap(), "");
        *pasteboard.text.lock().unwrap() = "ORDER-1234 é".into();
        let result = clipboard
            .run(&read("IPHONE-1", 7), Some(Platform::Ios), false)
            .await;
        assert_eq!(result.status, CommandStatus::Ok, "{result:?}");
        let answer = Value::Object(result.result.unwrap());
        assert_eq!(
            answer,
            json!({ "text": "ORDER-1234 é", "truncated": false })
        );
    }

    #[tokio::test]
    async fn an_iphone_that_was_not_emptied_for_this_lease_is_not_read() {
        let pasteboard = Arc::new(FakePasteboard::default());
        *pasteboard.text.lock().unwrap() = "someone else's".into();
        let clipboard = iphones(&pasteboard);
        // No grant seen (a restarted Node), then a grant of another lease.
        for token in [None, Some(6)] {
            if let Some(token) = token {
                grant(&clipboard, "IPHONE-2", token).await;
                *pasteboard.text.lock().unwrap() = "someone else's".into();
            }
            let result = clipboard
                .run(&read("IPHONE-2", 7), Some(Platform::Ios), false)
                .await;
            assert_eq!(result.status, CommandStatus::Error);
            assert_eq!(result.error.unwrap().code, "clipboard_failed");
            assert!(result.result.is_none());
        }
    }

    #[tokio::test]
    async fn a_clear_that_fails_leaves_the_lease_without_clipboard_reads() {
        let pasteboard = Arc::new(FakePasteboard {
            clear_fails: true,
            ..Default::default()
        });
        let clipboard = iphones(&pasteboard);
        grant(&clipboard, "IPHONE-3", 7).await;
        let result = clipboard
            .run(&read("IPHONE-3", 7), Some(Platform::Ios), false)
            .await;
        assert_eq!(result.error.unwrap().code, "clipboard_failed");
    }

    #[tokio::test]
    async fn a_repeated_grant_of_the_same_lease_keeps_what_its_user_copied() {
        let pasteboard = Arc::new(FakePasteboard::default());
        let clipboard = iphones(&pasteboard);
        grant(&clipboard, "IPHONE-4", 7).await;
        *pasteboard.text.lock().unwrap() = "mine".into();
        grant(&clipboard, "IPHONE-4", 7).await;
        assert_eq!(*pasteboard.clears.lock().unwrap(), 1);
        assert_eq!(*pasteboard.text.lock().unwrap(), "mine");
    }

    #[tokio::test]
    async fn a_read_that_arrives_during_the_clear_waits_for_it() {
        let pasteboard = Arc::new(FakePasteboard::default());
        *pasteboard.text.lock().unwrap() = "the last user's".into();
        let clipboard = Arc::new(iphones(&pasteboard));
        let slot = clipboard.begin_grant("IPHONE-5").await;
        let reader = clipboard.clone();
        let pending = tokio::spawn(async move {
            reader
                .run(&read("IPHONE-5", 7), Some(Platform::Ios), false)
                .await
        });
        tokio::task::yield_now().await;
        assert!(!pending.is_finished());
        clipboard.clear_for_grant("IPHONE-5", 7, slot).await;
        let result = pending.await.unwrap();
        assert_eq!(result.result.unwrap()["text"], "");
    }

    #[tokio::test]
    async fn a_grant_never_waits_for_a_slow_call_of_the_lease_before() {
        let pasteboard = Arc::new(FakePasteboard::default());
        let clipboard = Arc::new(iphones(&pasteboard));
        // The lease before still holds the phone: a read or a clear that has not answered.
        let busy = clipboard.slot("IPHONE-6").lock_owned().await;
        let slot = tokio::time::timeout(
            std::time::Duration::from_secs(1),
            clipboard.begin_grant("IPHONE-6"),
        )
        .await
        .expect("the grant's answer waited for the earlier call");
        // A read of the new lease still lines up behind its clear.
        let reader = clipboard.clone();
        let pending = tokio::spawn(async move {
            reader
                .run(&read("IPHONE-6", 8), Some(Platform::Ios), false)
                .await
        });
        tokio::task::yield_now().await;
        drop(busy);
        tokio::task::yield_now().await;
        assert!(!pending.is_finished());
        clipboard.clear_for_grant("IPHONE-6", 8, slot).await;
        assert_eq!(pending.await.unwrap().status, CommandStatus::Ok);
    }

    #[tokio::test]
    async fn a_simulator_has_no_clipboard_to_read() {
        crate::simulator::mark_for_test("SIM-CLIP");
        let clipboard = iphones(&Arc::default());
        let result = clipboard
            .run(&read("SIM-CLIP", 7), Some(Platform::Ios), false)
            .await;
        assert_eq!(result.error.unwrap().code, "unsupported");
    }
}
