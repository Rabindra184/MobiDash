//! An iPhone's pasteboard through CoreDevice (docs/adr/0029): CoreDeviceProxy over usbmuxd, the
//! `idevice` crate's user-space TCP stack, RSD, then `com.apple.coredevice.pasteboardservice`.
//! No XCTest runner, no `devicectl` and no root; the app in front stays in front.
//!
//! Measured on an iPhone18,2 (iOS 27.2.1, Developer Mode on): connecting about 70 ms, a read
//! 10–175 ms, a write about 30 ms; text copied in Safari was read back exactly, and text written
//! here pasted into Safari exactly (spikes/ios-pasteboard-conditions).

use anyhow::{anyhow, bail, Context, Result};
use futures_util::future::BoxFuture;
use idevice::core_device::{PasteboardPayload, PasteboardServiceClient, PasteboardSnapshot};
use idevice::core_device_proxy::CoreDeviceProxy;
use idevice::provider::RsdProvider;
use idevice::rsd::RsdHandshake;
use idevice::{IdeviceService, RsdService};
use std::time::Duration;
use tokio::sync::oneshot;

/// The whole of one call, connecting included. A wedged pasteboard daemon never answers (go-ios
/// reports that only a restart of the phone recovers it).
const CALL_TIMEOUT: Duration = Duration::from_secs(15);
const BOARD: &str = "general";
/// The types read as text, best first.
const TEXT_TYPES: [&str; 4] = [
    "public.utf8-plain-text",
    "public.plain-text",
    "public.text",
    "public.url",
];

/// What the clipboard needs of an iPhone, so tests can stand in.
pub trait Pasteboard: Send + Sync {
    /// The plain text on the pasteboard; empty when it holds none.
    fn read_text<'a>(&'a self, udid: &'a str) -> BoxFuture<'a, Result<String>>;
    /// Empty it, and check that it reads back without text.
    fn clear<'a>(&'a self, udid: &'a str) -> BoxFuture<'a, Result<()>>;
}

/// The text of the first item that has any, as the phone sent it.
fn text_payload(snapshot: &PasteboardSnapshot) -> Option<&PasteboardPayload> {
    snapshot.items.iter().find_map(|item| {
        TEXT_TYPES
            .iter()
            .find_map(|wanted| item.data.iter().find(|e| e.uti == *wanted))
            .map(|entry| &entry.payload)
    })
}

/// The plain text of the first item that has any. Text the phone lists but does not hand over is
/// an error, never an empty answer, and so is a reply that is no pasteboard: the crate reads any
/// dictionary as a snapshot, an error as an empty one, and only the pasteboard has a change count.
pub fn plain_text(snapshot: &PasteboardSnapshot) -> Result<String> {
    if snapshot.change_count.is_none() {
        bail!("the phone did not answer with its clipboard");
    }
    match text_payload(snapshot) {
        None => Ok(String::new()),
        Some(PasteboardPayload::Inline(bytes)) => Ok(String::from_utf8_lossy(bytes).into_owned()),
        Some(_) => bail!("the phone did not hand over the clipboard's text"),
    }
}

#[derive(Default)]
pub struct IosPasteboard;

impl Pasteboard for IosPasteboard {
    fn read_text<'a>(&'a self, udid: &'a str) -> BoxFuture<'a, Result<String>> {
        Box::pin(call(udid, Op::Read))
    }

    fn clear<'a>(&'a self, udid: &'a str) -> BoxFuture<'a, Result<()>> {
        Box::pin(async move { call(udid, Op::Clear).await.map(drop) })
    }
}

#[derive(Clone, Copy)]
enum Op {
    Read,
    Clear,
}

/// One operation on a connection of its own.
async fn call(udid: &str, op: Op) -> Result<String> {
    let device = udid.to_string();
    unlogged(format!("pasteboard-{udid}"), move || async move {
        tokio::time::timeout(CALL_TIMEOUT, run(&device, op))
            .await
            .unwrap_or_else(|_| Err(anyhow!("the pasteboard service did not answer")))
    })
    .await?
}

/// Runs `work` on a thread with a single-threaded runtime of its own, and logs nothing there. The
/// crate logs every XPC message it decodes at debug level, so with `RUST_LOG=debug` a read would
/// put the clipboard in the log. The thread is also needed because the crate's RSD futures are not
/// `Send` for every lifetime (as in `ios_instruments.rs`).
pub async fn unlogged<T, F, Fut>(name: String, work: F) -> Result<T>
where
    T: Send + 'static,
    F: FnOnce() -> Fut + Send + 'static,
    Fut: std::future::Future<Output = T>,
{
    let (tx, rx) = oneshot::channel();
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .context("starting the pasteboard runtime")?;
    std::thread::Builder::new()
        .name(name)
        .spawn(move || {
            let _quiet =
                tracing::subscriber::set_default(tracing::subscriber::NoSubscriber::default());
            let result = runtime.block_on(work());
            // While still silent: what is left on the runtime, the tunnel, goes with it.
            drop(runtime);
            let _ = tx.send(result);
        })
        .context("starting the pasteboard thread")?;
    rx.await.context("the pasteboard thread ended")
}

/// Whether the snapshot read back after emptying shows it took. The crate does not look at the
/// phone's answer to a write, so the empty text that was written has to be there.
fn emptied(snapshot: &PasteboardSnapshot) -> Result<()> {
    if !plain_text(snapshot)?.is_empty() || text_payload(snapshot).is_none() {
        bail!("the pasteboard was not emptied");
    }
    Ok(())
}

async fn run(udid: &str, op: Op) -> Result<String> {
    let provider = crate::ios_device::provider(udid).await?;
    let proxy = CoreDeviceProxy::connect(&provider).await.map_err(|e| {
        anyhow!("CoreDeviceProxy (is Developer Mode on and the phone unlocked?): {e}")
    })?;
    let port = proxy.tunnel_info().server_rsd_port;
    let mut handle = proxy
        .create_software_tunnel()
        .map_err(|e| anyhow!("tunnel: {e}"))?
        .to_async_handle();
    let stream = handle
        .connect_to_service_port(port)
        .await
        .map_err(|e| anyhow!("RSD: {e}"))?;
    let mut handshake = RsdHandshake::new(stream)
        .await
        .map_err(|e| anyhow!("RSD handshake: {e}"))?;
    let mut board = PasteboardServiceClient::connect_rsd(&mut handle, &mut handshake)
        .await
        .map_err(|e| anyhow!("pasteboard service: {e}"))?;
    if matches!(op, Op::Clear) {
        // An empty text item: on the test phone it read back as 0 bytes.
        board
            .set_text("", BOARD)
            .await
            .map_err(|e| anyhow!("emptying the pasteboard: {e}"))?;
    }
    let snapshot = board
        .get(BOARD)
        .await
        .map_err(|e| anyhow!("reading the pasteboard: {e}"))?;
    let text = plain_text(&snapshot)?;
    if matches!(op, Op::Clear) {
        emptied(&snapshot)?;
    }
    Ok(text)
}

#[cfg(test)]
mod tests {
    use super::*;
    use idevice::core_device::{
        PasteboardEntry, PasteboardItem, PasteboardPayload, PasteboardSnapshot,
    };

    fn snapshot(items: &[&[(&str, PasteboardPayload)]]) -> PasteboardSnapshot {
        PasteboardSnapshot {
            pasteboard_name: Some("general".into()),
            change_count: Some(1),
            items: items
                .iter()
                .enumerate()
                .map(|(index, entries)| PasteboardItem {
                    index,
                    types: entries.iter().map(|(uti, _)| uti.to_string()).collect(),
                    data: entries
                        .iter()
                        .map(|(uti, payload)| PasteboardEntry {
                            uti: uti.to_string(),
                            payload: payload.clone(),
                        })
                        .collect(),
                })
                .collect(),
        }
    }

    fn inline(text: &str) -> PasteboardPayload {
        PasteboardPayload::Inline(text.as_bytes().to_vec())
    }

    #[test]
    fn takes_the_plain_text_of_the_first_item_that_has_any() {
        let s = snapshot(&[
            &[("public.png", inline("not text"))],
            &[
                ("public.url", inline("https://example.test/")),
                ("public.utf8-plain-text", inline("नमस्ते 🎉")),
            ],
            &[("public.utf8-plain-text", inline("second"))],
        ]);
        assert_eq!(plain_text(&s).unwrap(), "नमस्ते 🎉");
        let url = snapshot(&[&[("public.url", inline("https://example.test/"))]]);
        assert_eq!(plain_text(&url).unwrap(), "https://example.test/");
    }

    #[test]
    fn answers_empty_for_an_empty_pasteboard_or_one_without_text() {
        assert_eq!(plain_text(&snapshot(&[])).unwrap(), "");
        let image = snapshot(&[&[("public.png", inline("png"))]]);
        assert_eq!(plain_text(&image).unwrap(), "");
    }

    /// The crate reads any reply as a snapshot: an error comes out with no items and no counter.
    fn not_a_pasteboard() -> PasteboardSnapshot {
        PasteboardSnapshot {
            pasteboard_name: None,
            change_count: None,
            items: Vec::new(),
        }
    }

    #[test]
    fn does_not_read_a_reply_that_is_not_a_pasteboard_as_an_empty_one() {
        assert!(plain_text(&not_a_pasteboard()).is_err());
        assert!(emptied(&not_a_pasteboard()).is_err());
    }

    #[test]
    fn counts_the_pasteboard_as_emptied_only_when_the_empty_text_is_there() {
        let empty = snapshot(&[&[("public.utf8-plain-text", inline(""))]]);
        assert!(emptied(&empty).is_ok());
        // The emptying was not taken: what was there before still is.
        let image = snapshot(&[&[("public.png", inline("png"))]]);
        assert!(emptied(&image).is_err());
        assert!(emptied(&snapshot(&[])).is_err());
        let text = snapshot(&[&[("public.utf8-plain-text", inline("old"))]]);
        assert!(emptied(&text).is_err());
    }

    #[test]
    fn does_not_call_text_the_phone_would_not_hand_over_empty() {
        let promised = PasteboardPayload::Promised { size: Some(4) };
        for payload in [promised, PasteboardPayload::Error("gone".into())] {
            let s = snapshot(&[&[("public.utf8-plain-text", payload)]]);
            assert!(plain_text(&s).is_err());
        }
    }
}
