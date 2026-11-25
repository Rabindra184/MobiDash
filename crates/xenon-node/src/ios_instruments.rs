//! App launch, app terminate and screenshots on an iPhone through the instruments services Xcode
//! uses (docs/adr/0019): CoreDeviceProxy over usbmuxd, the `idevice` crate's user-space TCP stack,
//! RSD, then `processcontrol` and `screenshot` on the instruments service hub. No WebDriverAgent,
//! no root, no tunnel daemon and no `devicectl` (ADR-0006).
//!
//! Measured on an iPhone 17 Pro Max (iOS 27.2.1, Developer Mode on, developer disk image mounted):
//! connecting takes about 100 ms, a launch 30–50 ms, a full-resolution screenshot about 240 ms and
//! a terminate 3 ms. A second connection next to a held one (a simulated location) and a capture
//! helper stream both carried on undisturbed, so each call opens its own connection.
//!
//! The services come from the developer disk image: they need Developer Mode and an image a
//! runner (WebDriverAgent, the input runner) has mounted since the phone last started.

use anyhow::{anyhow, Context, Result};
use futures_util::future::BoxFuture;
use idevice::core_device_proxy::CoreDeviceProxy;
use idevice::dvt::message::AuxValue;
use idevice::dvt::process_control::ProcessControlClient;
use idevice::dvt::remote_server::RemoteServerClient;
use idevice::dvt::screenshot::ScreenshotClient;
use idevice::provider::RsdProvider;
use idevice::rsd::RsdHandshake;
use idevice::{IdeviceService, ReadWrite, RsdService};
use std::time::Duration;
use tokio::sync::oneshot;

/// Connecting took 0.1–0.3 s; launching or capturing well under a second.
const CALL_TIMEOUT: Duration = Duration::from_secs(20);
const PROCESS_CONTROL: &str = "com.apple.instruments.server.services.processcontrol";

/// Why an instruments call failed, so app commands can answer with the right code.
#[derive(Debug)]
pub enum InstrumentsError {
    /// The service hub could not be reached: no Developer Mode, no developer disk image, the
    /// phone locked after a restart, or unplugged.
    Unavailable(String),
    /// The phone refused to launch the bundle: it is not installed, or not launchable.
    NotLaunched(String),
    Failed(String),
}

impl std::fmt::Display for InstrumentsError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            InstrumentsError::Unavailable(m)
            | InstrumentsError::NotLaunched(m)
            | InstrumentsError::Failed(m) => f.write_str(m),
        }
    }
}

/// What app commands and screenshots need of the phone, so tests can stand in.
pub trait Instruments: Send + Sync {
    /// Launch `bundle`, or bring it forward when it is running; its process id.
    fn launch<'a>(
        &'a self,
        udid: &'a str,
        bundle: &'a str,
    ) -> BoxFuture<'a, Result<u64, InstrumentsError>>;
    /// Stop `bundle`; `false` when it was not running.
    fn terminate<'a>(
        &'a self,
        udid: &'a str,
        bundle: &'a str,
    ) -> BoxFuture<'a, Result<bool, InstrumentsError>>;
    /// The screen as PNG, at the device's full resolution.
    fn screenshot<'a>(&'a self, udid: &'a str) -> BoxFuture<'a, Result<Vec<u8>, InstrumentsError>>;
}

#[derive(Default)]
pub struct IosInstruments;

enum Op {
    Launch(String),
    Terminate(String),
    Screenshot,
}

enum Done {
    Pid(u64),
    Terminated(bool),
    Png(Vec<u8>),
}

impl Instruments for IosInstruments {
    fn launch<'a>(
        &'a self,
        udid: &'a str,
        bundle: &'a str,
    ) -> BoxFuture<'a, Result<u64, InstrumentsError>> {
        Box::pin(async move {
            match call(udid, Op::Launch(bundle.to_string())).await? {
                Done::Pid(pid) => Ok(pid),
                _ => Err(InstrumentsError::Failed("unexpected answer".into())),
            }
        })
    }

    fn terminate<'a>(
        &'a self,
        udid: &'a str,
        bundle: &'a str,
    ) -> BoxFuture<'a, Result<bool, InstrumentsError>> {
        Box::pin(async move {
            match call(udid, Op::Terminate(bundle.to_string())).await? {
                Done::Terminated(was_running) => Ok(was_running),
                _ => Err(InstrumentsError::Failed("unexpected answer".into())),
            }
        })
    }

    fn screenshot<'a>(&'a self, udid: &'a str) -> BoxFuture<'a, Result<Vec<u8>, InstrumentsError>> {
        Box::pin(async move {
            match call(udid, Op::Screenshot).await? {
                Done::Png(png) => Ok(png),
                _ => Err(InstrumentsError::Failed("unexpected answer".into())),
            }
        })
    }
}

/// Run one operation on a connection of its own. The connection lives on a thread with a
/// single-threaded runtime: the crate's RSD futures are not `Send` for every lifetime, so the
/// Node's work-stealing runtime cannot hold them (as in `ios_location.rs`).
async fn call(udid: &str, op: Op) -> Result<Done, InstrumentsError> {
    let (tx, rx) = oneshot::channel();
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| InstrumentsError::Failed(format!("starting the instruments runtime: {e}")))?;
    let device = udid.to_string();
    std::thread::Builder::new()
        .name(format!("instruments-{udid}"))
        .spawn(move || {
            let result = runtime.block_on(async {
                tokio::time::timeout(CALL_TIMEOUT, run(&device, op))
                    .await
                    .unwrap_or_else(|_| {
                        Err(InstrumentsError::Unavailable(
                            "the instruments service did not answer".into(),
                        ))
                    })
            });
            let _ = tx.send(result);
        })
        .map_err(|e| InstrumentsError::Failed(format!("starting the instruments thread: {e}")))?;
    rx.await
        .map_err(|_| InstrumentsError::Failed("the instruments thread ended".into()))?
}

async fn run(udid: &str, op: Op) -> Result<Done, InstrumentsError> {
    let unavailable = |e: anyhow::Error| InstrumentsError::Unavailable(format!("{e:#}"));
    let provider = crate::ios_device::provider(udid)
        .await
        .map_err(unavailable)?;
    let proxy = CoreDeviceProxy::connect(&provider)
        .await
        .map_err(|e| anyhow!("CoreDeviceProxy (is Developer Mode on and the phone unlocked?): {e}"))
        .map_err(unavailable)?;
    let port = proxy.tunnel_info().server_rsd_port;
    let mut handle = proxy
        .create_software_tunnel()
        .map_err(|e| unavailable(anyhow!("tunnel: {e}")))?
        .to_async_handle();
    let stream = handle
        .connect_to_service_port(port)
        .await
        .map_err(|e| unavailable(anyhow!("RSD: {e}")))?;
    let mut handshake = RsdHandshake::new(stream)
        .await
        .map_err(|e| unavailable(anyhow!("RSD handshake: {e}")))?;
    let mut server = RemoteServerClient::connect_rsd(&mut handle, &mut handshake)
        .await
        .map_err(|e| {
            unavailable(anyhow!(
                "instruments service (is the developer disk image mounted? a runner mounts it): {e}"
            ))
        })?;
    server
        .read_message(0)
        .await
        .map_err(|e| unavailable(anyhow!("instruments service: {e}")))?;
    let failed =
        |what: &str, e: idevice::IdeviceError| InstrumentsError::Failed(format!("{what}: {e}"));
    match op {
        Op::Launch(bundle) => {
            let mut control = ProcessControlClient::new(&mut server)
                .await
                .map_err(|e| failed("process control", e))?;
            // Not KillExisting: a running app comes forward as it is, as on Android.
            match control.launch_app(&bundle, None, None, false, false).await {
                Ok(pid) => Ok(Done::Pid(pid)),
                // The phone answers a bundle it cannot launch with an error instead of a pid.
                Err(idevice::IdeviceError::UnexpectedResponse(_)) => {
                    Err(InstrumentsError::NotLaunched(format!(
                        "{bundle} could not be launched: is it installed?"
                    )))
                }
                Err(e) => Err(failed("launching", e)),
            }
        }
        Op::Terminate(bundle) => {
            let pid = pid_for(&mut server, &bundle)
                .await
                .map_err(|e| InstrumentsError::Failed(format!("finding {bundle}: {e:#}")))?;
            if pid == 0 {
                return Ok(Done::Terminated(false));
            }
            kill(&mut server, pid)
                .await
                .map_err(|e| InstrumentsError::Failed(format!("stopping {bundle}: {e:#}")))?;
            // `killPid:` has no answer; the app was gone within 250 ms on the test phone.
            for _ in 0..20 {
                tokio::time::sleep(Duration::from_millis(100)).await;
                let now = pid_for(&mut server, &bundle)
                    .await
                    .map_err(|e| InstrumentsError::Failed(format!("finding {bundle}: {e:#}")))?;
                if now != pid {
                    return Ok(Done::Terminated(true));
                }
            }
            Err(InstrumentsError::Failed(format!(
                "{bundle} was still running 2 s after it was told to stop"
            )))
        }
        Op::Screenshot => {
            let png = ScreenshotClient::new(&mut server)
                .await
                .map_err(|e| failed("screenshot service", e))?
                .take_screenshot()
                .await
                .map_err(|e| failed("taking the screenshot", e))?;
            Ok(Done::Png(png))
        }
    }
}

/// The process id of a running bundle, 0 when it is not running.
async fn pid_for<R: ReadWrite + 'static>(
    server: &mut RemoteServerClient<R>,
    bundle: &str,
) -> Result<u64> {
    let mut channel = server.make_channel(PROCESS_CONTROL).await?;
    channel
        .call_method(
            Some(plist::Value::String(
                "processIdentifierForBundleIdentifier:".into(),
            )),
            Some(vec![AuxValue::archived_value(bundle.to_string())]),
            true,
        )
        .await?;
    match channel.read_message().await?.data {
        Some(plist::Value::Integer(pid)) => Ok(pid.as_unsigned().unwrap_or(0)),
        other => Err(anyhow!("unexpected answer {other:?}")).context("process id"),
    }
}

/// `killPid:` with the pid as an archived number. The crate's own `kill_app` sends a bare
/// integer, which the phone answers by closing the whole connection without stopping anything
/// (iOS 27.2).
async fn kill<R: ReadWrite + 'static>(server: &mut RemoteServerClient<R>, pid: u64) -> Result<()> {
    let mut channel = server.make_channel(PROCESS_CONTROL).await?;
    channel
        .call_method(
            Some(plist::Value::String("killPid:".into())),
            Some(vec![AuxValue::archived_value(plist::Value::Integer(
                (pid as i64).into(),
            ))]),
            false,
        )
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// On a real iPhone with Developer Mode on and the developer disk image mounted:
    /// `XENON_TEST_IOS_UDID=<udid> cargo test -p xenon-node real_iphone -- --ignored`.
    /// Launches and stops Calculator; nothing else on the phone changes.
    #[tokio::test]
    #[ignore]
    async fn real_iphone_launch_screenshot_terminate() {
        let udid = std::env::var("XENON_TEST_IOS_UDID").expect("XENON_TEST_IOS_UDID");
        let phone = IosInstruments;
        let bundle = "com.apple.calculator";
        let started = std::time::Instant::now();
        let pid = phone.launch(&udid, bundle).await.unwrap();
        eprintln!("launch: pid {pid} in {:?}", started.elapsed());
        // Already running: brought forward, same process.
        assert_eq!(phone.launch(&udid, bundle).await.unwrap(), pid);
        tokio::time::sleep(Duration::from_secs(1)).await;
        let started = std::time::Instant::now();
        let png = phone.screenshot(&udid).await.unwrap();
        let size = crate::screenshot::png_size(&png).expect("a PNG");
        eprintln!(
            "screenshot: {size:?}, {} bytes in {:?}",
            png.len(),
            started.elapsed()
        );
        let started = std::time::Instant::now();
        assert!(phone.terminate(&udid, bundle).await.unwrap());
        eprintln!("terminate in {:?}", started.elapsed());
        assert!(!phone.terminate(&udid, bundle).await.unwrap());
        assert!(matches!(
            phone.launch(&udid, "dev.xenon.not.installed").await,
            Err(InstrumentsError::NotLaunched(_))
        ));
    }
}
