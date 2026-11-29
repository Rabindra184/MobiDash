//! Run the Node's iOS sampler (docs/adr/0035) against an attached iPhone for a while and print
//! the batches it would send the Hub. Reads only; launches and stops nothing.
//! `cargo run -p xenon-node --example ios_app_metrics -- <udid> [bundle id] [seconds]`

use std::sync::Arc;
use std::time::Duration;
use xenon_node::artifacts::Uploads;
use xenon_node::metrics::{MetricsRequest, Sampler};
use xenon_proto::Body;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt().with_env_filter("info").init();
    let mut args = std::env::args().skip(1);
    let udid = args.next().expect("udid");
    let bundle = args.next().filter(|b| !b.is_empty());
    let seconds: u64 = args.next().and_then(|s| s.parse().ok()).unwrap_or(20);
    let uploads = Arc::new(Uploads::new()?);
    let (tx, mut rx) = tokio::sync::mpsc::channel(64);
    uploads.attach(tx);
    let sampler = Sampler::ios(
        udid,
        "probe-session".into(),
        MetricsRequest {
            app_package: None,
            app_bundle_id: bundle,
        },
        uploads,
    );
    tokio::time::sleep(Duration::from_secs(seconds)).await;
    sampler.stop().await;
    while let Ok(body) = rx.try_recv() {
        if let Body::SessionMetrics(m) = body {
            println!("batch final={:?} samples={}", m.r#final, m.samples.len());
            for s in m.samples {
                println!(
                    "  device_cpu={:?} app_cpu={:?} app_mem_mb={:?} app={:?}",
                    s.device_cpu_pct, s.app_cpu_pct, s.app_mem_mb, s.app_id
                );
            }
        }
    }
    Ok(())
}
