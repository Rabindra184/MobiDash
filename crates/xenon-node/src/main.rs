//! Xenon Node agent. Connects outbound to a Xenon Hub, reports the devices attached to this
//! host and answers lease commands. See docs/adr/0001 and 0003.
//!
//! Environment:
//!   XENON_HUB_URL            Hub URL, e.g. http://hub:4723 (required)
//!   XENON_ENROLLMENT_TOKEN   bootstrap secret for the first connection: an organisation's single-use
//!                            xne_… token, or the Hub's shared XENON_NODE_TOKEN (legacy)
//!   XENON_HUB_CA_FILE        PEM CA(s) to trust for a wss:// Hub, besides the system roots
//!   XENON_NODE_NAME          defaults to the host name
//!   XENON_NODE_STATE         credential and fencing state file, default ~/.xenon/node-<name>.json;
//!                            the client certificate and key live beside it (<state>.cert.pem/.key.pem)
//!   XENON_ADB                adb binary, default "adb"
//!   XENON_IDEVICEINSTALLER   ideviceinstaller binary for iOS cleanup, default "ideviceinstaller"
//!                            (clearing app data on iOS also needs XENON_IOS_INPUT_XCTESTRUN)
//!   XENON_CLEANUP_KEEP       comma-separated package/bundle ids cleanup never touches (`id*` = prefix)
//!   XENON_IOS_WDA_XCTESTRUN  xctestrun of the WebDriverAgent iOS WebDriver sessions run on
//!                            (native/ios-wda/build.sh); without it iOS sessions are refused
//!   XENON_IPROXY             iproxy binary for that WebDriverAgent, default "iproxy"
//!   XENON_IOS_RENEW_COMMAND  shell command that renews an iOS runner's provisioning profile, e.g.
//!                            /path/to/native/ios-renew-runner.sh; the Node runs it while no iOS
//!                            runner is in use. Without it the Node only warns (ADR-0022)
//!   XENON_IOS_RENEW_BEFORE_HOURS  renew when less than this is left of a profile, default 48,
//!                            at most 144
//!   XENON_AUDIO_PROBE        0 skips probing Android audio capture when a device attaches
//!   XENON_HEALTH_INTERVAL_S  seconds between health samples (ADR-0023), default 60 (5 to 240), 0 off
//!   XENON_NET_PROXY_DEVICE_PORT  phone port of a private-network tunnel's proxy (ADR-0025),
//!                            default 18765
//!   XENON_SIMULATOR_APP_INSTALL  1 lets the Hub's app library install builds on this Node's iOS
//!                            simulators (ADR-0039); off by default, since a simulator app runs as
//!                            the Node's macOS user: run such a Node under a dedicated user
//!   RUST_LOG                 log filter, default "info"
//!
//! `xenon-node run-test <test.yaml> --udid <udid>` runs a Xenon test on a local device with the
//! native agents instead (src/native, ADR-0009).

use anyhow::Result;
use tokio::sync::watch;
use tracing::info;
use xenon_node::{adb, config, hub, ios, native, renewal, sim_install, simulator, state};

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();

    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().map(String::as_str) == Some("run-test") {
        let code = native::cli(&args[1..]).await?;
        std::process::exit(code);
    }

    let config = config::Config::from_env()?;
    let state = state::State::load(&config.state_path)?;
    sim_install::enable_installs(
        std::env::var("XENON_SIMULATOR_APP_INSTALL").is_ok_and(|v| v.trim() == "1"),
    );
    // What a Node that died mid-install left behind: unpacked apps and downloads.
    sim_install::sweep(&config.state_path.with_extension("apps"));
    info!(
        name = config.name,
        hub = config.hub_url,
        version = env!("CARGO_PKG_VERSION"),
        "starting Xenon Node"
    );

    // Android devices from adb and, on macOS, iOS devices from devicectl, merged into one list.
    let (android_tx, android_rx) = watch::channel(Vec::new());
    // XENON_AUDIO_PROBE=0 turns off the audio capture probe on attach (ADR-0017).
    let probe_audio = std::env::var("XENON_AUDIO_PROBE").map_or(true, |v| v != "0");
    tokio::spawn(adb::discover(config.adb.clone(), android_tx, probe_audio));
    let (ios_tx, ios_rx) = watch::channel(Vec::new());
    let (sim_tx, sim_rx) = watch::channel(Vec::new());
    if cfg!(target_os = "macos") {
        tokio::spawn(ios::discover(ios_tx));
        // Simulators only when XENON_IOS_SIMULATORS names some (docs/adr/0039).
        if let Some(selection) = config.ios_simulators.clone() {
            tokio::spawn(simulator::discover(selection, sim_tx));
        }
    }
    let (apple_tx, apple_rx) = watch::channel(Vec::new());
    tokio::spawn(merge_inventories(ios_rx, sim_rx, apple_tx));
    let (inventory_tx, inventory_rx) = watch::channel(Vec::new());
    tokio::spawn(merge_inventories(android_rx, apple_rx, inventory_tx));

    // The iOS runners' provisioning profiles: say when they end, renew them when asked to.
    let runners: Vec<renewal::Runner> = [
        ("input", config.ios_input_xctestrun.clone()),
        ("wda", config.ios_wda_xctestrun.clone()),
    ]
    .into_iter()
    .filter_map(|(kind, xctestrun)| {
        Some(renewal::Runner {
            kind,
            xctestrun: xctestrun?,
        })
    })
    .collect();
    if !runners.is_empty() {
        tokio::spawn(renewal::watch(
            runners,
            renewal::Settings {
                command: config.ios_renew_command.clone(),
                before: config.ios_renew_before,
            },
        ));
    }

    let agent = hub::Agent::new(config, state, inventory_rx)?;
    // Put back any phone proxy a crashed session left (ADR-0025); unattached phones wait.
    let network = agent.network();
    tokio::spawn(async move { network.restore_all().await });
    let streams = agent.streams();
    let automation = agent.automation();
    let recorder = agent.recorder();
    tokio::select! {
        result = agent.run() => result,
        _ = shutdown_signal() => {
            info!("shutting down");
            // Stop scrcpy sessions so their adb port forwards are removed, not left behind.
            streams.close_all();
            automation.close_all().await;
            // Recordings in progress are finished into the spool and uploaded at the next start.
            recorder.shutdown().await;
            tokio::time::sleep(std::time::Duration::from_millis(300)).await;
            Ok(())
        }
    }
}

/// Ctrl-C, or SIGTERM from a service manager or `kill`.
async fn shutdown_signal() {
    #[cfg(unix)]
    {
        let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .expect("installing the SIGTERM handler");
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = term.recv() => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

async fn merge_inventories(
    mut android: watch::Receiver<Vec<xenon_proto::ReportedDevice>>,
    mut ios: watch::Receiver<Vec<xenon_proto::ReportedDevice>>,
    merged: watch::Sender<Vec<xenon_proto::ReportedDevice>>,
) {
    loop {
        let mut all = android.borrow_and_update().clone();
        all.extend(ios.borrow_and_update().iter().cloned());
        all.sort_by(|a, b| a.udid.cmp(&b.udid));
        merged.send_if_modified(|current| {
            let changed = *current != all;
            *current = all;
            changed
        });
        // When the iOS side is not running its sender is dropped; keep following Android alone.
        tokio::select! {
            changed = android.changed() => if changed.is_err() { return },
            changed = ios.changed(), if ios.has_changed().is_ok() => if changed.is_err() { continue },
        }
    }
}
