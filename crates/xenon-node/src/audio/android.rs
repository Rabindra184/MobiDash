//! What an Android device's audio is doing (`dumpsys audio`), which capture source fits it, and
//! the capture probe run when a device attaches (ADR-0017).

use crate::scrcpy::{self, AudioStart};
use std::process::Stdio;
use std::time::Duration;
use tokio::process::Command;
use tokio::time::timeout;
use xenon_proto::AudioCapability;

/// The sources Xenon chooses between: the downlink during a call, playback otherwise.
pub const SOURCE_CALL: &str = "voice-call-downlink";
pub const SOURCE_MEDIA: &str = "playback";
/// How long a capture may take to open before it counts as a hung start.
pub const START_WAIT: Duration = Duration::from_secs(6);

// AudioAttributes flags an app sets to opt out of capture.
const FLAG_NO_MEDIA_PROJECTION: u32 = 1 << 10;
const FLAG_NO_SYSTEM_CAPTURE: u32 = 1 << 12;

/// scrcpy captures audio only on Android 11 (API 30) and later.
pub fn capture_unavailable(sdk: u32) -> Option<&'static str> {
    (sdk < 30).then_some("android_below_11")
}

pub async fn sdk(adb: &str, serial: &str) -> Option<u32> {
    shell(adb, serial, &["getprop", "ro.build.version.sdk"])
        .await?
        .trim()
        .parse()
        .ok()
}

async fn shell(adb: &str, serial: &str, args: &[&str]) -> Option<String> {
    let output = timeout(
        Duration::from_secs(15),
        Command::new(adb)
            .args(["-s", serial, "shell"])
            .args(args)
            .stdin(Stdio::null())
            .output(),
    )
    .await
    .ok()?
    .ok()?;
    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).into_owned())
}

/// A started player, as `dumpsys audio` lists it.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Player {
    pub uid: Option<u32>,
    pub usage: String,
    pub flags: u32,
    /// The player opted out of capture (`FLAG_NO_SYSTEM_CAPTURE` or `FLAG_NO_MEDIA_PROJECTION`).
    pub opts_out: bool,
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioState {
    /// e.g. MODE_IN_COMMUNICATION; None when dumpsys does not say.
    pub mode: Option<String>,
    pub started_players: Vec<Player>,
}

impl AudioState {
    pub fn in_call(&self) -> bool {
        matches!(
            self.mode.as_deref(),
            Some("MODE_IN_COMMUNICATION" | "MODE_IN_CALL")
        )
    }
}

/// Parses `dumpsys audio`: the actual audio mode and the players in `state:started`.
pub fn parse_dumpsys(text: &str) -> AudioState {
    let mode = text
        .lines()
        .find_map(|l| l.trim().strip_prefix("- Actual mode = "))
        .or_else(|| {
            // Older releases print "mode: MODE_…" in the audio mode section.
            text.lines()
                .find_map(|l| l.trim().strip_prefix("mode = "))
                .filter(|m| m.starts_with("MODE_"))
        })
        .map(|m| m.split_whitespace().next().unwrap_or(m).to_string());
    let started_players = text
        .lines()
        .filter(|l| l.contains("AudioPlaybackConfiguration") && l.contains("state:started"))
        .map(|l| {
            let field = |key: &str| {
                l.split_whitespace()
                    .find_map(|w| w.strip_prefix(key))
                    .map(str::to_string)
            };
            let flags = field("flags=")
                .and_then(|f| {
                    let hex = f.trim_start_matches("0x");
                    let hex = hex.split('(').next().unwrap_or(hex);
                    u32::from_str_radix(hex, 16).ok()
                })
                .unwrap_or(0);
            Player {
                uid: field("u/pid:").and_then(|v| v.split('/').next()?.parse().ok()),
                usage: field("usage=").unwrap_or_default(),
                flags,
                opts_out: flags & (FLAG_NO_SYSTEM_CAPTURE | FLAG_NO_MEDIA_PROJECTION) != 0,
            }
        })
        .collect();
    AudioState {
        mode,
        started_players,
    }
}

pub async fn audio_state(adb: &str, serial: &str) -> Option<AudioState> {
    shell(adb, serial, &["dumpsys", "audio"])
        .await
        .map(|t| parse_dumpsys(&t))
}

/// The source for the device's current audio mode, if the device offers it: the downlink in a
/// call (`output` is silent there), playback otherwise.
pub fn choose_source(state: Option<&AudioState>) -> &'static str {
    match state {
        Some(s) if s.in_call() => SOURCE_CALL,
        _ => SOURCE_MEDIA,
    }
}

/// Which of Xenon's capture sources open on this device. Each is started briefly as an
/// audio-only scrcpy session; a source counts once its codec header arrives. A hung start is
/// retried once; a source that hangs twice is left out with a reason, not reported as refused.
pub async fn probe(adb: &str, serial: &str) -> AudioCapability {
    let Some(sdk) = sdk(adb, serial).await else {
        return AudioCapability {
            capture: Vec::new(),
            reason: Some("sdk_unknown".into()),
        };
    };
    if let Some(reason) = capture_unavailable(sdk) {
        return AudioCapability {
            capture: Vec::new(),
            reason: Some(reason.into()),
        };
    }
    let mut capture = Vec::new();
    let mut hung = Vec::new();
    for source in [SOURCE_CALL, SOURCE_MEDIA] {
        let mut outcome = None;
        for _ in 0..2 {
            match scrcpy::start_audio(adb, serial, source, START_WAIT).await {
                Ok(AudioStart::Live(_session)) => outcome = Some(true),
                Ok(AudioStart::Refused) => outcome = Some(false),
                Err(_) => continue,
            }
            break;
        }
        match outcome {
            Some(true) => capture.push(source.to_string()),
            Some(false) => {}
            None => hung.push(source),
        }
    }
    let reason = if !hung.is_empty() {
        Some(format!("probe_hung:{}", hung.join(",")))
    } else if !capture.iter().any(|s| s == SOURCE_MEDIA) {
        // playback capture needs Android 13; the downlink alone still serves calls.
        Some("playback_needs_android_13".into())
    } else {
        None
    };
    AudioCapability { capture, reason }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PIXEL_CALL: &str = "\
  players:
(not logged)  AudioPlaybackConfiguration piid:47 deviceIds:[] type:android.media.SoundPool u/pid:1000/1565 state:idle attr:AudioAttributes: usage=USAGE_ASSISTANCE_SONIFICATION content=CONTENT_TYPE_SONIFICATION flags=0x800(FLAG_MUTE_HAPTIC)  tags= bundle=null sessionId:0
  AudioPlaybackConfiguration piid:5879 deviceIds:[2033] type:android.media.AudioTrack u/pid:10370/31836 state:started attr:AudioAttributes: usage=USAGE_VOICE_COMMUNICATION content=CONTENT_TYPE_SPEECH flags=0x1C00(FLAG_NO_MEDIA_PROJECTION+FLAG_MUTE_HAPTIC+FLAG_NO_SYSTEM_CAPTURE)  tags= bundle=null sessionId:7793 mutedState:none
  AudioPlaybackConfiguration piid:60 deviceIds:[3] type:android.media.AudioTrack u/pid:10200/2000 state:started attr:AudioAttributes: usage=USAGE_MEDIA content=CONTENT_TYPE_MUSIC flags=0x800(FLAG_MUTE_HAPTIC)  tags= bundle=null
## Audio mode:
- Requested mode = MODE_IN_COMMUNICATION
- Actual mode = MODE_IN_COMMUNICATION
";

    #[test]
    fn reads_the_mode_and_started_players_with_their_opt_outs() {
        let state = parse_dumpsys(PIXEL_CALL);
        assert_eq!(state.mode.as_deref(), Some("MODE_IN_COMMUNICATION"));
        assert!(state.in_call());
        assert_eq!(state.started_players.len(), 2);
        let voip = &state.started_players[0];
        assert_eq!(voip.uid, Some(10370));
        assert_eq!(voip.usage, "USAGE_VOICE_COMMUNICATION");
        assert_eq!(voip.flags, 0x1C00);
        assert!(voip.opts_out);
        assert!(!state.started_players[1].opts_out);
    }

    #[test]
    fn picks_the_downlink_in_a_call_and_playback_otherwise() {
        assert_eq!(choose_source(Some(&parse_dumpsys(PIXEL_CALL))), SOURCE_CALL);
        let normal = parse_dumpsys("- Actual mode = MODE_NORMAL\n");
        assert!(!normal.in_call());
        assert_eq!(choose_source(Some(&normal)), SOURCE_MEDIA);
        let cellular = parse_dumpsys("- Actual mode = MODE_IN_CALL\n");
        assert_eq!(choose_source(Some(&cellular)), SOURCE_CALL);
        assert_eq!(choose_source(None), SOURCE_MEDIA);
    }

    #[test]
    fn android_10_cannot_capture() {
        assert_eq!(capture_unavailable(29), Some("android_below_11"));
        assert_eq!(capture_unavailable(30), None);
        assert_eq!(capture_unavailable(37), None);
    }
}
