//! Probes an Android device's audio capture, records it for a while and scores the recording
//! against a marker WAV: the Node's own capture path, without a test or a Hub.
//!
//!   cargo run -p xenon-node --example audio_check -- <serial> [seconds] [out.wav] [marker.wav]

use anyhow::{Context, Result};
use std::path::PathBuf;
use std::time::Duration;
use xenon_node::audio::{analysis, android, capture::Recording, heard, wav};

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let serial = args
        .first()
        .context("usage: audio_check <serial> [seconds] [out.wav] [marker.wav]")?;
    let seconds: u64 = args.get(1).and_then(|s| s.parse().ok()).unwrap_or(10);
    let out = PathBuf::from(args.get(2).map(String::as_str).unwrap_or("audio-check.wav"));
    let adb = std::env::var("XENON_ADB").unwrap_or_else(|_| "adb".into());

    let capability = android::probe(&adb, serial).await;
    println!("probe: {}", serde_json::to_string(&capability)?);
    let recording = match Recording::start(&adb, serial, Duration::from_secs(seconds)).await {
        Ok(r) => r,
        Err(e) => {
            println!("cannot record: {e:?}");
            return Ok(());
        }
    };
    println!(
        "recording {} for {seconds} s (mode {:?}, attempts {})",
        recording.source,
        recording.state.as_ref().and_then(|s| s.mode.clone()),
        recording.attempts
    );
    while !recording.finished() {
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    let snap = recording.stop();
    wav::write(&out, 48_000, 2, &snap.samples)?;
    let mono = analysis::to_mono(&snap.samples, 2);
    let expect = heard::Expect {
        marker: match args.get(3) {
            Some(path) => {
                let m = wav::read(path.as_ref())?;
                Some(analysis::to_mono(&m.samples, m.channels))
            }
            None => None,
        },
        ..Default::default()
    };
    let score = heard::score_signal(&mono, &expect);
    println!(
        "wrote {} ({} packets, {} ms gap-filled, ended: {:?})\nscore: {}",
        out.display(),
        snap.packets,
        snap.filled_ms,
        snap.ended,
        serde_json::to_string(&score)?
    );
    Ok(())
}
