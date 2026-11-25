//! Print one health sample (docs/adr/0022) of the attached devices and this host, as the Node
//! would send it: `cargo run -p xenon-node --example health_sample`.

use std::time::Duration;
use tokio::sync::watch;
use xenon_node::{adb, health, ios};

#[tokio::main]
async fn main() {
    let adb_path = std::env::var("XENON_ADB").unwrap_or_else(|_| "adb".to_string());
    let (android_tx, android) = watch::channel(Vec::new());
    tokio::spawn(adb::discover(adb_path.clone(), android_tx, false));
    let (ios_tx, ios_rx) = watch::channel(Vec::new());
    if cfg!(target_os = "macos") {
        tokio::spawn(ios::discover(ios_tx));
    }
    // Discovery reports within a few seconds.
    tokio::time::sleep(Duration::from_secs(6)).await;
    let mut devices = android.borrow().clone();
    devices.extend(ios_rx.borrow().iter().cloned());
    let state = std::env::temp_dir().join("xenon-health-sample.json");
    let started = std::time::Instant::now();
    let sample = health::sample(&adb_path, &state, &devices).await;
    eprintln!(
        "sampled {} device(s) in {:?}",
        devices.len(),
        started.elapsed()
    );
    println!("{}", serde_json::to_string_pretty(&sample).unwrap());
}
