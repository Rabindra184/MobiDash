//! The device-run harness for on-phone shaping (ADR-0049), without a Hub: the Node's own
//! `vpn_shaping` path (pre-checks, lazy install, record, consent, start, the outside checks) on
//! one attached Android device, then the teardown cleanup does, verified.
//!
//!   XENON_ANDROID_AGENT=native/android-agent/agent/build/outputs/apk \
//!     cargo run --example vpn_shaping -- --udid <serial> --app <package> --profile 3G \
//!     [--state /tmp/x/node.json] [--hold 30] [--then Edge]
//!
//! Prints the outcome and the agent's status row, holds the VPN for `--hold` seconds (run the
//! measuring client meanwhile) printing the counters, optionally switches to `--then`, and tears
//! down. `--keep` leaves it up (and a second `--keep` run with another profile reshapes it);
//! `--teardown` only tears down what the record or the agent says is ours.

use std::time::Duration;
use xenon_node::vpn_shaping::{self, Figures, Outcome, VpnShaper};

fn arg(args: &[String], name: &str) -> Option<String> {
    args.iter()
        .position(|a| a == name)
        .and_then(|i| args.get(i + 1).cloned())
}

fn figures(profile: &str) -> Figures {
    let (name, up, down, ms) = match profile {
        "4G" => ("4G", 7_500, 15_000, 20),
        "3G" => ("3G", 1_000, 2_000, 100),
        "Edge" => ("Edge", 150, 250, 400),
        other => panic!("unknown profile {other}"),
    };
    Figures {
        profile: name,
        up_kbps: up,
        down_kbps: down,
        latency_ms: ms,
        loss_ppm: 0,
    }
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let args: Vec<String> = std::env::args().collect();
    let udid = arg(&args, "--udid").expect("--udid <serial>");
    let adb = std::env::var("XENON_ADB").unwrap_or_else(|_| "adb".into());
    let state = arg(&args, "--state").unwrap_or_else(|| "/tmp/xenon-vpn-harness/node.json".into());
    std::fs::create_dir_all(std::path::Path::new(&state).parent().unwrap())?;
    let shaper = VpnShaper::new(adb.clone(), std::path::Path::new(&state));
    if args.iter().any(|a| a == "--teardown") {
        println!("teardown: {:?}", shaper.restore(&udid).await);
        return Ok(());
    }
    let app = arg(&args, "--app").expect("--app <package>");
    let profile = arg(&args, "--profile").unwrap_or_else(|| "3G".into());
    let hold: u64 = arg(&args, "--hold")
        .and_then(|h| h.parse().ok())
        .unwrap_or(0);
    let release = device(&adb, &udid, "getprop ro.build.version.release").await;
    let abis = device(&adb, &udid, "getprop ro.product.cpu.abilist").await;
    vpn_shaping::note_device(&udid, &release, &abis);
    println!(
        "device: android {release} abis {abis}; supported={}",
        shaper.supports(&udid)
    );
    vpn_shaping::note_session(&udid, Some(&app), false);

    let t0 = std::time::Instant::now();
    let outcome = shaper.apply(&udid, figures(&profile)).await;
    println!(
        "apply {profile}: {outcome:?} in {} ms",
        t0.elapsed().as_millis()
    );
    println!("status: {:?}", shaper.status(&udid).await);
    if matches!(outcome, Outcome::Shaped { .. }) {
        let end = std::time::Instant::now() + Duration::from_secs(hold);
        while std::time::Instant::now() < end {
            tokio::time::sleep(Duration::from_secs(5)).await;
            if let Some(s) = shaper.status(&udid).await {
                println!("{} {}", s.state, s.stats);
            }
        }
        if let Some(next) = arg(&args, "--then") {
            let t1 = std::time::Instant::now();
            let o = shaper.apply(&udid, figures(&next)).await;
            println!("apply {next}: {o:?} in {} ms", t1.elapsed().as_millis());
            let end = std::time::Instant::now() + Duration::from_secs(hold);
            while std::time::Instant::now() < end {
                tokio::time::sleep(Duration::from_secs(5)).await;
                if let Some(s) = shaper.status(&udid).await {
                    println!("{} {}", s.state, s.stats);
                }
            }
        }
    }
    if args.iter().any(|a| a == "--keep") {
        // Left up, its record in `--state`: a later `--teardown` run is the Node after a restart.
        return Ok(());
    }
    let t2 = std::time::Instant::now();
    let down = shaper.restore(&udid).await;
    println!("teardown: {down:?} in {} ms", t2.elapsed().as_millis());
    println!("status after: {:?}", shaper.status(&udid).await);
    println!(
        "appop after: {}",
        device(&adb, &udid, "appops get dev.xenon.agent ACTIVATE_VPN").await
    );
    Ok(())
}

async fn device(adb: &str, udid: &str, script: &str) -> String {
    xenon_node::device_config::shell(adb, udid, script)
        .await
        .map(|s| s.trim().to_string())
        .unwrap_or_default()
}
