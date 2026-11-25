//! Runs the Node's device cleanup (docs/adr/0013) against one attached device without a Hub, for
//! real-device checks of what cleanup removes and puts back.
//!
//!   XENON_HUB_URL=http://unused XENON_NODE_STATE=/tmp/x/node.json XENON_CLEANUP_KEEP=... \
//!     [XENON_IOS_INPUT_XCTESTRUN=...] cargo run --example clean_device -- \
//!     --udid <udid> --platform <android|ios> [--with-runner [--stream-ends]]
//!
//! Records the baseline and the settings as a grant does and prints `{"ready":true}`; do to the
//! device what a session would, then send a line on stdin. It runs the cleanup and prints the
//! command's result. `--with-runner` keeps an input runner up meanwhile, started the way a live
//! stream starts one (iOS, needs XENON_IOS_INPUT_XCTESTRUN); without it cleanup starts its own
//! when it needs one. `--stream-ends` lets go of that runner just before the cleanup, as when a
//! session's stream closes while the Hub sends `device.cleanup`.
//!
//! Set XENON_CLEANUP_KEEP to every app that must survive: cleanup clears the data of the rest.

use std::io::BufRead;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::watch;
use xenon_node::cleanup::Cleaner;
use xenon_node::leases::LeaseBook;
use xenon_node::stream::Streams;
use xenon_node::{config, state};
use xenon_proto::{Command, CommandType, Platform};

fn arg(args: &[String], name: &str) -> Option<String> {
    args.iter()
        .position(|a| a == name)
        .and_then(|i| args.get(i + 1).cloned())
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_env_filter("info")
        .init();
    let args: Vec<String> = std::env::args().collect();
    let udid = arg(&args, "--udid").ok_or_else(|| anyhow::anyhow!("--udid is required"))?;
    let platform = match arg(&args, "--platform").as_deref() {
        Some("android") => Platform::Android,
        Some("ios") => Platform::Ios,
        _ => anyhow::bail!("--platform android|ios is required"),
    };
    let config = config::Config::from_env()?;
    let state = state::State::load(&config.state_path)?;
    let book = Arc::new(Mutex::new(LeaseBook::new(state.newest_tokens.clone())));
    let (_inventory, devices) = watch::channel(Vec::new());
    let streams = Arc::new(Streams::new(&config, book, devices));
    let cleaner = Cleaner::new(
        config.adb.clone(),
        config.ideviceinstaller.clone(),
        config.cleanup_keep.clone(),
        Cleaner::baseline_path(&config.state_path),
    );

    let has = |flag: &str| args.iter().any(|a| a == flag);
    // The receiver is the stream's hold on its runner: dropping it stops the runner.
    let mut stream = None;
    if has("--with-runner") {
        if config.ios_input_xctestrun.is_none() {
            anyhow::bail!("--with-runner needs XENON_IOS_INPUT_XCTESTRUN");
        }
        let mut runner = streams.clone().start_input_runner(&udid);
        tokio::time::timeout(Duration::from_secs(120), runner.wait_for(|r| r.is_some()))
            .await
            .map_err(|_| anyhow::anyhow!("the input runner did not start"))??;
        stream = Some(runner);
    }

    cleaner.remember_baseline(Some(platform), &udid).await;
    cleaner.remember_settings(Some(platform), &udid).await;
    println!("{}", serde_json::json!({ "ready": true }));
    let mut line = String::new();
    std::io::stdin().lock().read_line(&mut line)?;

    let command = Command {
        command_id: "cleanup:example".into(),
        command_type: CommandType::DeviceCleanup,
        device_udid: udid.clone(),
        fencing_token: "1".into(),
        deadline: (chrono::Utc::now() + chrono::Duration::seconds(180)).to_rfc3339(),
        params: serde_json::Map::new(),
    };
    if has("--stream-ends") {
        drop(stream.take());
        // Long enough for the runner to have begun stopping, far too short for it to be gone.
        tokio::time::sleep(Duration::from_millis(300)).await;
    }
    let runners = streams.cleanup_runners(&udid);
    let started = std::time::Instant::now();
    let result = cleaner.run(&command, Some(platform), 0, runners).await;
    eprintln!("cleanup took {} ms", started.elapsed().as_millis());
    println!("{}", serde_json::to_string_pretty(&result)?);
    if stream.take().is_some() {
        // Give the runner's stop its time before the process ends.
        tokio::time::sleep(Duration::from_secs(8)).await;
    }
    Ok(())
}
