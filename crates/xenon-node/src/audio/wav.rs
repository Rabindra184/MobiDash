//! 16-bit PCM WAV files: the evidence format for captured audio and the input of markers.

use anyhow::{bail, Context, Result};
use std::path::Path;

pub struct Wav {
    pub sample_rate: u32,
    pub channels: u16,
    /// Interleaved samples.
    pub samples: Vec<i16>,
}

pub fn encode(sample_rate: u32, channels: u16, samples: &[i16]) -> Vec<u8> {
    let data_len = (samples.len() * 2) as u32;
    let mut out = Vec::with_capacity(44 + data_len as usize);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + data_len).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes()); // PCM
    out.extend_from_slice(&channels.to_le_bytes());
    out.extend_from_slice(&sample_rate.to_le_bytes());
    out.extend_from_slice(&(sample_rate * channels as u32 * 2).to_le_bytes());
    out.extend_from_slice(&(channels * 2).to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_len.to_le_bytes());
    for s in samples {
        out.extend_from_slice(&s.to_le_bytes());
    }
    out
}

pub fn write(path: &Path, sample_rate: u32, channels: u16, samples: &[i16]) -> Result<()> {
    std::fs::write(path, encode(sample_rate, channels, samples))
        .with_context(|| format!("writing {}", path.display()))
}

/// Reads a 16-bit PCM WAV, skipping chunks other than `fmt ` and `data`.
pub fn decode(bytes: &[u8]) -> Result<Wav> {
    if bytes.len() < 12 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        bail!("not a WAV file");
    }
    let (mut format, mut data) = (None, None);
    let mut at = 12;
    while at + 8 <= bytes.len() {
        let id = &bytes[at..at + 4];
        let len = u32::from_le_bytes(bytes[at + 4..at + 8].try_into()?) as usize;
        let body = &bytes[at + 8..(at + 8 + len).min(bytes.len())];
        match id {
            b"fmt " if body.len() >= 16 => format = Some(body),
            b"data" => data = Some(body),
            _ => {}
        }
        at += 8 + len + (len & 1);
    }
    let format = format.context("WAV has no fmt chunk")?;
    let data = data.context("WAV has no data chunk")?;
    let tag = u16::from_le_bytes(format[0..2].try_into()?);
    let channels = u16::from_le_bytes(format[2..4].try_into()?);
    let sample_rate = u32::from_le_bytes(format[4..8].try_into()?);
    let bits = u16::from_le_bytes(format[14..16].try_into()?);
    // 0xFFFE (extensible) carries PCM too; only the bit depth matters here.
    if !(tag == 1 || tag == 0xFFFE) || bits != 16 || channels == 0 {
        bail!("only 16-bit PCM WAV is supported (format {tag}, {bits} bits)");
    }
    Ok(Wav {
        sample_rate,
        channels,
        samples: data
            .as_chunks::<2>()
            .0
            .iter()
            .map(|b| i16::from_le_bytes(*b))
            .collect(),
    })
}

pub fn read(path: &Path) -> Result<Wav> {
    let bytes = std::fs::read(path).with_context(|| format!("reading {}", path.display()))?;
    decode(&bytes).with_context(|| format!("in {}", path.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_and_skips_unknown_chunks() {
        let samples = [0i16, 1, -1, i16::MAX, i16::MIN, 7];
        let mut bytes = encode(48_000, 2, &samples);
        // Insert a LIST chunk before data, as ffmpeg does.
        let list = [b"LIST".as_slice(), &3u32.to_le_bytes(), b"abc\0"].concat();
        bytes.splice(36..36, list);
        let wav = decode(&bytes).unwrap();
        assert_eq!((wav.sample_rate, wav.channels), (48_000, 2));
        assert_eq!(wav.samples, samples);
        assert!(decode(b"RIFF....WAVX").is_err());
    }
}
