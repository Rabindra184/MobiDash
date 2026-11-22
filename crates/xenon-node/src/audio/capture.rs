//! A bounded recording of a device's audio for one listen window (ADR-0016).

use super::android::{self, AudioState};
use crate::scrcpy::{self, AudioStart, Packet, AUDIO_CHANNELS, AUDIO_SAMPLE_RATE};
use anyhow::Result;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::task::JoinHandle;

/// Longest listen window, so a recording stays bounded (48 kHz stereo s16: ~58 MB).
pub const MAX_WINDOW: Duration = Duration::from_secs(300);
/// A pts gap longer than this is filled with silence: `voice-call-downlink` sends nothing while
/// the downlink is silent, and the evidence should keep real time.
const GAP_FILL_US: u64 = 30_000;

/// Why a recording could not start, in the runtime's error terms.
#[derive(Debug)]
pub enum StartError {
    /// The device cannot capture (reason for the timeline).
    Unsupported(String),
    Failed(anyhow::Error),
}

#[derive(Default)]
struct Buffer {
    /// Interleaved 48 kHz stereo samples, gaps filled.
    samples: Vec<i16>,
    next_pts_us: Option<u64>,
    filled_us: u64,
    packets: u64,
    ended: Option<String>,
}

pub struct Recording {
    pub source: String,
    /// The device's audio state when the source was chosen.
    pub state: Option<AudioState>,
    pub started: Instant,
    pub window: Duration,
    /// Start attempts it took (scrcpy sometimes hangs at start; ADR-0016).
    pub attempts: u32,
    buffer: Arc<Mutex<Buffer>>,
    task: JoinHandle<()>,
}

impl Drop for Recording {
    fn drop(&mut self) {
        // Dropping the task drops the scrcpy session: the server stops, the forward is removed.
        self.task.abort();
    }
}

/// Snapshot of what was recorded so far.
pub struct Snapshot {
    pub samples: Vec<i16>,
    pub filled_ms: u64,
    pub packets: u64,
    /// Set once capture stopped early (socket closed, server died).
    pub ended: Option<String>,
}

impl Recording {
    /// Starts capturing `serial` for `window`, choosing the source from the device's audio mode
    /// (the downlink in a call, playback otherwise). Returns once the source is open.
    pub async fn start(
        adb: &str,
        serial: &str,
        window: Duration,
    ) -> std::result::Result<Recording, StartError> {
        let window = window.min(MAX_WINDOW);
        let sdk = android::sdk(adb, serial).await.ok_or_else(|| {
            StartError::Failed(anyhow::anyhow!("could not read the device's SDK level"))
        })?;
        if let Some(reason) = android::capture_unavailable(sdk) {
            return Err(StartError::Unsupported(format!(
                "this device cannot capture audio ({reason}: scrcpy needs Android 11+)"
            )));
        }
        let state = android::audio_state(adb, serial).await;
        let source = android::choose_source(state.as_ref());
        let mut last_error = None;
        for attempt in 1..=2 {
            match scrcpy::start_audio(adb, serial, source, android::START_WAIT).await {
                Ok(AudioStart::Live(session)) => {
                    let buffer = Arc::new(Mutex::new(Buffer::default()));
                    let task = tokio::spawn(read(session, buffer.clone(), window));
                    return Ok(Recording {
                        source: source.to_string(),
                        state,
                        started: Instant::now(),
                        window,
                        attempts: attempt,
                        buffer,
                        task,
                    });
                }
                Ok(AudioStart::Refused) => {
                    return Err(StartError::Unsupported(format!(
                        "the device refused audio source {source}"
                    )))
                }
                Err(e) => last_error = Some(e),
            }
        }
        Err(StartError::Failed(
            last_error.unwrap_or_else(|| anyhow::anyhow!("no attempt")),
        ))
    }

    pub fn elapsed(&self) -> Duration {
        self.started.elapsed()
    }

    pub fn finished(&self) -> bool {
        self.elapsed() >= self.window || self.task.is_finished()
    }

    pub fn snapshot(&self) -> Snapshot {
        let b = self.buffer.lock().unwrap();
        Snapshot {
            samples: b.samples.clone(),
            filled_ms: b.filled_us / 1000,
            packets: b.packets,
            ended: b.ended.clone(),
        }
    }

    /// Stops capturing now and returns everything recorded.
    pub fn stop(self) -> Snapshot {
        self.task.abort();
        self.snapshot()
    }
}

async fn read(
    mut session: Box<scrcpy::AudioSession>,
    buffer: Arc<Mutex<Buffer>>,
    window: Duration,
) {
    let deadline = tokio::time::Instant::now() + window;
    let max_samples =
        (window.as_secs_f64() * AUDIO_SAMPLE_RATE as f64) as usize * AUDIO_CHANNELS as usize;
    let outcome: Result<()> = async {
        loop {
            let packet =
                match tokio::time::timeout_at(deadline, scrcpy::read_packet(&mut session.socket))
                    .await
                {
                    Err(_) => return Ok(()), // the window is over
                    Ok(packet) => packet?,
                };
            let Packet::Frame(frame) = packet else {
                continue;
            };
            if frame.config {
                continue;
            }
            tracing::trace!(
                pts_us = frame.pts_us,
                len = frame.data.len(),
                "audio packet"
            );
            let mut b = buffer.lock().unwrap();
            b.packets += 1;
            append(&mut b, frame.pts_us, &frame.data);
            if b.samples.len() >= max_samples {
                b.samples.truncate(max_samples);
                return Ok(());
            }
        }
    }
    .await;
    let mut b = buffer.lock().unwrap();
    b.ended = Some(match outcome {
        Ok(()) => "window_over".into(),
        Err(e) => format!("{e:#}"),
    });
    if b.packets == 0 && b.samples.is_empty() {
        // Nothing arrived: with voice-call-downlink, the downlink never carried audio.
        b.ended = Some(format!(
            "{} (no samples)",
            b.ended.take().unwrap_or_default()
        ));
    }
    drop(session);
}

/// Appends one raw PCM packet (s16le, interleaved), inserting silence for a pts gap.
fn append(b: &mut Buffer, pts_us: u64, data: &[u8]) {
    let channels = AUDIO_CHANNELS as u64;
    if let Some(expected) = b.next_pts_us {
        if pts_us > expected + GAP_FILL_US {
            let gap_us = (pts_us - expected).min(MAX_WINDOW.as_micros() as u64);
            let frames = gap_us * AUDIO_SAMPLE_RATE as u64 / 1_000_000;
            b.samples
                .extend(std::iter::repeat_n(0i16, (frames * channels) as usize));
            b.filled_us += gap_us;
        }
    }
    b.samples.extend(
        data.as_chunks::<2>()
            .0
            .iter()
            .map(|c| i16::from_le_bytes(*c)),
    );
    let frames = (data.len() / 2) as u64 / channels;
    b.next_pts_us = Some(pts_us + frames * 1_000_000 / AUDIO_SAMPLE_RATE as u64);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pcm(frames: usize, value: i16) -> Vec<u8> {
        std::iter::repeat_n(value.to_le_bytes(), frames * 2)
            .flatten()
            .collect()
    }

    #[test]
    fn keeps_real_time_across_gaps_in_the_downlink() {
        let mut b = Buffer::default();
        append(&mut b, 1_000_000, &pcm(480, 5)); // 10 ms at t = 1 s
        append(&mut b, 1_010_000, &pcm(480, 6)); // contiguous
        assert_eq!(b.samples.len(), 2 * 960);
        assert_eq!(b.filled_us, 0);
        append(&mut b, 1_520_000, &pcm(480, 7)); // after 500 ms of nothing
        assert_eq!(b.filled_us, 500_000);
        assert_eq!(b.samples.len(), 2 * (960 + 24_000 + 480));
        assert_eq!(b.samples[2 * 960], 0);
        assert_eq!(*b.samples.last().unwrap(), 7);
        // Small jitter is not a gap.
        append(&mut b, 1_530_000 + 20_000, &pcm(480, 8));
        assert_eq!(b.filled_us, 500_000);
    }
}
