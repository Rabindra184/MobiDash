//! Waking a sleeping iPhone before its screen is captured
//! (docs/superpowers/specs/2026-12-05-ios-wake-before-capture-design.md).
//!
//! A capture of a phone whose screen is off starts and then sends no frame. So the Node reads the
//! display's state through CoreDevice and, only when the screen is off, presses Home twice: once
//! lights the lock screen, which would dim again within seconds, the second leaves it. Best effort
//! throughout (it needs Developer Mode): a phone that cannot be asked is captured as it is.

use anyhow::{anyhow, Result};
use idevice::core_device::{ButtonState, CoreDeviceServiceClient, IndigoHidClient};
use idevice::core_device_proxy::CoreDeviceProxy;
use idevice::provider::RsdProvider;
use idevice::rsd::RsdHandshake;
use idevice::{IdeviceService, ReadWrite, RsdService};
use std::time::Duration;
use tracing::info;

/// What waking asks of a phone. Not `Send`: it runs on a thread of its own (`attempt`).
trait Phone {
    /// The display's `backlightState`.
    async fn backlight(&mut self) -> Result<String>;
    async fn press_home(&mut self) -> Result<()>;
}

/// Between the two presses, and after the last before the capture starts, so that the phone has
/// acted on each.
const PRESS_GAP: Duration = Duration::from_secs(1);

/// Only the states known to show nothing: `inactiveOn` is an always-on display dimmed. Anything
/// else, an unknown state too, is left alone, since Home on an awake phone leaves its app.
fn screen_is_off(backlight: &str) -> bool {
    backlight == "off" || backlight.starts_with("inactive")
}

/// Press Home twice if the screen is off; true when it did.
async fn wake_if_off(phone: &mut impl Phone) -> Result<bool> {
    if !screen_is_off(&phone.backlight().await?) {
        return Ok(false);
    }
    for _ in 0..2 {
        phone.press_home().await?;
        tokio::time::sleep(PRESS_GAP).await;
    }
    Ok(true)
}

/// The whole attempt, so a phone that does not answer cannot hold up the capture's start.
const LIMIT: Duration = Duration::from_secs(10);

/// Wake the iPhone if its screen is off, before capturing it. Never fails: the capture is tried
/// whatever happens here. `XENON_IOS_WAKE=0` turns it off.
pub async fn wake(udid: &str) {
    if std::env::var("XENON_IOS_WAKE").as_deref() == Ok("0") {
        return;
    }
    match attempt(udid).await {
        Ok(true) => info!(device = udid, "the iPhone's screen was off; woke it"),
        Ok(false) => {}
        // Said aloud: it explains a capture that then fails for want of a picture.
        Err(e) => info!(device = udid, error = %format!("{e:#}"), "could not wake the iPhone"),
    }
}

/// On a thread with a runtime of its own: the crate's RSD futures are not `Send` for every
/// lifetime (as in `ios_instruments.rs`).
async fn attempt(udid: &str) -> Result<bool> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let device = udid.to_string();
    std::thread::Builder::new()
        .name(format!("wake-{udid}"))
        .spawn(move || {
            let result = runtime.block_on(async {
                tokio::time::timeout(LIMIT, async {
                    let mut phone = Connected::open(&device).await?;
                    wake_if_off(&mut phone).await
                })
                .await
                .unwrap_or_else(|_| Err(anyhow!("the phone did not answer")))
            });
            let _ = tx.send(result);
        })?;
    rx.await.map_err(|_| anyhow!("the wake thread ended"))?
}

/// The developer tunnel to a phone and what was found on it.
struct Connected {
    handle: idevice::tcp::handle::AdapterHandle,
    handshake: RsdHandshake,
    hid: Option<IndigoHidClient<Box<dyn ReadWrite>>>,
}

impl Connected {
    async fn open(udid: &str) -> Result<Self> {
        let provider = crate::ios_device::provider(udid).await?;
        let proxy = CoreDeviceProxy::connect(&provider)
            .await
            .map_err(|e| anyhow!("CoreDeviceProxy: {e}"))?;
        let port = proxy.tunnel_info().server_rsd_port;
        let mut handle = proxy
            .create_software_tunnel()
            .map_err(|e| anyhow!("tunnel: {e}"))?
            .to_async_handle();
        let stream = handle
            .connect_to_service_port(port)
            .await
            .map_err(|e| anyhow!("RSD: {e}"))?;
        let handshake = RsdHandshake::new(stream)
            .await
            .map_err(|e| anyhow!("RSD handshake: {e}"))?;
        Ok(Connected {
            handle,
            handshake,
            hid: None,
        })
    }
}

const DEVICE_INFO: &str = "com.apple.coredevice.deviceinfo";
/// HID Consumer page, Menu: the Home button.
const HOME: (u64, u64) = (0x0C, 0x40);
/// How long Home is held down, and how long the connection is kept after: the phone dispatches
/// events later, and closing at once can drop them.
const HOLD: Duration = Duration::from_millis(50);
const FLUSH: Duration = Duration::from_millis(100);

impl Phone for Connected {
    async fn backlight(&mut self) -> Result<String> {
        let port = self
            .handshake
            .services
            .get(DEVICE_INFO)
            .ok_or_else(|| anyhow!("the phone offers no device information service"))?
            .port;
        let stream: Box<dyn ReadWrite> = Box::new(
            self.handle
                .connect_to_service_port(port)
                .await
                .map_err(|e| anyhow!("device information: {e}"))?,
        );
        let mut service = CoreDeviceServiceClient::new(stream)
            .await
            .map_err(|e| anyhow!("device information: {e}"))?;
        let reply = service
            .invoke("com.apple.coredevice.feature.getdisplayinfo", None)
            .await
            .map_err(|e| anyhow!("display information: {e}"))?;
        backlight_of(&reply).ok_or_else(|| anyhow!("no backlightState in the display information"))
    }

    async fn press_home(&mut self) -> Result<()> {
        if self.hid.is_none() {
            let client = IndigoHidClient::connect_rsd(&mut self.handle, &mut self.handshake)
                .await
                .map_err(|e| anyhow!("the button service: {e}"))?;
            self.hid = Some(client);
        }
        let hid = self.hid.as_mut().expect("just connected");
        hid.send_button(HOME.0, HOME.1, ButtonState::Down).await?;
        tokio::time::sleep(HOLD).await;
        hid.send_button(HOME.0, HOME.1, ButtonState::Up).await?;
        tokio::time::sleep(FLUSH).await;
        Ok(())
    }
}

fn backlight_of(reply: &plist::Value) -> Option<String> {
    reply
        .as_dictionary()?
        .get("backlightState")?
        .as_string()
        .map(String::from)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fake {
        backlight: Result<&'static str, &'static str>,
        presses: usize,
    }

    impl Phone for Fake {
        async fn backlight(&mut self) -> Result<String> {
            self.backlight.map(String::from).map_err(|e| anyhow!(e))
        }

        async fn press_home(&mut self) -> Result<()> {
            self.presses += 1;
            Ok(())
        }
    }

    async fn presses_for(backlight: Result<&'static str, &'static str>) -> usize {
        let mut phone = Fake {
            backlight,
            presses: 0,
        };
        let _ = wake_if_off(&mut phone).await;
        phone.presses
    }

    #[tokio::test(start_paused = true)]
    async fn a_phone_with_its_screen_off_gets_home_twice() {
        // `inactiveOn` is what an iPhone's dimmed always-on display answers.
        for off in ["inactiveOn", "inactiveOff", "inactive", "off"] {
            assert_eq!(presses_for(Ok(off)).await, 2, "{off}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_phone_that_is_awake_or_unclear_is_never_touched() {
        for on in ["activeOn", "activeDimmed", "unknown", ""] {
            assert_eq!(presses_for(Ok(on)).await, 0, "{on:?}");
        }
        assert_eq!(presses_for(Err("no Developer Mode")).await, 0);
    }

    #[test]
    fn reads_the_backlight_state_from_the_display_information() {
        let mut reply = plist::Dictionary::new();
        reply.insert("backlightState".into(), "inactiveOn".into());
        assert_eq!(
            backlight_of(&plist::Value::Dictionary(reply)).as_deref(),
            Some("inactiveOn")
        );
        assert_eq!(
            backlight_of(&plist::Value::Dictionary(Default::default())),
            None
        );
    }
}
