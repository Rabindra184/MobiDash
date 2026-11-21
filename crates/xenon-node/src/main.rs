//! Xenon Node agent. Connects outbound to a Xenon Hub, reports the devices attached to this
//! host and answers lease commands. See docs/adr/0001 and 0003.
//!
//! Environment:
//!   XENON_HUB_URL            Hub URL, e.g. http://hub:4723 (required)
//!   XENON_ENROLLMENT_TOKEN   bootstrap secret for the first connection (the Hub's XENON_NODE_TOKEN)
//!   XENON_NODE_NAME          defaults to the host name
//!   XENON_NODE_STATE         credential and fencing state file, default ~/.xenon/node-<name>.json
//!   XENON_ADB                adb binary, default "adb"
//!   RUST_LOG                 log filter, default "info"

mod adb;
mod config;
mod hub;
mod leases;
mod scrcpy;
mod state;
mod stream;

use anyhow::Result;
use tokio::sync::watch;
use tracing::info;

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();

    let config = config::Config::from_env()?;
    let state = state::State::load(&config.state_path)?;
    info!(
        name = config.name,
        hub = config.hub_url,
        version = env!("CARGO_PKG_VERSION"),
        "starting Xenon Node"
    );

    let (inventory_tx, inventory_rx) = watch::channel(Vec::new());
    tokio::spawn(adb::discover(config.adb.clone(), inventory_tx));

    let agent = hub::Agent::new(config, state, inventory_rx);
    let streams = agent.streams();
    tokio::select! {
        result = agent.run() => result,
        _ = shutdown_signal() => {
            info!("shutting down");
            // Stop scrcpy sessions so their adb port forwards are removed, not left behind.
            streams.close_all();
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
