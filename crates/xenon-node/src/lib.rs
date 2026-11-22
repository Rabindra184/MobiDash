//! The Xenon Node agent as a library: the `xenon-node` binary (src/main.rs) and the examples are
//! built on it. See the binary's docs for the environment it reads.

pub mod adb;
pub mod apps;
pub mod artifacts;
pub mod audio;
pub mod automation;
pub mod cleanup;
pub mod config;
pub mod http;
pub mod hub;
pub mod ios;
pub mod leases;
pub mod native;
pub mod scrcpy;
pub mod state;
pub mod stream;
pub mod tls;
