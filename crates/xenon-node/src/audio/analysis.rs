//! "Was it heard?" checks on captured call audio (ADR-0016, ported from the spike's analyzer):
//! level, an energy VAD, marker cross-correlation and DTMF decoding. All work on mono f32
//! samples at 48 kHz in [-1, 1]. Speech-to-text is in `transcribe.rs`.

use rustfft::{num_complex::Complex32, FftPlanner};
use serde::Serialize;

pub const SAMPLE_RATE: f64 = 48_000.0;
/// Normalised correlation above which the marker counts as found (ADR-0016).
pub const MARKER_THRESHOLD: f64 = 0.3;
/// Peak level below which a recording is digital silence.
pub const SILENCE_DBFS: f64 = -60.0;

const DTMF_LO: [f64; 4] = [697.0, 770.0, 852.0, 941.0];
const DTMF_HI: [f64; 3] = [1209.0, 1336.0, 1477.0];
const KEYS: [[char; 3]; 4] = [
    ['1', '2', '3'],
    ['4', '5', '6'],
    ['7', '8', '9'],
    ['*', '0', '#'],
];

fn db(power: f64) -> f64 {
    10.0 * (power + 1e-12).log10()
}

pub fn rms_dbfs(x: &[f32]) -> f64 {
    if x.is_empty() {
        return db(0.0);
    }
    db(x.iter().map(|&v| (v as f64).powi(2)).sum::<f64>() / x.len() as f64)
}

pub fn peak_dbfs(x: &[f32]) -> f64 {
    let peak = x.iter().fold(0.0f64, |m, &v| m.max((v as f64).abs()));
    20.0 * (peak + 1e-12).log10()
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Vad {
    pub floor_db: f64,
    pub threshold_db: f64,
    /// Active stretches, as [start, end] seconds from the start of the recording.
    pub segments_s: Vec<[f64; 2]>,
}

/// Energy VAD: 20 ms frames, noise floor = 10th percentile frame energy, active when a frame is
/// more than 12 dB above it (and above -60 dBFS) for at least 3 frames; a segment ends after
/// 300 ms below.
pub fn vad(x: &[f32]) -> Vad {
    const FRAME_MS: usize = 20;
    const MARGIN_DB: f64 = 12.0;
    const MIN_FRAMES: usize = 3;
    const HANG: usize = 300 / FRAME_MS;
    let n = SAMPLE_RATE as usize * FRAME_MS / 1000;
    let energies: Vec<f64> = x
        .chunks_exact(n)
        .map(|f| db(f.iter().map(|&v| (v as f64).powi(2)).sum::<f64>() / n as f64))
        .collect();
    if energies.is_empty() {
        return Vad {
            floor_db: db(0.0),
            threshold_db: -60.0,
            segments_s: Vec::new(),
        };
    }
    let mut sorted = energies.clone();
    sorted.sort_by(|a, b| a.total_cmp(b));
    let floor = sorted[(sorted.len() - 1) / 10];
    let threshold = (floor + MARGIN_DB).max(-60.0);
    let active: Vec<bool> = energies.iter().map(|&e| e > threshold).collect();
    let seconds = |frames: usize| (frames * FRAME_MS) as f64 / 1000.0;
    let mut segments = Vec::new();
    let mut i = 0;
    while i < active.len() {
        if i + MIN_FRAMES <= active.len() && active[i..i + MIN_FRAMES].iter().all(|&a| a) {
            let (mut j, mut quiet) = (i, 0);
            while j < active.len() && quiet < HANG {
                quiet = if active[j] { 0 } else { quiet + 1 };
                j += 1;
            }
            segments.push([seconds(i), seconds(j - quiet)]);
            i = j;
        } else {
            i += 1;
        }
    }
    Vad {
        floor_db: round(floor, 1),
        threshold_db: round(threshold, 1),
        segments_s: segments,
    }
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MarkerMatch {
    /// Peak normalised cross-correlation, 0..1.
    pub peak: f64,
    /// Where the marker starts in the recording, in seconds.
    pub at_s: f64,
    pub found: bool,
}

/// Normalised cross-correlation of `reference` (the marker that was played) against `x`, by
/// FFT. The score is a correlation coefficient, so it does not depend on level; window energy is
/// floored so near-silent stretches cannot produce large scores.
pub fn find_marker(x: &[f32], reference: &[f32]) -> MarkerMatch {
    let none = MarkerMatch {
        peak: 0.0,
        at_s: 0.0,
        found: false,
    };
    let m = reference.len();
    if m == 0 || x.len() < m {
        return none;
    }
    let mean = reference.iter().map(|&v| v as f64).sum::<f64>() / m as f64;
    let r: Vec<f64> = reference.iter().map(|&v| v as f64 - mean).collect();
    let rn2: f64 = r.iter().map(|v| v * v).sum();
    if rn2 <= 0.0 {
        return none;
    }

    let size = (x.len() + m).next_power_of_two();
    let mut planner = FftPlanner::<f32>::new();
    let forward = planner.plan_fft_forward(size);
    let inverse = planner.plan_fft_inverse(size);
    let mut a: Vec<Complex32> = x.iter().map(|&v| Complex32::new(v, 0.0)).collect();
    a.resize(size, Complex32::new(0.0, 0.0));
    // Correlation = convolution with the time-reversed reference.
    let mut b: Vec<Complex32> = r
        .iter()
        .rev()
        .map(|&v| Complex32::new(v as f32, 0.0))
        .collect();
    b.resize(size, Complex32::new(0.0, 0.0));
    forward.process(&mut a);
    forward.process(&mut b);
    for (p, q) in a.iter_mut().zip(&b) {
        *p *= q;
    }
    inverse.process(&mut a);

    // Window energies by prefix sums, in f64.
    let mut prefix = vec![0.0f64; x.len() + 1];
    for (i, &v) in x.iter().enumerate() {
        prefix[i + 1] = prefix[i] + (v as f64).powi(2);
    }
    let (mut best, mut best_at) = (0.0f64, 0usize);
    for k in 0..=x.len() - m {
        // "valid" lag k sits at index k + m - 1 of the full convolution.
        let c = a[k + m - 1].re as f64 / size as f64;
        let local = (prefix[k + m] - prefix[k]).max(1e-4 * rn2).sqrt();
        let ncc = (c / (local * rn2.sqrt())).abs();
        if ncc > best {
            best = ncc;
            best_at = k;
        }
    }
    MarkerMatch {
        peak: round(best, 3),
        at_s: round(best_at as f64 / SAMPLE_RATE, 4),
        found: best > MARKER_THRESHOLD,
    }
}

fn goertzel(frame: &[f64], f: f64) -> f64 {
    let w = 2.0 * std::f64::consts::PI * f / SAMPLE_RATE;
    let coeff = 2.0 * w.cos();
    let (mut s1, mut s2) = (0.0, 0.0);
    for &v in frame {
        let s0 = v + coeff * s1 - s2;
        s2 = s1;
        s1 = s0;
    }
    s1 * s1 + s2 * s2 - coeff * s1 * s2
}

/// Decodes DTMF digits with Goertzel on 40 ms Hann-windowed frames, half-overlapped. A digit
/// needs both its tones to dominate their groups (4x the runner-up) and to carry most of the
/// frame's energy. Returns each digit once per press, with its time in seconds.
pub fn dtmf(x: &[f32]) -> Vec<(char, f64)> {
    let n = SAMPLE_RATE as usize * 40 / 1000;
    let mut out = Vec::new();
    if x.len() <= n {
        return out;
    }
    let window: Vec<f64> = (0..n)
        .map(|i| 0.5 - 0.5 * (2.0 * std::f64::consts::PI * i as f64 / (n - 1) as f64).cos())
        .collect();
    // Only frames with energy are decoded; quiet frames end the current press.
    let threshold = 10f64.powf((rms_dbfs(x) - 6.0).max(-55.0) / 10.0);
    let mut last = None;
    let mut i = 0;
    while i + n < x.len() {
        let raw = &x[i..i + n];
        let power = raw.iter().map(|&v| (v as f64).powi(2)).sum::<f64>() / n as f64;
        if power < threshold {
            last = None;
            i += n / 2;
            continue;
        }
        let frame: Vec<f64> = raw
            .iter()
            .zip(&window)
            .map(|(&v, w)| v as f64 * w)
            .collect();
        let lo: Vec<f64> = DTMF_LO.iter().map(|&f| goertzel(&frame, f)).collect();
        let hi: Vec<f64> = DTMF_HI.iter().map(|&f| goertzel(&frame, f)).collect();
        let (li, lo_best, lo_second) = best_two(&lo);
        let (hi_i, hi_best, hi_second) = best_two(&hi);
        let total = frame.iter().map(|v| v * v).sum::<f64>() * n as f64 / 2.0 + 1e-12;
        if lo_best > 4.0 * lo_second
            && hi_best > 4.0 * hi_second
            && (lo_best + hi_best) / total > 0.5
        {
            let key = KEYS[li][hi_i];
            if last != Some(key) {
                out.push((key, round(i as f64 / SAMPLE_RATE, 3)));
            }
            last = Some(key);
        } else {
            last = None;
        }
        i += n / 2;
    }
    out
}

fn best_two(values: &[f64]) -> (usize, f64, f64) {
    let mut idx: Vec<usize> = (0..values.len()).collect();
    idx.sort_by(|&a, &b| values[b].total_cmp(&values[a]));
    (idx[0], values[idx[0]], values[idx[1]])
}

/// Lowercase words of letters and digits only.
pub fn normalize(text: &str) -> String {
    text.to_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { ' ' })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// Word error rate of `hypothesis` against `reference` (both normalised first).
pub fn wer(reference: &str, hypothesis: &str) -> f64 {
    let r: Vec<String> = normalize(reference)
        .split(' ')
        .filter(|w| !w.is_empty())
        .map(String::from)
        .collect();
    let h: Vec<String> = normalize(hypothesis)
        .split(' ')
        .filter(|w| !w.is_empty())
        .map(String::from)
        .collect();
    let mut prev: Vec<usize> = (0..=h.len()).collect();
    for i in 1..=r.len() {
        let mut row = vec![i; h.len() + 1];
        for j in 1..=h.len() {
            row[j] = (prev[j] + 1)
                .min(row[j - 1] + 1)
                .min(prev[j - 1] + usize::from(r[i - 1] != h[j - 1]));
        }
        prev = row;
    }
    round(prev[h.len()] as f64 / r.len().max(1) as f64, 3)
}

/// Which of `keywords` appear as whole words in `transcript`.
pub fn keywords_heard(transcript: &str, keywords: &[String]) -> Vec<String> {
    let words: Vec<String> = normalize(transcript).split(' ').map(String::from).collect();
    keywords
        .iter()
        .filter(|k| words.contains(&normalize(k)))
        .cloned()
        .collect()
}

/// Downmix interleaved 16-bit PCM to mono f32.
pub fn to_mono(interleaved: &[i16], channels: u16) -> Vec<f32> {
    let c = channels.max(1) as usize;
    interleaved
        .chunks_exact(c)
        .map(|f| f.iter().map(|&s| s as f32 / 32768.0).sum::<f32>() / c as f32)
        .collect()
}

/// 48 kHz to 16 kHz for speech-to-text: a windowed-sinc low-pass at 7 kHz, then every third
/// sample.
pub fn to_16k(x: &[f32]) -> Vec<f32> {
    const TAPS: usize = 63;
    let cutoff = 7_000.0 / SAMPLE_RATE;
    let mid = (TAPS / 2) as f64;
    let mut h: Vec<f64> = (0..TAPS)
        .map(|i| {
            let t = i as f64 - mid;
            let sinc = if t == 0.0 {
                2.0 * cutoff
            } else {
                (2.0 * std::f64::consts::PI * cutoff * t).sin() / (std::f64::consts::PI * t)
            };
            let hamming =
                0.54 - 0.46 * (2.0 * std::f64::consts::PI * i as f64 / (TAPS - 1) as f64).cos();
            sinc * hamming
        })
        .collect();
    let sum: f64 = h.iter().sum();
    h.iter_mut().for_each(|v| *v /= sum);
    (0..x.len() / 3)
        .map(|o| {
            let centre = o * 3;
            let mut acc = 0.0f64;
            for (k, &hk) in h.iter().enumerate() {
                let idx = centre as isize + k as isize - mid as isize;
                if idx >= 0 && (idx as usize) < x.len() {
                    acc += hk * x[idx as usize] as f64;
                }
            }
            acc as f32
        })
        .collect()
}

fn round(v: f64, digits: i32) -> f64 {
    let p = 10f64.powi(digits);
    (v * p).round() / p
}

#[cfg(test)]
pub mod tests {
    use super::*;

    /// The spike's marker: 250 ms linear chirp 1 -> 4 kHz, Hann^0.25 envelope.
    pub fn chirp() -> Vec<f32> {
        let n = (0.25 * SAMPLE_RATE) as usize;
        let t1 = (n - 1) as f64 / SAMPLE_RATE;
        (0..n)
            .map(|i| {
                let t = i as f64 / SAMPLE_RATE;
                let phase = 2.0 * std::f64::consts::PI * (1000.0 * t + 3000.0 / (2.0 * t1) * t * t);
                let hann =
                    0.5 - 0.5 * (2.0 * std::f64::consts::PI * i as f64 / (n - 1) as f64).cos();
                (phase.cos() * hann.powf(0.25)) as f32
            })
            .collect()
    }

    pub fn tone_pair(lo: f64, hi: f64, seconds: f64, amp: f32) -> Vec<f32> {
        (0..(seconds * SAMPLE_RATE) as usize)
            .map(|i| {
                let t = i as f64 / SAMPLE_RATE;
                (amp as f64
                    * ((2.0 * std::f64::consts::PI * lo * t).sin()
                        + (2.0 * std::f64::consts::PI * hi * t).sin())) as f32
            })
            .collect()
    }

    pub fn dtmf_signal(digits: &str) -> Vec<f32> {
        let mut out = Vec::new();
        for d in digits.chars() {
            let (r, c) = KEYS
                .iter()
                .enumerate()
                .find_map(|(r, row)| row.iter().position(|&k| k == d).map(|c| (r, c)))
                .unwrap();
            out.extend(tone_pair(DTMF_LO[r], DTMF_HI[c], 0.1, 0.35));
            out.extend(silence(0.1));
        }
        out
    }

    pub fn silence(seconds: f64) -> Vec<f32> {
        vec![0.0; (seconds * SAMPLE_RATE) as usize]
    }

    /// Deterministic low-level noise (an LCG), so tests are reproducible.
    pub fn noise(seconds: f64, amp: f32) -> Vec<f32> {
        let mut state: u32 = 12345;
        (0..(seconds * SAMPLE_RATE) as usize)
            .map(|_| {
                state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                ((state >> 8) as f32 / (1u32 << 24) as f32 * 2.0 - 1.0) * amp
            })
            .collect()
    }

    fn mix(base: &mut [f32], at_s: f64, signal: &[f32], gain: f32) {
        let start = (at_s * SAMPLE_RATE) as usize;
        for (i, &v) in signal.iter().enumerate() {
            if let Some(b) = base.get_mut(start + i) {
                *b += v * gain;
            }
        }
    }

    #[test]
    fn finds_the_marker_where_it_was_played_at_any_level() {
        let mut x = noise(4.0, 0.01);
        mix(&mut x, 1.7, &chirp(), 0.05); // about -26 dBFS, under noise-floor-ish level
        let m = find_marker(&x, &chirp());
        assert!(m.found, "{m:?}");
        assert!(m.peak > 0.9, "{m:?}");
        assert!((m.at_s - 1.7).abs() < 0.001, "{m:?}");
    }

    #[test]
    fn does_not_find_a_marker_in_noise_silence_or_a_short_recording() {
        assert!(!find_marker(&noise(3.0, 0.3), &chirp()).found);
        assert!(!find_marker(&silence(3.0), &chirp()).found);
        assert!(!find_marker(&silence(0.1), &chirp()).found);
        // A tone is not the chirp either.
        assert!(!find_marker(&tone_pair(1000.0, 2000.0, 2.0, 0.4), &chirp()).found);
    }

    #[test]
    fn decodes_dtmf_digits_in_order_once_per_press() {
        let mut x = silence(0.5);
        x.extend(dtmf_signal("159#"));
        x.extend(silence(0.5));
        let digits: String = dtmf(&x).into_iter().map(|(d, _)| d).collect();
        assert_eq!(digits, "159#");
        let mut noisy = noise(0.3, 0.02);
        noisy.extend(dtmf_signal("0*"));
        let digits: String = dtmf(&noisy).into_iter().map(|(d, _)| d).collect();
        assert_eq!(digits, "0*");
    }

    #[test]
    fn decodes_nothing_from_a_chirp_or_noise() {
        assert!(dtmf(&chirp()).is_empty());
        assert!(dtmf(&noise(1.0, 0.3)).is_empty());
    }

    #[test]
    fn vad_finds_the_active_stretch() {
        let mut x = noise(1.0, 0.001);
        x.extend(tone_pair(300.0, 800.0, 1.0, 0.3));
        x.extend(noise(1.0, 0.001));
        let v = vad(&x);
        assert_eq!(v.segments_s.len(), 1, "{v:?}");
        assert!((v.segments_s[0][0] - 1.0).abs() < 0.05, "{v:?}");
        assert!((v.segments_s[0][1] - 2.0).abs() < 0.05, "{v:?}");
    }

    #[test]
    fn scores_words_like_the_spike() {
        let phrase = "Ingrid Okafor will meet the courier near the station on Thursday";
        assert_eq!(wer(phrase, phrase), 0.0);
        // whisper's ceiling on the clean stimulus: one substitution in 11 words
        let heard = "Ingrid Okofo will meet the courier near the station on Thursday.";
        assert_eq!(wer(phrase, heard), 0.091);
        assert_eq!(wer(phrase, ""), 1.0);
        let keywords: Vec<String> = ["ingrid", "okafor", "courier", "station", "thursday"]
            .map(String::from)
            .to_vec();
        assert_eq!(
            keywords_heard(heard, &keywords),
            vec!["ingrid", "courier", "station", "thursday"]
        );
    }

    #[test]
    fn levels_and_resampling() {
        assert!(peak_dbfs(&silence(1.0)) < SILENCE_DBFS);
        assert!((peak_dbfs(&[0.5, -1.0]) - 0.0).abs() < 1e-6);
        assert_eq!(to_mono(&[16384, -16384, 8192, 8192], 2), vec![0.0, 0.25]);
        let x = tone_pair(440.0, 440.0, 0.3, 0.25);
        let y = to_16k(&x);
        assert_eq!(y.len(), x.len() / 3);
        // A 440 Hz tone keeps its level through the low-pass.
        assert!((rms_dbfs(&y[100..]) - rms_dbfs(&x[300..])).abs() < 0.5);
        // 12 kHz is above the 16 kHz Nyquist and must be removed.
        let hiss = tone_pair(12_000.0, 12_000.0, 0.3, 0.25);
        assert!(rms_dbfs(&to_16k(&hiss)[100..]) < rms_dbfs(&hiss) - 30.0);
    }
}
