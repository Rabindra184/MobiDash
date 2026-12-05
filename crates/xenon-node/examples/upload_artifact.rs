//! Runs the real Node agent against a Hub with one stand-in device and uploads one file through
//! it, for the Hub's end-to-end artifact test (packages/hub/test/integration/artifacts.pg.spec.ts).
//!
//!   XENON_HUB_URL=... XENON_ENROLLMENT_TOKEN=... XENON_NODE_NAME=... XENON_NODE_STATE=... \
//!     cargo run --example upload_artifact -- --udid <udid> --file <path> [--kind screenshot]
//!       [--content-type image/png] [--name shot.png]
//!
//! Prints `{"ready":true}` once connected, then reads one line from stdin: the session id to attach
//! the artifact to, or an empty line for none. Prints `{"artifact_id":"…"}` or `{"error":"…"}`.
//! The device is reported as an iOS device so a lease grant needs no adb.

use std::io::BufRead;
use std::path::PathBuf;
use std::time::Duration;
use tokio::sync::watch;
use xenon_node::artifacts::UploadSpec;
use xenon_node::{config, hub, state};
use xenon_proto::{ArtifactKind, DeviceType, Platform, ReportedDevice};

fn arg(args: &[String], name: &str) -> Option<String> {
    args.iter()
        .position(|a| a == name)
        .and_then(|i| args.get(i + 1).cloned())
}

fn kind(raw: &str) -> anyhow::Result<ArtifactKind> {
    Ok(serde_json::from_value(serde_json::Value::String(
        raw.into(),
    ))?)
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("warn")),
        )
        .init();
    let args: Vec<String> = std::env::args().skip(1).collect();
    let udid = arg(&args, "--udid").ok_or_else(|| anyhow::anyhow!("--udid is required"))?;
    let file =
        PathBuf::from(arg(&args, "--file").ok_or_else(|| anyhow::anyhow!("--file is required"))?);

    let config = config::Config::from_env()?;
    let state = state::State::load(&config.state_path)?;
    let (_inventory_tx, inventory) = watch::channel(vec![ReportedDevice {
        udid: udid.clone(),
        platform: Platform::Ios,
        os_version: "18.0".into(),
        model: Some("Stand-in".into()),
        manufacturer: None,
        name: Some("upload example".into()),
        device_type: Some(DeviceType::Real),
        ready: true,
        not_ready_reason: None,
        audio: None,
        capabilities: None,
    }]);
    let agent = hub::Agent::new(config, state, inventory)?;
    let uploads = agent.uploads();
    tokio::spawn(agent.run());
    if !uploads.wait_connected(Duration::from_secs(20)).await {
        println!(
            "{}",
            serde_json::json!({ "error": "could not connect to the Hub" })
        );
        std::process::exit(1);
    }
    println!("{}", serde_json::json!({ "ready": true }));

    let session = tokio::task::spawn_blocking(|| {
        let mut line = String::new();
        std::io::stdin().lock().read_line(&mut line).map(|_| line)
    })
    .await??;
    let session = session.trim();
    let spec = UploadSpec {
        request_id: format!(
            "example-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_millis()
        ),
        device_udid: udid,
        session_id: (!session.is_empty()).then(|| session.to_string()),
        kind: kind(&arg(&args, "--kind").unwrap_or_else(|| "screenshot".into()))?,
        content_type: arg(&args, "--content-type").unwrap_or_else(|| "image/png".into()),
        name: arg(&args, "--name"),
        path: file,
        media_started_at: None,
    };
    match uploads.upload(&spec).await {
        Ok(id) => {
            println!("{}", serde_json::json!({ "artifact_id": id }));
            Ok(())
        }
        Err(e) => {
            println!("{}", serde_json::json!({ "error": e.to_string() }));
            std::process::exit(1);
        }
    }
}
