//! What this Node will attempt on each device (docs/adr/0019). Derived from the device's platform
//! and the Node's configuration only: no probing of the device. The same table answers the Hub's
//! inventory and the Node's own `unsupported` refusals, so the two cannot disagree.

use crate::config::Config;
use xenon_proto::{Platform, ReportedDevice};

pub const STREAM: &str = "stream.open";
/// Touches and keys on a live stream; no command of its own.
pub const INPUT: &str = "screen.input";
pub const RECORDING: &str = "session.recording";
pub const SCREENSHOT: &str = "device.screenshot";
pub const APP_INSTALL: &str = "app.install";
pub const APP_UNINSTALL: &str = "app.uninstall";
pub const APP_LAUNCH: &str = "app.launch";
pub const APP_TERMINATE: &str = "app.terminate";
pub const CLEANUP: &str = "device.cleanup";
pub const AUTOMATION: &str = "automation.start";

/// The parts of the Node's configuration that decide what it can do.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Features {
    /// `XENON_IOS_CAPTURE_APP` is set: iPhones can be streamed and recorded.
    pub ios_capture: bool,
    /// `XENON_IOS_INPUT_XCTESTRUN` is set: input on an iPhone stream.
    pub ios_input: bool,
    /// `XENON_IOS_WDA_XCTESTRUN` is set: WebDriver sessions on an iPhone (XEN-051).
    pub ios_wda: bool,
}

impl Features {
    pub fn from_config(config: &Config) -> Self {
        Features {
            ios_capture: config.ios_capture_app.is_some(),
            ios_input: config.ios_input_xctestrun.is_some(),
            ios_wda: config.ios_wda_xctestrun.is_some(),
        }
    }
}

/// Every capability of a device on this Node, in a stable order.
pub fn of(platform: Platform, features: Features) -> Vec<&'static str> {
    let mut all = Vec::new();
    match platform {
        Platform::Android => all.extend([
            STREAM,
            INPUT,
            RECORDING,
            SCREENSHOT,
            APP_INSTALL,
            APP_UNINSTALL,
            APP_LAUNCH,
            APP_TERMINATE,
        ]),
        Platform::Ios => {
            if features.ios_capture {
                all.extend([STREAM, RECORDING]);
                // Input rides on a stream, so it needs the capture helper too. So do stills: the
                // stream's input runner takes them (XEN-113).
                if features.ios_input {
                    all.extend([INPUT, SCREENSHOT]);
                }
            }
            // Or the WebDriverAgent of an Appium session (XEN-123), while one runs.
            if features.ios_wda && !all.contains(&SCREENSHOT) {
                all.push(SCREENSHOT);
            }
            // No way to launch or stop an app without WebDriverAgent or a developer disk image
            // (ADR-0006).
            all.extend([APP_INSTALL, APP_UNINSTALL]);
        }
    }
    all.push(CLEANUP);
    // The Node runs iOS sessions only on a WebDriverAgent it starts itself (XEN-051).
    if platform == Platform::Android || features.ios_wda {
        all.push(AUTOMATION);
    }
    all
}

/// Whether `name` is in the vocabulary at all: lease and stream-close commands are not device
/// capabilities and are never refused by this table.
pub fn is_capability(name: &str) -> bool {
    [
        STREAM,
        INPUT,
        RECORDING,
        SCREENSHOT,
        APP_INSTALL,
        APP_UNINSTALL,
        APP_LAUNCH,
        APP_TERMINATE,
        CLEANUP,
        AUTOMATION,
    ]
    .contains(&name)
}

pub fn supports(platform: Platform, features: Features, capability: &str) -> bool {
    of(platform, features).contains(&capability)
}

/// The inventory as the Hub should see it: each device with its capabilities.
pub fn stamp(devices: Vec<ReportedDevice>, features: Features) -> Vec<ReportedDevice> {
    devices
        .into_iter()
        .map(|mut d| {
            d.capabilities = Some(
                of(d.platform, features)
                    .iter()
                    .map(|c| c.to_string())
                    .collect(),
            );
            d
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const NONE: Features = Features {
        ios_capture: false,
        ios_input: false,
        ios_wda: false,
    };
    const ALL: Features = Features {
        ios_capture: true,
        ios_input: true,
        ios_wda: true,
    };

    #[test]
    fn android_needs_nothing_configured() {
        assert_eq!(of(Platform::Android, NONE), of(Platform::Android, ALL));
        for c in [STREAM, INPUT, RECORDING, SCREENSHOT, APP_LAUNCH, CLEANUP] {
            assert!(supports(Platform::Android, NONE, c), "{c}");
        }
    }

    #[test]
    fn ios_streams_and_records_only_with_the_capture_helper() {
        assert!(!supports(Platform::Ios, NONE, STREAM));
        assert!(!supports(Platform::Ios, NONE, RECORDING));
        assert!(supports(Platform::Ios, ALL, STREAM));
        assert!(supports(Platform::Ios, ALL, RECORDING));
        // The input runner alone is not enough: input rides on a stream.
        let runner_only = Features {
            ios_input: true,
            ..NONE
        };
        assert!(!supports(Platform::Ios, runner_only, INPUT));
        assert!(supports(Platform::Ios, ALL, INPUT));
    }

    #[test]
    fn ios_stills_need_the_streams_input_runner() {
        let capture_only = Features {
            ios_capture: true,
            ..NONE
        };
        let runner_only = Features {
            ios_input: true,
            ..NONE
        };
        assert!(!supports(Platform::Ios, capture_only, SCREENSHOT));
        assert!(!supports(Platform::Ios, runner_only, SCREENSHOT));
        assert!(supports(Platform::Ios, ALL, SCREENSHOT));
    }

    #[test]
    fn ios_never_offers_what_the_node_refuses() {
        for c in [APP_LAUNCH, APP_TERMINATE] {
            assert!(!supports(Platform::Ios, ALL, c), "{c}");
        }
        for c in [APP_INSTALL, APP_UNINSTALL, CLEANUP] {
            assert!(supports(Platform::Ios, NONE, c), "{c}");
        }
    }

    #[test]
    fn ios_webdriver_sessions_need_the_nodes_webdriveragent() {
        assert!(!supports(Platform::Ios, NONE, AUTOMATION));
        let wda_only = Features {
            ios_wda: true,
            ..NONE
        };
        assert!(supports(Platform::Ios, wda_only, AUTOMATION));
        assert!(supports(Platform::Android, NONE, AUTOMATION));
    }

    #[test]
    fn cleanup_is_never_refused_and_lease_commands_are_not_capabilities() {
        for p in [Platform::Android, Platform::Ios] {
            assert!(supports(p, NONE, CLEANUP));
        }
        for name in [
            "lease.grant",
            "lease.end",
            "stream.close",
            "automation.stop",
        ] {
            assert!(!is_capability(name), "{name}");
        }
        for c in of(Platform::Android, ALL) {
            assert!(is_capability(c), "{c}");
        }
    }

    #[test]
    fn stamping_sets_the_list_on_every_device() {
        let device = |udid: &str, platform| ReportedDevice {
            udid: udid.into(),
            platform,
            os_version: "1".into(),
            model: None,
            manufacturer: None,
            name: None,
            device_type: None,
            ready: true,
            audio: None,
            capabilities: None,
        };
        let stamped = stamp(
            vec![device("a", Platform::Android), device("i", Platform::Ios)],
            NONE,
        );
        assert!(stamped[0]
            .capabilities
            .as_ref()
            .unwrap()
            .contains(&SCREENSHOT.to_string()));
        assert_eq!(
            stamped[1].capabilities.as_deref().unwrap(),
            ["app.install", "app.uninstall", "device.cleanup"]
        );
    }
}
