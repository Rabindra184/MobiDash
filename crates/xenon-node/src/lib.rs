//! The Xenon Node agent as a library: the `xenon-node` binary (src/main.rs) and the examples are
//! built on it. See the binary's docs for the environment it reads.

pub mod adb;
pub mod android_agent;
pub mod apps;
pub mod artifacts;
pub mod audio;
pub mod automation;
pub mod capabilities;
pub mod capture;
pub mod cleanup;
pub mod clipboard;
pub mod config;
pub mod crash_reports;
pub mod device_config;
pub mod emulator_ca;
pub mod evidence;
pub mod health;
pub mod http;
pub mod hub;
pub mod ios;
pub mod ios_device;
pub mod ios_instruments;
pub mod ios_location;
pub mod leases;
pub mod live_logs;
pub mod metrics;
pub mod mp4;
pub mod native;
pub mod net_tunnel;
pub mod network_profile;
pub mod process_tree;
pub mod recording;
pub mod reinstall;
pub mod renewal;
pub mod scrcpy;
pub mod screenshot;
pub mod sim_install;
pub mod simulator;
pub mod state;
pub mod stream;
pub mod telemetry;
#[cfg(all(test, unix))]
pub(crate) mod test_support;
pub mod tls;
pub mod vpn_shaping;
pub mod wda;
