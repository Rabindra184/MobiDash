//! Simulated GPS location on an iPhone (docs/adr/0024), through the developer service
//! `LocationSimulation` that Xcode uses: CoreDeviceProxy over usbmuxd, the `idevice` crate's
//! user-space TCP stack, RSD, then the instruments service hub. No root, no tunnel daemon and no
//! `devicectl` (ADR-0006).
//!
//! The simulation lasts as long as its connection: measured on an iPhone 17 Pro Max (iOS 27.2),
//! a dropped connection gave the phone its real position back within about 35 s, and Maps still
//! showed the simulated one 5 s after. So the Node holds one connection per device while a
//! location is set, and clears it explicitly (cleanup, a `location: null` request) rather than
//! relying on the drop.

use anyhow::{anyhow, Context, Result};
use futures_util::future::BoxFuture;
use idevice::core_device_proxy::CoreDeviceProxy;
use idevice::dvt::location_simulation::LocationSimulationClient;
use idevice::dvt::remote_server::RemoteServerClient;
use idevice::provider::RsdProvider;
use idevice::rsd::RsdHandshake;
use idevice::{IdeviceService, RsdService};
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;
use tokio::sync::{mpsc, oneshot};
use tracing::{info, warn};

/// Opening the tunnel and the service took 0.1 s on the test phone.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);

/// What device configuration and cleanup need of location simulation, so tests can stand in.
pub trait LocationSim: Send + Sync {
    fn set<'a>(&'a self, udid: &'a str, latitude: f64, longitude: f64)
        -> BoxFuture<'a, Result<()>>;
    /// Stop simulating; `false` when nothing was simulated by this Node.
    fn clear<'a>(&'a self, udid: &'a str) -> BoxFuture<'a, Result<bool>>;
}

enum Op {
    Set(f64, f64, oneshot::Sender<Result<()>>),
    Clear(oneshot::Sender<Result<()>>),
}

/// One held connection per device that has a simulated location.
#[derive(Default)]
pub struct IosLocations {
    held: Mutex<HashMap<String, mpsc::Sender<Op>>>,
}

impl IosLocations {
    async fn ask(&self, udid: &str, op: impl Fn(oneshot::Sender<Result<()>>) -> Op) -> Result<()> {
        let existing = self.held.lock().unwrap().get(udid).cloned();
        let sender = match existing {
            Some(sender) if !sender.is_closed() => sender,
            _ => {
                let sender = start(udid.to_string()).await?;
                self.held
                    .lock()
                    .unwrap()
                    .insert(udid.to_string(), sender.clone());
                sender
            }
        };
        let (tx, rx) = oneshot::channel();
        sender
            .send(op(tx))
            .await
            .map_err(|_| anyhow!("the location connection closed"))?;
        rx.await
            .map_err(|_| anyhow!("the location connection closed"))?
    }
}

impl LocationSim for IosLocations {
    fn set<'a>(
        &'a self,
        udid: &'a str,
        latitude: f64,
        longitude: f64,
    ) -> BoxFuture<'a, Result<()>> {
        Box::pin(async move {
            let result = self.ask(udid, |tx| Op::Set(latitude, longitude, tx)).await;
            if result.is_err() {
                self.held.lock().unwrap().remove(udid);
            }
            result
        })
    }

    fn clear<'a>(&'a self, udid: &'a str) -> BoxFuture<'a, Result<bool>> {
        Box::pin(async move {
            let Some(sender) = self.held.lock().unwrap().remove(udid) else {
                return Ok(false);
            };
            if sender.is_closed() {
                // The connection is gone, and with it the simulation.
                return Ok(true);
            }
            let (tx, rx) = oneshot::channel();
            if sender.send(Op::Clear(tx)).await.is_err() {
                return Ok(true);
            }
            rx.await
                .map_err(|_| anyhow!("the location connection closed"))??;
            Ok(true)
        })
    }
}

/// Open the connection and return its mailbox once the service answers. The connection lives on
/// a thread of its own with a single-threaded runtime: the crate's RSD futures are not `Send`
/// for every lifetime, so the Node's work-stealing runtime cannot hold them.
async fn start(udid: String) -> Result<mpsc::Sender<Op>> {
    let (tx, rx) = mpsc::channel::<Op>(4);
    let (ready_tx, ready_rx) = oneshot::channel::<Result<()>>();
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .context("starting the location runtime")?;
    std::thread::Builder::new()
        .name(format!("location-{udid}"))
        .spawn(move || runtime.block_on(hold(udid, rx, ready_tx)))
        .context("starting the location thread")?;
    ready_rx.await.context("the location task ended")??;
    Ok(tx)
}

async fn hold(udid: String, mut rx: mpsc::Receiver<Op>, ready_tx: oneshot::Sender<Result<()>>) {
    {
        let session = async {
            let provider = crate::ios_device::provider(&udid).await?;
            let proxy = CoreDeviceProxy::connect(&provider)
                .await
                .map_err(|e| anyhow!("CoreDeviceProxy (is Developer Mode on?): {e}"))?;
            let port = proxy.tunnel_info().server_rsd_port;
            let mut handle = proxy
                .create_software_tunnel()
                .map_err(|e| anyhow!("tunnel: {e}"))?
                .to_async_handle();
            let stream = handle
                .connect_to_service_port(port)
                .await
                .map_err(|e| anyhow!("RSD: {e}"))?;
            let mut handshake = RsdHandshake::new(stream)
                .await
                .map_err(|e| anyhow!("RSD handshake: {e}"))?;
            let mut server = RemoteServerClient::connect_rsd(&mut handle, &mut handshake)
                .await
                .map_err(|e| {
                    anyhow!("instruments service (is the developer disk image mounted?): {e}")
                })?;
            server
                .read_message(0)
                .await
                .map_err(|e| anyhow!("instruments service: {e}"))?;
            anyhow::Ok((handle, server))
        };
        let (_handle, mut server) = match tokio::time::timeout(CONNECT_TIMEOUT, session).await {
            Ok(Ok(parts)) => parts,
            Ok(Err(e)) => {
                let _ = ready_tx.send(Err(e));
                return;
            }
            Err(_) => {
                let _ = ready_tx.send(Err(anyhow!("connecting timed out")));
                return;
            }
        };
        let mut location = match LocationSimulationClient::new(&mut server).await {
            Ok(client) => client,
            Err(e) => {
                let _ = ready_tx.send(Err(anyhow!("location simulation: {e}")));
                return;
            }
        };
        let _ = ready_tx.send(Ok(()));
        info!(device = udid, "location simulation connection open");
        while let Some(op) = rx.recv().await {
            match op {
                Op::Set(latitude, longitude, reply) => {
                    let result = location
                        .set(latitude, longitude)
                        .await
                        .map_err(|e| anyhow!("setting the location: {e}"));
                    let _ = reply.send(result);
                }
                Op::Clear(reply) => {
                    let result = location
                        .clear()
                        .await
                        .map_err(|e| anyhow!("clearing the location: {e}"));
                    let _ = reply.send(result);
                    break;
                }
            }
        }
        // Dropping the connection ends any simulation still running, a little later.
        warn!(device = udid, "location simulation connection closed");
    }
}
