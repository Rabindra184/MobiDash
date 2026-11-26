//! Runs the Node's end of a private-network tunnel (docs/adr/0025) for one attached Android phone
//! without a Hub session, for real-device checks of the proxy, the port forwards and putting the
//! phone back.
//!
//!   cargo run --example net_tunnel -- --serial <adb serial> --channel ws://127.0.0.1:9/ch \
//!     --state /tmp/x/node.json --hosts staging.example.test:80,localhost:3000 [--ports 3000] [--no-proxy]
//!
//! Opens `--channel` (anything that speaks the relay frames: a test relay in front of the
//! `xenon-tunnel` client), points the phone at the Node's listeners and prints `{"ready":true}`.
//! Send a line on stdin to stop: the phone's proxy setting and reverses are put back.

use std::io::BufRead;
use std::sync::Arc;
use xenon_node::net_tunnel::{HostRule, Network, NetworkRequest, DEFAULT_DEVICE_PROXY_PORT};
use xenon_node::tls::HubTls;

fn arg(args: &[String], name: &str) -> Option<String> {
    args.iter()
        .position(|a| a == name)
        .and_then(|i| args.get(i + 1).cloned())
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt().with_env_filter("info").init();
    let args: Vec<String> = std::env::args().skip(1).collect();
    let serial = arg(&args, "--serial").expect("--serial");
    let channel = arg(&args, "--channel").expect("--channel");
    let state = std::path::PathBuf::from(arg(&args, "--state").expect("--state"));
    let hosts = arg(&args, "--hosts")
        .expect("--hosts")
        .split(',')
        .map(|h| HostRule::parse(h).expect("host:port"))
        .collect();
    let ports = arg(&args, "--ports")
        .map(|p| p.split(',').map(|p| p.parse().expect("port")).collect())
        .unwrap_or_default();
    let adb = std::env::var("XENON_ADB").unwrap_or_else(|_| "adb".into());
    let network = Arc::new(Network::new(
        adb,
        Network::records_path(&state),
        DEFAULT_DEVICE_PROXY_PORT,
    ));
    network.restore_all().await;
    let (socket, _) = HubTls::plain().connect(channel).await?;
    let session = network
        .start(
            &serial,
            NetworkRequest {
                channel_id: "example".into(),
                hosts,
                ports,
                proxy: !args.iter().any(|a| a == "--no-proxy"),
            },
            socket,
            None,
        )
        .await?;
    println!("{{\"ready\":true}}");
    let _ = tokio::task::spawn_blocking(|| {
        let mut line = String::new();
        std::io::stdin().lock().read_line(&mut line)
    })
    .await;
    session.stop().await;
    println!("{{\"stopped\":true}}");
    Ok(())
}
