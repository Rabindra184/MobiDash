//! The runtime's call-audio steps (ADR-0016) and `openUrl`: they talk to the device through adb
//! and scrcpy, not the agent. Waiting and matching live here; the device only records.

use super::runner::{coded, safe, Lane, StepRecord};
use super::test::{HeardSpec, Platform, Role};
use crate::audio::capture::{Recording, Snapshot, StartError};
use crate::audio::{analysis, android, heard, transcribe::Whisper, wav};
use crate::scrcpy::{AUDIO_CHANNELS, AUDIO_SAMPLE_RATE};
use anyhow::{Context, Result};
use serde_json::json;
use std::path::Path;
use std::process::Stdio;
use std::time::{Duration, Instant};
use tokio::process::Command;
use tokio::time::sleep;

const HEARD_POLL: Duration = Duration::from_millis(500);

/// Opens a URL with `am start -a VIEW`, in `app_id` when given.
pub async fn open_url(adb: &str, udid: &str, url: &str, app_id: Option<&str>) -> Result<()> {
    // adb shell joins its arguments into one sh command line, so quote the URL for sh.
    let quoted = format!("'{}'", url.replace('\'', r"'\''"));
    let mut args = vec![
        "-s",
        udid,
        "shell",
        "am",
        "start",
        "-W",
        "-a",
        "android.intent.action.VIEW",
        "-d",
        &quoted,
    ];
    if let Some(app) = app_id {
        args.extend(["-p", app]);
    }
    let out = tokio::time::timeout(
        Duration::from_secs(30),
        Command::new(adb).args(&args).stdin(Stdio::null()).output(),
    )
    .await
    .context("am start timed out")??;
    let text =
        String::from_utf8_lossy(&out.stdout).to_string() + &String::from_utf8_lossy(&out.stderr);
    // am reports a failed start on stdout with exit status 0.
    if !out.status.success() || text.lines().any(|l| l.trim_start().starts_with("Error")) {
        anyhow::bail!("could not open {url}: {}", text.trim());
    }
    Ok(())
}

/// Starts a recording of the lane's device and returns once the source is live.
pub async fn listen(
    lane: &mut Lane<'_>,
    index: usize,
    name: &str,
    window: Duration,
    record: &mut StepRecord,
) -> Result<()> {
    if lane.role.platform != Platform::Android {
        return Err(coded(
            "unsupported",
            "listening is built for Android only; iOS calls need an app-side downlink tap (ADR-0016)",
        ));
    }
    if lane.recordings.contains_key(name) {
        anyhow::bail!("a recording named '{name}' is already running on this device");
    }
    let recording = match Recording::start(&lane.adb, &lane.udid, window).await {
        Ok(r) => r,
        Err(StartError::Unsupported(why)) => return Err(coded("unsupported", why)),
        Err(StartError::Failed(e)) => return Err(e.context("starting audio capture")),
    };
    record.evidence = Some(json!({
        "source": recording.source,
        "mode": recording.state.as_ref().and_then(|s| s.mode.clone()),
        "players": recording.state.as_ref().map(|s| &s.started_players),
        "startAttempts": recording.attempts,
        "windowS": window.as_secs_f64(),
    }));
    lane.recordings.insert(name.to_string(), (index, recording));
    Ok(())
}

/// Waits until the recording carries what `spec` asks for, or its window or the step's timeout
/// ends, then keeps the WAV and the scores as evidence.
pub async fn expect_heard(
    lane: &mut Lane<'_>,
    index: usize,
    spec: &HeardSpec,
    timeout: Duration,
    record: &mut StepRecord,
) -> Result<()> {
    let expect = heard::Expect {
        marker: match &spec.marker {
            Some(path) => {
                let m = wav::read(path).context("reading the marker")?;
                if m.sample_rate != AUDIO_SAMPLE_RATE {
                    anyhow::bail!(
                        "the marker {} must be {AUDIO_SAMPLE_RATE} Hz, not {}",
                        path.display(),
                        m.sample_rate
                    );
                }
                Some(analysis::to_mono(&m.samples, m.channels))
            }
            None => None,
        },
        dtmf: spec.dtmf.clone(),
        keywords: spec.keywords.clone(),
        min_keywords: spec.min_keywords,
        phrase: spec.phrase.clone(),
        max_wer: spec.max_wer,
    };
    let Some((listen_index, recording)) = lane.recordings.remove(&spec.recording) else {
        anyhow::bail!(
            "no recording named '{}' on this device: start it with listen first",
            spec.recording
        );
    };

    // Signal checks are cheap: repeat them on the growing recording until it holds everything
    // asked for (see `can_stop_early`), or the window or the timeout ends.
    let deadline = Instant::now() + timeout;
    let mut early = false;
    loop {
        if expect.has_signal_checks() {
            let snap = recording.snapshot();
            let score =
                heard::score_signal(&analysis::to_mono(&snap.samples, AUDIO_CHANNELS), &expect);
            if heard::can_stop_early(&score, &expect) {
                early = true;
                break;
            }
        }
        if recording.finished() || Instant::now() >= deadline {
            break;
        }
        sleep(HEARD_POLL).await;
    }
    let source = recording.source.clone();
    let mode = recording.state.as_ref().and_then(|s| s.mode.clone());
    let listened_s = recording.elapsed().as_secs_f64();
    let snap = recording.stop();
    let mono = analysis::to_mono(&snap.samples, AUDIO_CHANNELS);
    let mut score = heard::score_signal(&mono, &expect);
    let file = save(&snap, lane.out, index, &lane.role.name, &spec.recording)?;

    let mut failures = heard::signal_failures(&score, &expect);
    if expect.needs_speech() {
        match Whisper::from_env() {
            Ok(whisper) if !score.silent => match whisper.transcribe(&mono).await {
                Ok(text) => heard::score_speech(&mut score, text, &expect),
                Err(e) => score.speech_unsupported = Some(format!("{e:#}")),
            },
            Ok(_) => heard::score_speech(&mut score, String::new(), &expect),
            Err(why) => score.speech_unsupported = Some(why),
        }
        failures.extend(heard::speech_failures(&score, &expect));
    }
    // An app that opts out of capture can make a working call look silent (ADR-0016).
    let players = if score.silent {
        android::audio_state(&lane.adb, &lane.udid)
            .await
            .map(|s| s.started_players)
    } else {
        None
    };
    let blocked = players
        .as_ref()
        .is_some_and(|p| p.iter().any(|p| p.opts_out));
    record.evidence = Some(json!({
        "wav": file,
        "listenStep": listen_index + 1,
        "source": source,
        "mode": mode,
        "listenedS": (listened_s * 100.0).round() / 100.0,
        "stoppedEarly": early,
        "gapFilledMs": snap.filled_ms,
        "packets": snap.packets,
        "captureEnded": snap.ended,
        "score": score,
        "playersWhenSilent": players,
    }));
    if blocked {
        return Err(coded(
            "blocked_by_app",
            "the recording is silent while a playing app opts out of capture \
             (FLAG_NO_SYSTEM_CAPTURE / FLAG_NO_MEDIA_PROJECTION); use the app-side hook or wired loopback",
        ));
    }
    if !failures.is_empty() {
        return Err(coded("not_heard", failures.join("; ")));
    }
    if let Some(why) = &score.speech_unsupported {
        return Err(coded(
            "unsupported",
            format!("audio arrived, but speech could not be checked: {why}"),
        ));
    }
    Ok(())
}

/// Plays `file` through the role's app-side audio hook (ADR-0016: the only injection route that
/// proved reliable). Devices without one have no way to speak.
pub async fn play(role: &Role, file: &str, timeout: Duration) -> Result<()> {
    let Some(hook) = &role.audio_hook else {
        return Err(coded(
            "unsupported",
            format!(
                "device '{}' has no audio injection route: declare the app-side audioHook the app under test provides",
                role.name
            ),
        ));
    };
    let response = reqwest::Client::new()
        .post(hook)
        .timeout(timeout)
        .header("content-type", "application/json")
        .body(json!({ "type": "play", "file": file }).to_string())
        .send()
        .await
        .with_context(|| format!("calling the audio hook {hook}"))?;
    if !response.status().is_success() {
        anyhow::bail!("the audio hook answered {}", response.status());
    }
    Ok(())
}

/// Writes a recording as `<step>-<role>-<name>.wav` in `out` and returns the file name.
pub fn save(snap: &Snapshot, out: &Path, index: usize, role: &str, name: &str) -> Result<String> {
    let file = format!("{:02}-{}-{}.wav", index + 1, safe(role), safe(name));
    wav::write(
        &out.join(&file),
        AUDIO_SAMPLE_RATE,
        AUDIO_CHANNELS,
        &snap.samples,
    )?;
    Ok(file)
}
