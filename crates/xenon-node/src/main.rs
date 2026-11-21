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
mod state;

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

    tokio::select! {
        result = hub::Agent::new(config, state, inventory_rx).run() => result,
        _ = tokio::signal::ctrl_c() => {
            info!("shutting down");
            Ok(())
        }
    }
}
