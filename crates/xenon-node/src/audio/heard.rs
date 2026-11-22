//! Scoring a recording against what should have been heard (`expectHeard`, ADR-0016): the
//! marker and DTMF decide whether audio arrived; transcription adds keywords and WER.

use super::analysis::{self, MarkerMatch, Vad};
use serde::Serialize;

/// What a recording must contain. At least one check must be set.
#[derive(Debug, Clone, Default)]
pub struct Expect {
    /// The marker as played (mono 48 kHz), matched by normalised cross-correlation.
    pub marker: Option<Vec<f32>>,
    /// DTMF digits that must appear, in order, e.g. "159#".
    pub dtmf: Option<String>,
    pub keywords: Vec<String>,
    /// Keywords that must be heard; defaults to all of them.
    pub min_keywords: Option<usize>,
    /// The phrase said, for the word error rate.
    pub phrase: Option<String>,
    pub max_wer: Option<f64>,
}

impl Expect {
    pub fn needs_speech(&self) -> bool {
        !self.keywords.is_empty() || self.phrase.is_some()
    }
    pub fn has_signal_checks(&self) -> bool {
        self.marker.is_some() || self.dtmf.is_some()
    }
    pub fn is_empty(&self) -> bool {
        !self.needs_speech() && !self.has_signal_checks()
    }
    fn required_keywords(&self) -> usize {
        self.min_keywords
            .unwrap_or(self.keywords.len())
            .min(self.keywords.len())
    }
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Score {
    pub duration_s: f64,
    pub rms_dbfs: f64,
    pub peak_dbfs: f64,
    pub silent: bool,
    pub vad: Option<Vad>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub marker: Option<MarkerMatch>,
    /// Every digit decoded, in order.
    pub dtmf: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transcript: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub keywords_heard: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wer: Option<f64>,
    /// Why speech was not scored, when it was asked for.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub speech_unsupported: Option<String>,
}

/// The signal-level part of the score: level, VAD, marker and DTMF. Cheap enough to repeat on a
/// growing recording.
pub fn score_signal(mono: &[f32], expect: &Expect) -> Score {
    let peak = analysis::peak_dbfs(mono);
    Score {
        duration_s: (mono.len() as f64 / analysis::SAMPLE_RATE * 100.0).round() / 100.0,
        rms_dbfs: (analysis::rms_dbfs(mono) * 10.0).round() / 10.0,
        peak_dbfs: (peak * 10.0).round() / 10.0,
        silent: peak < analysis::SILENCE_DBFS,
        vad: Some(analysis::vad(mono)),
        marker: expect
            .marker
            .as_ref()
            .map(|m| analysis::find_marker(mono, m)),
        dtmf: analysis::dtmf(mono).into_iter().map(|(d, _)| d).collect(),
        ..Default::default()
    }
}

/// Adds a transcript's keywords and WER to `score`.
pub fn score_speech(score: &mut Score, transcript: String, expect: &Expect) {
    if !expect.keywords.is_empty() {
        score.keywords_heard = Some(analysis::keywords_heard(&transcript, &expect.keywords));
    }
    if let Some(phrase) = &expect.phrase {
        score.wer = Some(analysis::wer(phrase, &transcript));
    }
    score.transcript = Some(transcript);
}

/// Quiet after the last voice segment that ends a recording early when words are checked.
pub const TRAILING_QUIET_S: f64 = 1.5;

/// Whether a growing recording already holds everything `expect` needs. Without word checks,
/// the passing marker and DTMF are enough. With them, the speech may come after the marker, so
/// the recording must also end in `TRAILING_QUIET_S` of quiet after its last voice segment.
/// Word checks alone never stop early: the window decides.
pub fn can_stop_early(score: &Score, expect: &Expect) -> bool {
    if !expect.has_signal_checks() || !signal_failures(score, expect).is_empty() {
        return false;
    }
    if !expect.needs_speech() {
        return true;
    }
    let last_end = score
        .vad
        .as_ref()
        .and_then(|v| v.segments_s.last())
        .map(|s| s[1]);
    last_end.is_some_and(|end| score.duration_s - end >= TRAILING_QUIET_S)
}

/// Unmet signal checks (marker, DTMF), as readable reasons; empty when all pass.
pub fn signal_failures(score: &Score, expect: &Expect) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(m) = &score.marker {
        if !m.found {
            out.push(format!(
                "marker not found (best correlation {:.2}, needs > {})",
                m.peak,
                analysis::MARKER_THRESHOLD
            ));
        }
    }
    if let Some(digits) = &expect.dtmf {
        if !score.dtmf.contains(digits.as_str()) {
            out.push(format!(
                "DTMF '{digits}' not heard (decoded '{}')",
                score.dtmf
            ));
        }
    }
    out
}

/// Unmet speech checks; empty when they pass or were not asked for. Not meaningful before
/// `score_speech` ran.
pub fn speech_failures(score: &Score, expect: &Expect) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(heard) = &score.keywords_heard {
        let need = expect.required_keywords();
        if heard.len() < need {
            out.push(format!(
                "{} of {} keywords heard, needs {need} (transcript: '{}')",
                heard.len(),
                expect.keywords.len(),
                score.transcript.as_deref().unwrap_or("")
            ));
        }
    }
    if let (Some(wer), Some(max)) = (score.wer, expect.max_wer) {
        if wer > max {
            out.push(format!("word error rate {wer} above {max}"));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::super::analysis::tests::{chirp, dtmf_signal, noise, silence};
    use super::*;

    fn stimulus() -> Vec<f32> {
        let mut x = silence(1.0);
        x.extend(chirp().iter().map(|v| v * 0.8));
        x.extend(silence(1.0));
        x.extend(dtmf_signal("159#"));
        x.extend(silence(0.5));
        x
    }

    fn expect() -> Expect {
        Expect {
            marker: Some(chirp()),
            dtmf: Some("159#".into()),
            keywords: ["ingrid", "okafor", "courier", "station", "thursday"]
                .map(String::from)
                .to_vec(),
            min_keywords: Some(3),
            phrase: Some("Ingrid Okafor will meet the courier near the station on Thursday".into()),
            max_wer: Some(0.3),
        }
    }

    #[test]
    fn passes_a_recording_that_carries_the_stimulus() {
        let mut x = noise(0.7, 0.002);
        x.extend(stimulus().iter().map(|v| v * 0.5));
        let e = expect();
        let mut score = score_signal(&x, &e);
        assert!(signal_failures(&score, &e).is_empty(), "{score:?}");
        assert!(!score.silent);
        score_speech(
            &mut score,
            "Ingrid Okofo will meet the courier near the station on Thursday.".into(),
            &e,
        );
        assert_eq!(score.wer, Some(0.091));
        assert!(speech_failures(&score, &e).is_empty(), "{score:?}");
    }

    #[test]
    fn explains_what_was_not_heard() {
        let e = expect();
        let score = score_signal(&silence(3.0), &e);
        assert!(score.silent);
        let why = signal_failures(&score, &e);
        assert_eq!(why.len(), 2, "{why:?}");
        assert!(why[0].starts_with("marker not found"));
        assert!(why[1].starts_with("DTMF '159#' not heard"));

        let mut score = score_signal(&stimulus(), &e);
        score_speech(&mut score, "in the station".into(), &e);
        let why = speech_failures(&score, &e);
        assert_eq!(why.len(), 2, "{why:?}");
        assert!(why[0].starts_with("1 of 5 keywords heard, needs 3"));
        assert!(why[1].starts_with("word error rate"));
    }

    #[test]
    fn stops_early_only_once_the_speech_after_the_marker_is_over() {
        let marker_only = Expect {
            marker: Some(chirp()),
            ..Default::default()
        };
        let with_words = Expect {
            keywords: vec!["ingrid".into()],
            ..marker_only.clone()
        };
        // The chirp has arrived; the phrase (a tone stands in for it) is still playing.
        let mut x = silence(1.0);
        x.extend(chirp());
        x.extend(silence(0.5));
        x.extend(super::super::analysis::tests::tone_pair(
            300.0, 800.0, 1.0, 0.3,
        ));
        let s = score_signal(&x, &marker_only);
        assert!(can_stop_early(&s, &marker_only));
        assert!(!can_stop_early(&score_signal(&x, &with_words), &with_words));
        // Once the phrase has ended in 1.5 s of quiet, words can be checked.
        x.extend(silence(1.6));
        assert!(can_stop_early(&score_signal(&x, &with_words), &with_words));
        // Words alone wait for the window; a missing marker never stops early.
        let words_only = Expect {
            keywords: vec!["ingrid".into()],
            ..Default::default()
        };
        assert!(!can_stop_early(&score_signal(&x, &words_only), &words_only));
        assert!(!can_stop_early(
            &score_signal(&silence(3.0), &marker_only),
            &marker_only
        ));
    }

    #[test]
    fn requires_every_keyword_unless_told_otherwise() {
        let e = Expect {
            keywords: vec!["alpha".into(), "bravo".into()],
            ..Default::default()
        };
        let mut score = Score::default();
        score_speech(&mut score, "alpha".into(), &e);
        assert_eq!(speech_failures(&score, &e).len(), 1);
        assert!(e.needs_speech() && !e.has_signal_checks());
        assert!(Expect::default().is_empty());
    }
}
