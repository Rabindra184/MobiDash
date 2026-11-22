# Spike S4 — validating speech in app-to-app calls

Code here is throwaway (constitution §18). Results and the proposed design are in
`docs/adr/0016-spike-s4-call-audio-validation.md`; this file is the per-device/source detail.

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

| source                     | heard stimulus | notes                                                                            |
| -------------------------- | -------------- | -------------------------------------------------------------------------------- |
| `voice-call-downlink`      | 4/4            | cleanest: pure downlink, ~0 dBFS; emits nothing until the downlink carries audio |
| `voice-call`               | 3/3            | ~0 dBFS                                                                          |
| `playback`                 | 3/3            | −2 dBFS                                                                          |
| `voice-performance`, `mic` | 3/3            | −4…−5 dBFS (mic path)                                                            |
| `voice-call-uplink`        | 0/3            | sound, no stimulus (the callee's own mic)                                        |
| `output`                   | 0/3            | digital silence                                                                  |
| `mic-voice-communication`  | 0/3            | digital silence (the call holds the mic)                                         |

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

**Injection**: app-side source + callee tap, Galaxy→Pixel over Wi-Fi, 16 runs: all heard, DTMF
15/16, whisper at its ceiling in 15/16; app-inject to app-tap 104–267 ms, median 125 ms (15 timed
runs; not mouth-to-ear: excludes mic/speaker, ScriptProcessor slop up to ~85 ms). The first 10
runs used the pangram phrase, the last 6 the Okafor phrase (`results/android/pixel9-a17-final/`).
Acoustic in a call (Mac speaker → Galaxy mic, placement uncontrolled), 6 runs: chirp arrives
(0.42–0.55), speech lost (WER 1.0) already in the caller's own mic recording, with and without
WebRTC processing. Acoustic control (Mac speaker → Pixel `mic`, no call), 2 runs: WER 0.27–0.36,
3/5 keywords. Wired TRRS loopback: **not measured, no adapter**.

## Running it

```bash
python3 gen_stimulus.py && python3 signal_server.py &            # serves web/ on :8765
adb -s <serial> reverse tcp:8765 tcp:8765                        # for each phone
./run_matrix.sh <caller> <callee> results/android/x 3            # one fresh call per source
python3 summarize.py results/android/x
./run_call.sh <caller> <callee> file results/android/y tap && python3 latency.py <room> file
./run_usage_test.sh <serial> results/android/z 2                 # AudioTrack usage vs sources
ios-audio-probe/build-app.sh && open -W -n --stdout out.json \
  ios-audio-probe/build/IOSAudioProbe.app --args 20 $PWD/out.wav --video
```

Chrome must be force-stopped between calls (the scripts do this): leftover tabs keep calls and
AudioContexts alive and invalidated the first, exploratory runs (`results/android-exploratory/`).
WAVs are not committed; the `.log`, `.audiostate` and `.jsonl` files are.
