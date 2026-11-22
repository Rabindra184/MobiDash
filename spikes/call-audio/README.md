# Spike S4 — validating speech in app-to-app calls

Code here is throwaway (constitution §18). Results and the proposed design are in
`docs/adr/0017-spike-s4-call-audio-validation.md`; this file is the per-device/source detail.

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
  `ios-audio-probe/` (CoreMediaIO audio capture app), `optout-app/` + `run_optout.sh` +
  `summarize_optout.py` (capture opt-outs under the app's own uid, below).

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
shell uid); the opt-out test under a separate uid is in "Capture opt-outs" below.

**iOS**: the CoreMediaIO device used for video carries audio (48 kHz stereo s16) once a video
output is attached too (audio-only: 0 buffers). Capture must start before playback; starting it
mid-call moves the route and Safari pauses the call's `<audio>` (5 silent runs).

| What plays on the iPhone                                             | CoreMediaIO capture (started first) | App-side tap (USB, `iproxy`) |
| -------------------------------------------------------------------- | ----------------------------------- | ---------------------------- |
| Safari media                                                         | yes, bit-exact                      | –                            |
| Safari receive-only WebRTC call                                      | 3/3 plays, WER 0.09–0.18            | –                            |
| `ios-call-app` `media` (`.playback`)                                 | 3/3 plays                           | –                            |
| `ios-call-app` `voicechat` (`.playAndRecord` + `.voiceChat`, mic on) | 0/1 runs, route `Speaker`           | 3/3 plays                    |
| `ios-call-app` `callkit` (voice chat inside a CallKit call)          | 0/2 runs, route `Speaker`           | 6/6 plays                    |

So iOS capture cannot hear two-way calls (voice-chat and CallKit audio go to the phone's speaker),
but an app-side downlink tap can: every play scored chirp 1.0, DTMF `159#`, whisper at its ceiling,
within one 100 ms frame of the app's play time. Each valid run logs the app's engine state on
device port 8302 (`*.status.jsonl`). The first voice-chat/CallKit capture runs had a stopped engine
and are void (`results/ios/old-invalid/`).

Reproduce: `ios-call-app/build.sh <udid>` (CALL_APP_TEAM; free team: max 3 sideloaded apps per
device), then `run_ios_app.sh` (capture) or `run_ios_tap.sh` (tap, via `ios_tap_client.py` and
`ios_status_log.py`), and launch the app through WDA with `processArguments`
`-mode media|voicechat|callkit -delay N -plays N`.

**Injection**: app-side source + callee tap, Galaxy→Pixel over Wi-Fi, 16 runs: all heard, DTMF
15/16, whisper at its ceiling in 15/16; app-inject to app-tap 104–267 ms, median 125 ms (15 timed
runs; not mouth-to-ear: excludes mic/speaker, ScriptProcessor slop up to ~85 ms). The first 10
runs used the pangram phrase, the last 6 the Okafor phrase (`results/android/pixel9-a17-final/`).
Acoustic in a call (Mac speaker → Galaxy mic, placement uncontrolled), 6 runs: chirp arrives
(0.42–0.55), speech lost (WER 1.0) already in the caller's own mic recording, with and without
WebRTC processing. Acoustic control (Mac speaker → Pixel `mic`, no call), 2 runs: WER 0.27–0.36,
3/5 keywords. Wired TRRS loopback: **not measured, no adapter**.

## Capture opt-outs (Pixel 9 Pro XL, Android 17, scrcpy 5.0.1)

`optout-app/` is a two-package APK built with the bare SDK (`build.sh`: javac, d8, aapt2,
apksigner; debug keystore). `dev.xenon.spike.optout` (uid 10368) declares
`allowAudioPlaybackCapture="true"`; `dev.xenon.spike.optout.nocap` (uid 10369) declares
`"false"` (`dumpsys package` lists `ALLOW_AUDIO_PLAYBACK_CAPTURE` only for the first). Both
target SDK 36. The activity sets `MODE_IN_COMMUNICATION`, records the mic with
`VOICE_COMMUNICATION` for the whole run (like a call), and keeps an `AudioTrack` with
`USAGE_VOICE_COMMUNICATION` playing silence; a broadcast makes it write the stimulus from its
assets. `run_optout.sh` launches it with `am start` per run (no taps), starts scrcpy, waits for
the WAV to grow, sends the broadcast, samples `dumpsys audio` while the stimulus plays, then
force-stops it. Repeats are the outer loop, so the `all` control runs are interleaved with the
opt-outs. scrcpy runs as shell (uid 2000); the app never does.

Variants: `all`, `system`, `none` = `AudioAttributes.setAllowedCapturePolicy(...)` on the track
(manifest allows capture); `manifest` = the `nocap` package with the track policy left unset.
3 repeats × 6 sources × 4 variants = 72 runs (`results/android/pixel9-a17-optout/`):

| source                | `all`             | `system`          | `none`            | `manifest`        |
| --------------------- | ----------------- | ----------------- | ----------------- | ----------------- |
| `voice-call-downlink` | **3/3** heard     | **2/2** (+1 s.f.) | **3/3** heard     | **1/1** (+2 s.f.) |
| `voice-call`          | **2/2** (+1 s.f.) | **3/3** heard     | **3/3** heard     | **2/2** (+1 s.f.) |
| `playback`            | **3/3** heard     | **3/3** heard     | **3/3** heard     | **3/3** heard     |
| `output`              | 0/3 (silent)      | 0/3 (silent)      | 0/3 (silent)      | 0/3 (silent)      |
| `mic`                 | **3/3** heard     | **2/2** (+1 s.f.) | **2/2** (+1 s.f.) | **3/3** heard     |
| `voice-performance`   | **3/3** heard     | **2/2** (+1 s.f.) | **3/3** heard     | **3/3** heard     |

"Heard" = chirp found and `159#` decoded; "silent" = digital silence; "s.f." = start failed
(scrcpy hung before writing any sample, in every variant: 8 of 72). No run was "sound without
stimulus". Levels: `playback` −2 dBFS with chirp correlation 1.0 in every variant (bit-exact,
opt-out or not), `voice-call*` −5…−2 dBFS, `mic`/`voice-performance` −22…−8 dBFS. Whisper:
`playback` and `voice-call-downlink` at the clean ceiling (WER 0.09, 4/5 keywords) in every run;
`voice-call` WER 0.09–0.27; the mic-path sources mostly at the ceiling but WER 1.0 in 3
`manifest` runs at ~−21 dBFS, with chirp and DTMF found: a speech-scoring weakness at low
level, not an opt-out effect.

Every run: `Actual mode = MODE_IN_COMMUNICATION`, the app's mic record active and not silenced,
communication device the earpiece, voice-call volume 15/15 on the earpiece. The player flags
show the policy reached the framework: `all` 0x800, `system` 0xC00 (`FLAG_NO_MEDIA_PROJECTION`),
`none` 0x1C00 (`+FLAG_NO_SYSTEM_CAPTURE`). The `manifest` player shows 0x800: the manifest flag
does not appear in `dumpsys audio`, so its enforcement could not be observed directly; it was
captured all the same.

Controls (`results/android/pixel9-a17-optout-controls/`):

| source                      | `media-all` (no call) | `media-none` (no call) | `app-none` (call)       |
| --------------------------- | --------------------- | ---------------------- | ----------------------- |
| `playback`                  | **3/3** heard         | **3/3** heard          | **3/3** heard           |
| `output`                    | **3/3**, −41 dBFS     | **3/3**, −41 dBFS      | 0/3 (silent)            |
| `voice-call-downlink`       | 0/3 (silent)          | 0/3 (silent)           | **3/3** heard           |
| `voice-call`                | –                     | –                      | **1/1** (+1 s.f.)       |
| `mic` / `voice-performance` | –                     | –                      | **2/2** / **2/2** heard |

`media-*`: `USAGE_MEDIA`, `MODE_NORMAL`, no mic. `app-none`: app-wide
`AudioManager.setAllowedCapturePolicy(ALLOW_CAPTURE_BY_NONE)` (`dumpsys audio`: "allowed capture
policies: uid 10370 policy 3"), track policy unset; its player shows 0x1C00. Caveat: AudioService
keeps the app-wide policy per uid after a force-stop, so `media-all` repeats 2–3, which ran after
repeat 1's `app-none`, carry 0x1E00 (`NO_SYSTEM_CAPTURE`) and are effectively `media-none` runs;
only `media-all` repeat 1 (0xA00) is a clean "allowed" control. That does not change the result:
**no opt-out blocked any source, in or out of a call.**

Why (hypothesis from the binary and the results, not checked against AOSP): scrcpy's `playback`
source does not go through MediaProjection. The server registers its own `AudioPolicy` with an
`AudioMix` (`registerAudioPolicyStatic`, `setTargetMixRole` in its dex) as the privileged shell
user, and on this build that mix receives tracks flagged `NO_MEDIA_PROJECTION` and
`NO_SYSTEM_CAPTURE`. `voice-call*` and the mic-path sources are HAL capture sources that playback
capture policy does not govern. It is a shell privilege that a later Android release or another
OEM could close.

Galaxy S9+ (Android 10): not used. scrcpy has no audio before Android 11, so it cannot act as a
negative control here.

Not measured: real VoIP apps (WhatsApp, Signal, banking, Teams; none installed), apps using a
Telecom self-managed `ConnectionService`, other OEMs and Android versions, and a capturer that is
not shell (MediaProjection from an app), which is the path opt-outs are designed to stop.

## Running it

```bash
python3 gen_stimulus.py && python3 signal_server.py &            # serves web/ on :8765
adb -s <serial> reverse tcp:8765 tcp:8765                        # for each phone
./run_matrix.sh <caller> <callee> results/android/x 3            # one fresh call per source
python3 summarize.py results/android/x
./run_call.sh <caller> <callee> file results/android/y tap && python3 latency.py <room> file
./run_usage_test.sh <serial> results/android/z 2                 # AudioTrack usage vs sources
./run_optout.sh <serial> results/android/o 3                     # capture policy x source;
python3 summarize_optout.py results/android/o                    # installs/removes the APKs
ios-audio-probe/build-app.sh && open -W -n --stdout out.json \
  ios-audio-probe/build/IOSAudioProbe.app --args 20 $PWD/out.wav --video
```

Chrome must be force-stopped between calls (the scripts do this): leftover tabs keep calls and
AudioContexts alive and invalidated the first, exploratory runs (`results/android-exploratory/`).
WAVs and full `dumpsys` dumps are not committed; the `.log`, `.audiostate`, `.applog` and
`.jsonl` files are.
