# Spike S4 — validating speech in app-to-app calls (work in progress)

Code here is throwaway (constitution §18). **Status: measurements partly done; ADR not written
yet.** See "Left to do".

Devices: Pixel 9 Pro XL (Android 17), Galaxy S9+ (Android 10), iPhone 17 Pro Max (iOS 27.2.1,
leased through the Xenon lab and released). scrcpy 5.0.1, whisper.cpp `ggml-base.en`.

## Tools

- `gen_stimulus.py` → `web/stimulus.wav`: 1→4 kHz chirp marker, spoken phrase (`say`), DTMF `159#`.
- `signal_server.py` + `web/call.html`: a stand-in VoIP app (audio-only WebRTC in Chrome/Safari).
  `source=file` sends the stimulus from inside the app (app-side debug source); `source=mic`
  sends the microphone; the callee page can record its decoded downlink (`tap`) and both pages
  sync clocks to the Mac.
- `run_call.sh`, `run_matrix.sh` (one fresh call per scrcpy source), `summarize.py`,
  `analyze.py` (energy VAD, chirp cross-correlation, Goertzel DTMF, whisper keywords + WER),
  `latency.py`, `run_usage_test.sh` + `voip-player/` (AudioTrack with a chosen usage, as shell),
  `ios-audio-probe/` (CoreMediaIO audio capture app).

## Results so far

**Android capture during a two-way WebRTC call** (Pixel callee, Chrome reported
`MODE_IN_COMMUNICATION` and a `USAGE_VOICE_COMMUNICATION` player in all 22 runs), 3 fresh calls
per source:

| source | heard stimulus | notes |
| --- | --- | --- |
| `voice-call-downlink` | 4/4 | cleanest: pure downlink, ~0 dBFS; emits nothing until the downlink carries audio |
| `voice-call` | 3/3 | ~0 dBFS |
| `playback` | 3/3 | −2 dBFS |
| `voice-performance`, `mic` | 3/3 | −4…−5 dBFS (mic path) |
| `voice-call-uplink` | 0/3 | sound, no stimulus (the callee's own mic) |
| `output` | 0/3 | digital silence |
| `mic-voice-communication` | 0/3 | digital silence (the call holds the mic) |

WER 0.09 and 4/5 keywords in every heard run, identical to the clean reference (whisper writes
"Okafor" as "Okofo"), so capture did not degrade speech.

Control, recv-only callee (`MODE_NORMAL`, `USAGE_MEDIA`): only `output` hears (3/3, −40 dBFS,
follows media volume); `playback`, `voice-call*` silent. Outside a call, media playback: `output`
and `playback` hear. So a Node must pick the source by audio mode: `voice-call-downlink` in a
call, `playback` otherwise. Xenon's vendored scrcpy-server 2.7 has only `output`/`mic`; this needs
3.x. Galaxy S9+ (Android 10): no scrcpy audio at all (Android 11+ required).

Usage test (no call, `voip-player` as shell): `playback` captured `USAGE_VOICE_COMMUNICATION`
bit-exact, and also with `ALLOW_CAPTURE_BY_NONE` — **confounded** (player and capturer share the
shell uid), so whether real apps' capture opt-outs block it is **not measured**.

**iOS**: the CoreMediaIO device used for video carries audio (48 kHz stereo s16) once a video
output is attached too (audio-only: 0 buffers). Safari media playback: bit-exact (chirp corr 1.0,
WER 0, DTMF ok). **In a WebRTC call: inconclusive** — Safari pauses the call's `<audio>` when
capture starts (route moves to the Mac), and WebDriverAgent's connection reset during capture,
so it could not be resumed. Two-way/CallKit calls on iOS not tested (getUserMedia needs HTTPS;
no second Apple device).

**Injection**: app-side source + callee tap, Galaxy→Pixel over Wi-Fi: app-inject to app-tap
104–145 ms (11 runs; not mouth-to-ear: excludes mic/speaker, ScriptProcessor slop up to ~85 ms),
DTMF 11/11, WER 0 in 10/11 (pangram phrase). Acoustic (Mac speaker → Galaxy mic, placement
uncontrolled): chirp arrives, speech mostly lost (WER 1.0), with and without WebRTC processing.
Wired TRRS loopback: **not measured, no adapter**.

## Left to do

- Read `results/android/pixel9-a17-final/*.jsonl` (latency repeats with the new phrase, acoustic
  in-call, acoustic control) from `run_final.sh`.
- ADR `docs/adr/0016-spike-s4-call-audio-validation.md` (number claimed in the shared notes),
  catalogue row MLT-015 (multi-device call-audio validation) and notes on STR-013/CFG-013,
  `spikes/README.md` line, PR.
- Restore devices: Pixel screen-off timeout (set to 30 min), media volume 12, voice volume 5;
  Chrome mic grants for `localhost:8765` on both phones; `adb reverse tcp:8765`; stop
  `signal_server.py` (listens on 0.0.0.0:8765).
