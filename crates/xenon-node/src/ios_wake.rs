//! Waking a sleeping iPhone before a lease's screen capture
//! (docs/superpowers/specs/2026-12-05-ios-wake-before-capture-design.md).
//!
//! A capture of a phone whose screen is off starts and then sends no frame. So the Node reads the
//! display's state through CoreDevice and, only when the screen is off, presses Home twice: once
//! lights the lock screen, which would dim again within seconds, the second leaves it. Best effort
//! throughout (it needs Developer Mode): a phone that cannot be asked is captured as it is.
//!
//! Only the capture held for a lease wakes (`ios_hold.rs`). A viewer's stream is shared by all who
//! watch, view-only ones too (ADR-0015), so opening or recording a screen presses nothing.

use anyhow::{anyhow, Context, Result};
use idevice::core_device::{ButtonState, CoreDeviceServiceClient, IndigoHidClient};
use idevice::core_device_proxy::CoreDeviceProxy;
use idevice::provider::RsdProvider;
use idevice::rsd::RsdHandshake;
use idevice::{IdeviceError, IdeviceService, ReadWrite, RsdService};
use std::time::Duration;
use tokio::time::{timeout, timeout_at, Instant};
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

/// Press Home twice if the screen is off, then look again. Everything up to the first press must
/// be done by `deadline` and still be `wanted`; once pressed, both presses are made, since one
/// alone lights a lock screen that dims again under the capture.
async fn wake_if_off(
    phone: &mut impl Phone,
    deadline: Instant,
    wanted: impl Fn() -> bool,
) -> Result<Outcome> {
    let off = timeout_at(deadline, async {
        if !screen_is_off(&phone.backlight().await?) {
            return Ok::<_, anyhow::Error>(false);
        }
        phone.ready_button().await?;
        Ok(true)
    })
    .await
    .map_err(|_| anyhow!("the phone did not answer in time"))??;
    if !off {
        return Ok(Outcome::WasOn);
    }
    if !wanted() || Instant::now() >= deadline {
        return Err(anyhow!(
            "the capture was given up, or it is too late to press"
        ));
    }
    for _ in 0..2 {
        phone.press_home().await?;
        tokio::time::sleep(PRESS_GAP).await;
    }
    let after = timeout(LAST_READ, phone.backlight())
        .await
        .map_err(|_| anyhow!("pressed Home, but the screen could not be checked"))??;
    Ok(if screen_is_off(&after) {
        Outcome::StillOff
    } else {
        Outcome::Woke
    })
}

/// How long reaching the phone and getting ready to press may take.
const REACH_LIMIT: Duration = Duration::from_secs(4);
/// How long the look after the presses may take.
const LAST_READ: Duration = Duration::from_secs(2);
/// The most a wake adds before a capture: the above and the two presses with their gaps.
pub const WORST: Duration = Duration::from_secs(9);

/// Wake the iPhone if its screen is off, before the lease's capture of it. Never fails: the capture
/// is tried whatever happens here. `XENON_IOS_WAKE=0` turns it off.
pub async fn wake(udid: &str) {
    if std::env::var("XENON_IOS_WAKE").as_deref() == Ok("0") {
        return;
    }
    let result = timeout(WORST, attempt(udid))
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

/// Tries to reach a phone, and the wait between them: it can be off usbmuxd for a moment.
const REACH_TRIES: u32 = 3;
const REACH_GAP: Duration = Duration::from_millis(700);

/// Marks a failure to connect, which may pass, unlike a phone that refuses what is asked
/// (Developer Mode off, no such service).
#[derive(Debug)]
struct Unreached;

impl std::fmt::Display for Unreached {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("could not reach the phone")
    }
}

/// Try again only after [`Unreached`], and only while the answer is still `wanted`.
async fn retried<T>(
    wanted: impl Fn() -> bool,
    mut reach: impl AsyncFnMut() -> Result<T>,
) -> Result<T> {
    for _ in 1..REACH_TRIES {
        match reach().await {
            Err(e) if e.downcast_ref::<Unreached>().is_some() && wanted() => {
                tokio::time::sleep(REACH_GAP).await;
            }
            other => return other,
        }
    }
    reach().await
}

/// On a thread with a runtime of its own: the crate's RSD futures are not `Send` for every
/// lifetime (as in `ios_instruments.rs`). The thread outlives a caller that gives up, so it tries
/// no more and presses nothing once nobody waits for the answer.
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
                let deadline = Instant::now() + REACH_LIMIT;
                let wanted = || !tx.is_closed();
                let mut phone = timeout_at(
                    deadline,
                    retried(wanted, async || Connected::open(&device).await),
                )
                .await
                .map_err(|_| anyhow!("the phone did not answer in time"))??;
                wake_if_off(&mut phone, deadline, wanted).await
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
        let provider = crate::ios_device::provider(udid).await.context(Unreached)?;
        let proxy = CoreDeviceProxy::connect(&provider).await.map_err(|e| {
            let passing = matches!(e, IdeviceError::Socket(_) | IdeviceError::Usbmuxd(_));
            let error = anyhow!("CoreDeviceProxy: {e}");
            if passing {
                error.context(Unreached)
            } else {
                error
            }
        })?;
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
        timeout(REACH_LIMIT, self.read_backlight())
            .await
            .map_err(|_| anyhow!("no display information in time"))?
    }

    async fn ready_button(&mut self) -> Result<()> {
        let client = timeout(
            REACH_LIMIT,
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

    fn soon() -> Instant {
        Instant::now() + REACH_LIMIT
    }

    #[tokio::test(start_paused = true)]
    async fn a_phone_with_its_screen_off_gets_home_twice() {
        // `inactiveOn` is what an iPhone's dimmed always-on display answers.
        for off in ["inactiveOn", "inactiveOff", "inactive", "off"] {
            let mut phone = Fake::new(Ok(off));
            let outcome = wake_if_off(&mut phone, soon(), || true).await.unwrap();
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
            let _ = wake_if_off(&mut phone, soon(), || true).await;
            assert_eq!(phone.presses, 0, "{on:?}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_phone_that_drops_the_presses_is_reported_as_still_off() {
        let mut phone = Fake {
            wakes_after: usize::MAX,
            ..Fake::new(Ok("inactiveOn"))
        };
        let outcome = wake_if_off(&mut phone, soon(), || true).await.unwrap();
        assert_eq!(outcome, Outcome::StillOff);
    }

    #[tokio::test(start_paused = true)]
    async fn a_capture_given_up_presses_nothing() {
        let mut phone = Fake::new(Ok("inactiveOn"));
        assert!(wake_if_off(&mut phone, soon(), || false).await.is_err());
        assert_eq!(phone.presses, 0);
    }

    #[tokio::test(start_paused = true)]
    async fn too_late_for_the_first_press_means_no_press_at_all() {
        let mut phone = Fake::new(Ok("inactiveOn"));
        assert!(wake_if_off(&mut phone, Instant::now(), || true)
            .await
            .is_err());
        assert_eq!(phone.presses, 0);
    }

    #[tokio::test(start_paused = true)]
    async fn a_second_press_follows_the_first_whatever_the_deadline() {
        let mut phone = Fake::new(Ok("inactiveOn"));
        // Runs out during the gap after the first press.
        let deadline = Instant::now() + Duration::from_millis(100);
        let outcome = wake_if_off(&mut phone, deadline, || true).await.unwrap();
        assert_eq!((outcome, phone.presses), (Outcome::Woke, 2));
    }

    /// How often `retried` asked, for a phone failing with `error` every time.
    async fn tries(wanted: bool, error: impl Fn() -> anyhow::Error) -> u32 {
        let mut calls = 0;
        let gone: Result<()> = retried(
            || wanted,
            async || {
                calls += 1;
                Err(error())
            },
        )
        .await;
        assert!(gone.is_err());
        calls
    }

    #[tokio::test(start_paused = true)]
    async fn only_a_failure_to_connect_is_tried_again_and_only_while_wanted() {
        let off_the_bus = || anyhow!("device not found").context(Unreached);
        assert_eq!(tries(true, off_the_bus).await, REACH_TRIES);
        assert_eq!(tries(false, off_the_bus).await, 1);
        assert_eq!(tries(true, || anyhow!("Developer Mode is off")).await, 1);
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
