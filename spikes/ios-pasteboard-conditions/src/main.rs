//! Spike: iPhone pasteboard (CoreDevice) and instruments ConditionInducer through the crate's
//! user-space tunnel. Never prints pasteboard contents.
use anyhow::{anyhow, bail, Result};
use idevice::core_device::{PasteboardPayload, PasteboardServiceClient, PasteboardSnapshot};
use idevice::core_device_proxy::CoreDeviceProxy;
use idevice::dvt::condition_inducer::ConditionInducerClient;
use idevice::dvt::remote_server::RemoteServerClient;
use idevice::provider::RsdProvider;
use idevice::rsd::RsdHandshake;
use idevice::usbmuxd::{UsbmuxdAddr, UsbmuxdConnection};
use idevice::{IdeviceService, RsdService};
use std::time::{Duration, Instant};

const BOARD: &str = "general";
const CHANNEL: &str = "com.apple.instruments.server.services.ConditionInducer";

macro_rules! tunnel {
    ($udid:expr, $handle:ident, $hs:ident) => {
        let mut mux = UsbmuxdConnection::default().await?;
        let provider = mux.get_device($udid).await?.to_provider(UsbmuxdAddr::default(), "spike");
        let proxy = CoreDeviceProxy::connect(&provider).await?;
        let port = proxy.tunnel_info().server_rsd_port;
        let mut $handle = proxy.create_software_tunnel()?.to_async_handle();
        let stream = $handle.connect_to_service_port(port).await?;
        let mut $hs = RsdHandshake::new(stream).await?;
    };
}

fn describe(s: &PasteboardSnapshot) -> String {
    let items: Vec<String> = s.items.iter().map(|i| {
        let d: Vec<String> = i.data.iter().map(|e| match &e.payload {
            PasteboardPayload::Inline(b) => format!("{}={}B", e.uti, b.len()),
            PasteboardPayload::Promised { size } => format!("{}=promised({size:?})", e.uti),
            PasteboardPayload::Error(_) => format!("{}=error", e.uti),
        }).collect();
        format!("[{}]", d.join(", "))
    }).collect();
    format!("change_count={:?} items={} {}", s.change_count, s.items.len(), items.join(" "))
}

/// The text of a pasteboard that `set_text` can put back whole: empty, or one item of plain text.
fn restorable(s: &PasteboardSnapshot) -> Option<Option<String>> {
    if s.items.is_empty() { return Some(None); }
    if s.items.len() != 1 { return None; }
    let plain = ["public.utf8-plain-text", "public.plain-text", "public.text"];
    let mut text: Option<Vec<u8>> = None;
    for e in &s.items[0].data {
        let PasteboardPayload::Inline(b) = &e.payload else { return None };
        if !plain.contains(&e.uti.as_str()) { return None; }
        if text.as_ref().is_some_and(|t| t != b) { return None; }
        text = Some(b.clone());
    }
    String::from_utf8(text?).ok().map(Some)
}

async fn pasteboard(udid: &str, write: bool) -> Result<()> {
    let t = Instant::now();
    tunnel!(udid, handle, hs);
    let mut pb = PasteboardServiceClient::connect_rsd(&mut handle, &mut hs).await?;
    println!("connected in {:?}", t.elapsed());
    let t = Instant::now();
    let before = pb.get(BOARD).await?;
    println!("read in {:?}: {}", t.elapsed(), describe(&before));
    if !write { return Ok(()); }
    let Some(original) = restorable(&before) else {
        bail!("the pasteboard holds more than plain text; not overwriting what cannot be put back");
    };
    let probe = "xenon-spike ✓ नमस्ते 🎉 line1\nline2";
    let t = Instant::now();
    pb.set_text(probe, BOARD).await?;
    println!("wrote in {:?}", t.elapsed());
    let got = pb.get(BOARD).await;
    let restore = original.as_deref().unwrap_or("");
    pb.set_text(restore, BOARD).await?;
    let got = got?;
    let same = got.items.first().is_some_and(|i| i.data.iter().any(|e| matches!(&e.payload, PasteboardPayload::Inline(b) if b == probe.as_bytes())));
    println!("read back: round_trip_exact={same} {}", describe(&got));
    let long = "x".repeat(200_000);
    pb.set_text(&long, BOARD).await?;
    let got = pb.get(BOARD).await;
    pb.set_text(restore, BOARD).await?;
    println!("200 kB: {}", describe(&got?));
    let after = pb.get(BOARD).await?;
    println!("restored (same text as before: {}): {}", restorable(&after).flatten().unwrap_or_default() == restore, describe(&after));
    Ok(())
}

/// Whether the pasteboard holds exactly `text`, printing only types and sizes.
async fn expect(udid: &str, text: &str) -> Result<()> {
    tunnel!(udid, handle, hs);
    let mut pb = PasteboardServiceClient::connect_rsd(&mut handle, &mut hs).await?;
    let s = pb.get(BOARD).await?;
    let same = s.items.iter().any(|i| i.data.iter().any(|e| matches!(&e.payload, PasteboardPayload::Inline(b) if b == text.as_bytes())));
    println!("match={same} {}", describe(&s));
    Ok(())
}

async fn set(udid: &str, text: &str) -> Result<()> {
    tunnel!(udid, handle, hs);
    let mut pb = PasteboardServiceClient::connect_rsd(&mut handle, &mut hs).await?;
    pb.set_text(text, BOARD).await?;
    println!("written");
    Ok(())
}

async fn shot(udid: &str, path: &str) -> Result<()> {
    tunnel!(udid, handle, hs);
    let mut server = RemoteServerClient::connect_rsd(&mut handle, &mut hs).await?;
    server.read_message(0).await?;
    let png = idevice::dvt::screenshot::ScreenshotClient::new(&mut server).await?.take_screenshot().await?;
    std::fs::write(path, png)?;
    Ok(())
}

/// mode: list | status | disable | hold <group> <profile> <secs> <disable|drop>
async fn conditions(udid: &str, args: &[String]) -> Result<()> {
    let mode = args.first().map(String::as_str).unwrap_or("list");
    let t = Instant::now();
    tunnel!(udid, handle, hs);
    let mut server = RemoteServerClient::connect_rsd(&mut handle, &mut hs).await?;
    server.read_message(0).await?;
    println!("connected in {:?}", t.elapsed());
    if mode == "list" || mode == "status" {
        let mut ch = server.make_channel(CHANNEL).await?;
        ch.call_method(Some(plist::Value::String("availableConditionInducers".into())), None, true).await?;
        let data = ch.read_message().await?.data.ok_or_else(|| anyhow!("no data"))?;
        for g in data.into_array().unwrap_or_default() {
            let Some(d) = g.into_dictionary() else { continue };
            println!("{} isActive={:?} activeProfile={:?} destructive={:?}",
                d.get("identifier").and_then(|v| v.as_string()).unwrap_or("?"),
                d.get("isActive"), d.get("activeProfile"), d.get("isDestructive"));
            if mode == "list" {
                for p in d.get("profiles").and_then(|v| v.as_array()).cloned().unwrap_or_default() {
                    let p = p.into_dictionary().unwrap_or_default();
                    println!("    {} — {}", p.get("identifier").and_then(|v| v.as_string()).unwrap_or("?"),
                        p.get("description").and_then(|v| v.as_string()).unwrap_or(""));
                }
            }
        }
        return Ok(());
    }
    if mode == "disable2" {
        // Ask for an answer, which the crate's disable_condition does not.
        let mut ch = server.make_channel(CHANNEL).await?;
        ch.call_method(Some(plist::Value::String("disableActiveCondition".into())), None, true).await?;
        let m = ch.read_message().await?;
        println!("reply: {:?}", m.data);
        return Ok(());
    }
    if mode == "takeover" {
        // Enable and disable on one channel, printing each answer and the state between.
        let mut ch = server.make_channel(CHANNEL).await?;
        let steps: [(&str, Option<Vec<idevice::dvt::message::AuxValue>>); 4] = [
            ("enableConditionWithIdentifier:profileIdentifier:", Some(vec![
                idevice::dvt::message::AuxValue::archived_value(plist::Value::String("SlowNetworkCondition".into())),
                idevice::dvt::message::AuxValue::archived_value(plist::Value::String("SlowNetwork3G".into()))])),
            ("availableConditionInducers", None),
            ("disableActiveCondition", None),
            ("availableConditionInducers", None),
        ];
        for (method, aux) in steps {
            ch.call_method(Some(plist::Value::String(method.into())), aux, true).await?;
            let data = ch.read_message().await?.data;
            if method == "availableConditionInducers" {
                let g = data.and_then(|d| d.into_array()).and_then(|a| a.into_iter().next()).and_then(|g| g.into_dictionary()).unwrap_or_default();
                println!("  state: isActive={:?} profile={:?}", g.get("isActive"), g.get("activeProfile"));
            } else {
                println!("{method} -> {data:?}");
            }
        }
        return Ok(());
    }
    let mut client = ConditionInducerClient::new(&mut server).await?;
    if mode == "disable" {
        client.disable_condition().await?;
        tokio::time::sleep(Duration::from_secs(1)).await;
        println!("disable sent");
        return Ok(());
    }
    let [_, group, profile, secs, end] = args else { bail!("hold <group> <profile> <secs> <disable|drop>") };
    let t = Instant::now();
    client.enable_condition(group, profile).await?;
    println!("enabled in {:?}", t.elapsed());
    tokio::time::sleep(Duration::from_secs(secs.parse()?)).await;
    if end == "disable" {
        client.disable_condition().await?;
        tokio::time::sleep(Duration::from_secs(1)).await;
        println!("disabled");
    } else {
        println!("dropping the connection without disabling");
        std::process::exit(0);
    }
    Ok(())
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [udid, what, rest @ ..] = args.as_slice() else { bail!("<udid> pb|pbwrite|expect|set|cond|shot ...") };
    let run = async {
        match what.as_str() {
            "pb" => pasteboard(udid, false).await,
            "pbwrite" => pasteboard(udid, true).await,
            "cond" => conditions(udid, rest).await,
            "shot" => shot(udid, &rest[0]).await,
            "expect" => expect(udid, &rest[0]).await,
            "set" => set(udid, &rest[0]).await,
            _ => bail!("unknown"),
        }
    };
    tokio::time::timeout(Duration::from_secs(240), run).await?
}
