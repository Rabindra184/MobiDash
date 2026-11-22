//! Call-audio validation (ADR-0016): capture a device's audio, decide whether a marker, DTMF or
//! speech was heard, and keep the recording as evidence. Android only so far; iOS will use an
//! app-side downlink tap.

pub mod analysis;
pub mod android;
pub mod capture;
pub mod heard;
pub mod transcribe;
pub mod wav;
