//! On-phone network shaping for the Android agent's VPN (ADR-0049, XEN-133).
//!
//! The agent's `VpnService` hands the tun fd to [`engine::run`] on its own thread. The loop
//! terminates the app's TCP with smoltcp and relays UDP itself, re-originating everything over
//! sockets protected from the VPN, so traffic leaves by the phone's own network and never
//! crosses the lab. Delay and rate are applied on the relay's queues; UDP may also be lost.
//!
//! Everything but the JNI glue (`android`) builds and is tested on the host: the tests hand the
//! loop one end of a datagram socketpair in place of the tun.

pub mod engine;
pub mod limits;
pub mod net;
pub mod packet;
pub mod shape;
pub mod tcp;
pub mod tun;
pub mod udp;

#[cfg(target_os = "android")]
mod android;

pub use engine::{run, Config, Control};
pub use limits::Limits;
pub use net::{OpenError, Protected, Upstream};
pub use shape::Shape;
