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
use std::collections::HashMap;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;
use tokio::time::timeout;
use tracing::{info, warn};

/// What waking asks of a phone. Not `Send`: it runs on a thread of its own (`attempt`).
trait Phone {
    /// The display's `backlightState`.
    async fn backlight(&mut self) -> Result<String>;
    /// Connect what the presses need, so that a press itself is quick.
    async fn ready_button(&mut self) -> Result<()>;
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

/// What an attempt found and did.
#[derive(Debug, PartialEq, Eq)]
enum Outcome {
    WasOn,
    Woke,
    /// Pressed, and the display still reports itself off: the phone dropped the presses.
    StillOff,
}

/// Press Home twice if the screen is off, then look again. `wanted` is asked before each press:
/// a capture given up meanwhile must not press anything.
async fn wake_if_off(phone: &mut impl Phone, wanted: impl Fn() -> bool) -> Result<Outcome> {
    if !screen_is_off(&phone.backlight().await?) {
        return Ok(Outcome::WasOn);
    }
    phone.ready_button().await?;
    for _ in 0..2 {
        if !wanted() {
            return Err(anyhow!("the capture was given up"));
        }
        phone.press_home().await?;
        tokio::time::sleep(PRESS_GAP).await;
    }
    Ok(if screen_is_off(&phone.backlight().await?) {
        Outcome::StillOff
    } else {
        Outcome::Woke
    })
}

/// How long a capture's start waits for the whole attempt, and how long one step of it may take.
/// With the capture's 20 s wait for a first frame it stays under a mid-lease recording's 25 s
/// (`recording::START_TIMEOUT`); the presses and their gaps take about 2.3 s of it.
pub const LIMIT: Duration = Duration::from_secs(4);

/// One attempt at a time per phone: captures starting together would each find the screen off and
/// press Home again.
fn turn(udid: &str) -> Arc<tokio::sync::Mutex<()>> {
    static TURNS: LazyLock<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> =
        LazyLock::new(Mutex::default);
    TURNS
        .lock()
        .unwrap()
        .entry(udid.to_string())
        .or_default()
        .clone()
}

/// Wake the iPhone if its screen is off, before capturing it. Never fails: the capture is tried
/// whatever happens here. `XENON_IOS_WAKE=0` turns it off.
pub async fn wake(udid: &str) {
    if std::env::var("XENON_IOS_WAKE").as_deref() == Ok("0") {
        return;
    }
    let turn = turn(udid);
    let result = timeout(LIMIT, async {
        let _turn = turn.lock().await;
        attempt(udid).await
    })
    .await
    .unwrap_or_else(|_| Err(anyhow!("the phone did not answer in time")));
    match result {
        Ok(Outcome::WasOn) => {}
        Ok(Outcome::Woke) => info!(device = udid, "the iPhone's screen was off; woke it"),
        Ok(Outcome::StillOff) => warn!(
            device = udid,
            "the iPhone's screen is off and pressing Home did not wake it; unlock it by hand"
        ),
        // Said aloud: it explains a capture that then fails for want of a picture.
        Err(e) => info!(device = udid, error = %format!("{e:#}"), "could not wake the iPhone"),
    }
}

/// Tries to reach a phone, and the wait between them. For some seconds after a capture closes the
/// phone leaves usbmuxd for a moment, twice, and connecting then fails (measured 2026-12-05).
const REACH_TRIES: u32 = 3;
const REACH_GAP: Duration = Duration::from_millis(700);

async fn retried<T>(mut reach: impl AsyncFnMut() -> Result<T>) -> Result<T> {
    for _ in 1..REACH_TRIES {
        if let Ok(reached) = reach().await {
            return Ok(reached);
        }
        tokio::time::sleep(REACH_GAP).await;
    }
    reach().await
}

/// On a thread with a runtime of its own: the crate's RSD futures are not `Send` for every
/// lifetime (as in `ios_instruments.rs`). The thread outlives a caller that gives up, so each
/// step has its own limit and nothing is pressed once nobody waits for the answer.
async fn attempt(udid: &str) -> Result<Outcome> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let device = udid.to_string();
    std::thread::Builder::new()
        .name(format!("wake-{udid}"))
        .spawn(move || {
            let result = runtime.block_on(async {
                // Only reaching it is tried again: nothing is pressed yet.
                let mut phone = retried(async || {
                    let mut phone = timeout(LIMIT, Connected::open(&device))
                        .await
                        .map_err(|_| anyhow!("the phone did not answer"))??;
                    phone.backlight().await?;
                    Ok(phone)
                })
                .await?;
                wake_if_off(&mut phone, || !tx.is_closed()).await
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

    async fn read_backlight(&mut self) -> Result<String> {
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
}

const SEND: Duration = Duration::from_secs(1);
const DEVICE_INFO: &str = "com.apple.coredevice.deviceinfo";
/// HID Consumer page, Menu: the Home button.
const HOME: (u64, u64) = (0x0C, 0x40);
/// How long Home is held down, and how long the connection is kept after: the phone dispatches
/// events later, and closing at once can drop them.
const HOLD: Duration = Duration::from_millis(50);
const FLUSH: Duration = Duration::from_millis(100);

impl Phone for Connected {
    async fn backlight(&mut self) -> Result<String> {
        timeout(LIMIT, self.read_backlight())
            .await
            .map_err(|_| anyhow!("no display information in time"))?
    }

    async fn ready_button(&mut self) -> Result<()> {
        let client = timeout(
            LIMIT,
            IndigoHidClient::connect_rsd(&mut self.handle, &mut self.handshake),
        )
        .await
        .map_err(|_| anyhow!("the button service did not answer"))?
        .map_err(|e| anyhow!("the button service: {e}"))?;
        self.hid = Some(client);
        Ok(())
    }

    /// Never cancelled from outside between down and up, which would leave Home held: each send
    /// has its own limit, and up is sent whatever down answered.
    async fn press_home(&mut self) -> Result<()> {
        let hid = self
            .hid
            .as_mut()
            .ok_or_else(|| anyhow!("the button service is not connected"))?;
        let down = timeout(SEND, hid.send_button(HOME.0, HOME.1, ButtonState::Down)).await;
        tokio::time::sleep(HOLD).await;
        let up = timeout(SEND, hid.send_button(HOME.0, HOME.1, ButtonState::Up)).await;
        down.map_err(|_| anyhow!("Home down was not taken"))??;
        up.map_err(|_| anyhow!("Home up was not taken"))??;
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

    /// A phone that answers `before` until it has had `wakes_after` presses.
    struct Fake {
        before: Result<&'static str, &'static str>,
        wakes_after: usize,
        presses: usize,
    }

    impl Fake {
        fn new(before: Result<&'static str, &'static str>) -> Self {
            Fake {
                before,
                wakes_after: 2,
                presses: 0,
            }
        }
    }

    impl Phone for Fake {
        async fn backlight(&mut self) -> Result<String> {
            if self.presses >= self.wakes_after {
                return Ok("activeOn".into());
            }
            self.before.map(String::from).map_err(|e| anyhow!(e))
        }

        async fn ready_button(&mut self) -> Result<()> {
            Ok(())
        }

        async fn press_home(&mut self) -> Result<()> {
            self.presses += 1;
            Ok(())
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_phone_with_its_screen_off_gets_home_twice() {
        // `inactiveOn` is what an iPhone's dimmed always-on display answers.
        for off in ["inactiveOn", "inactiveOff", "inactive", "off"] {
            let mut phone = Fake::new(Ok(off));
            let outcome = wake_if_off(&mut phone, || true).await.unwrap();
            assert_eq!((outcome, phone.presses), (Outcome::Woke, 2), "{off}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_phone_that_is_awake_or_unclear_is_never_touched() {
        for on in [
            Ok("activeOn"),
            Ok("activeDimmed"),
            Ok("unknown"),
            Ok(""),
            Err("no Developer Mode"),
        ] {
            let mut phone = Fake::new(on);
            let _ = wake_if_off(&mut phone, || true).await;
            assert_eq!(phone.presses, 0, "{on:?}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_phone_that_drops_the_presses_is_reported_as_still_off() {
        let mut phone = Fake {
            wakes_after: usize::MAX,
            ..Fake::new(Ok("inactiveOn"))
        };
        let outcome = wake_if_off(&mut phone, || true).await.unwrap();
        assert_eq!(outcome, Outcome::StillOff);
    }

    #[tokio::test(start_paused = true)]
    async fn a_capture_given_up_presses_nothing() {
        let mut phone = Fake::new(Ok("inactiveOn"));
        assert!(wake_if_off(&mut phone, || false).await.is_err());
        assert_eq!(phone.presses, 0);
    }

    #[tokio::test(start_paused = true)]
    async fn a_phone_off_the_bus_for_a_moment_is_reached_on_a_later_try() {
        let mut calls = 0;
        let reached = retried(async || {
            calls += 1;
            if calls < 2 {
                Err(anyhow!("device not found"))
            } else {
                Ok(calls)
            }
        })
        .await;
        assert_eq!(reached.unwrap(), 2);

        let mut calls = 0;
        let gone: Result<()> = retried(async || {
            calls += 1;
            Err(anyhow!("device not found"))
        })
        .await;
        assert!(gone.is_err());
        assert_eq!(calls, REACH_TRIES);
    }

    #[test]
    fn one_phone_has_one_turn_and_two_phones_two() {
        assert!(Arc::ptr_eq(&turn("00008150-A"), &turn("00008150-A")));
        assert!(!Arc::ptr_eq(&turn("00008150-A"), &turn("00008150-B")));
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
