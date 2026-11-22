# ADR-0017: Spike S4 result — validating speech in app-to-app calls

Status: proposed, 2026-11-22. Android capture during a call is proven on one phone, and app
capture opt-outs did not block it there. On iOS the capture hears media and a receive-only Safari
WebRTC call, but **not** a two-way voice-chat or CallKit call: iOS routes call audio to the
phone's own speaker. An app-side downlink tap over USB heard every play in voice-chat and CallKit
calls. Wired injection is not proven (see "Not measured").
Code: `spikes/call-audio/` (throwaway, constitution §18).

## Question

Can Xenon check that what one phone says in a call is heard on the other phone ("caller says a
phrase, callee must hear it"), like Vibium's `say`/`listen` (Apache-2.0,
`docs/specs/say-listen-spec.md`, browser and Roadie-phone only) but across two real phones? Mobile
OSes restrict call-audio capture and offer no supported microphone injection on non-rooted
devices, so this had to be measured before any design is committed.

## Method

- **Devices:** Pixel 9 Pro XL (Android 17), Galaxy S9+ (Android 10), iPhone 17 Pro Max
  (iOS 27.2.1, leased through the Xenon lab), all on USB to one Mac. scrcpy 5.0.1, whisper.cpp
  with `ggml-base.en`.
- **Stimulus** (`gen_stimulus.py`): a 250 ms 1→4 kHz chirp (cross-correlation marker), a spoken
  phrase from `say` ("Ingrid Okafor will meet the courier near the station on Thursday", which is
  deliberately not a pangram), and DTMF `159#`.
- **Stand-in VoIP app** (`signal_server.py`, `web/call.html`): an audio-only WebRTC call between
  two phones' browsers. In a two-way Chrome call, `dumpsys audio` showed `MODE_IN_COMMUNICATION`
  and a `USAGE_VOICE_COMMUNICATION` player in all 22 checked runs, which is how native VoIP apps
  behave. The caller can send the stimulus from inside the app (`source=file`, an app-side debug
  source) or its microphone; the callee page can record its own decoded downlink. Both pages
  sync their clocks to the Mac (minimum-RTT of 10 round trips, RTT 5–13 ms).
- **Analysis** (`analyze.py`): an energy VAD (20 ms frames, noise floor + 12 dB), normalised chirp
  cross-correlation (found when > 0.3), Goertzel DTMF decoding, and whisper keyword match plus
  WER. Whisper scores the clean stimulus at WER 0.09 and 4 of 5 keywords ("Okafor" comes out as
  "Okofo"), so that is the ceiling.
- **One fresh call per (source, repeat)** (`run_matrix.sh`). An earlier design that cycled every
  source through one call gave contaminated results: stale Chrome tabs, and double stimuli after
  a failed capture start. Those runs are kept under `results/android-exploratory/` and were not
  used.

## Measurements

### Android: scrcpy audio sources on the callee (Pixel 9 Pro XL, Android 17)

| `--audio-source`          | Two-way call (`MODE_IN_COMMUNICATION`) | Recv-only call (`MODE_NORMAL`) | Media playback, no call |
| ------------------------- | -------------------------------------- | ------------------------------ | ----------------------- |
| `voice-call-downlink`     | **4/4**, ≈0 dBFS, pure downlink        | 0/3                            | 0/2                     |
| `voice-call`              | 3/3, ≈0 dBFS                           | 0/3                            | 0/2                     |
| `playback`                | 3/3, −2 dBFS                           | 0/3 (silent)                   | heard, bit-exact        |
| `voice-performance`       | 3/3, −4…−5 dBFS                        | –                              | 0/2                     |
| `mic`                     | 3/3, −4…−5 dBFS                        | 0/3                            | 0/2                     |
| `output`                  | 0/3 (digital silence)                  | 3/3, −40 dBFS (volume-scaled)  | heard, −41 dBFS         |
| `voice-call-uplink`       | 0/3 (callee's own mic only)            | –                              | –                       |
| `mic-voice-communication` | 0/3 (silence: the call holds the mic)  | –                              | –                       |

"Heard" means the chirp was found and `159#` decoded. In every heard in-call run whisper reached
the clean ceiling (WER 0.09, 4/5 keywords), so capture did not degrade the speech.
`voice-call-downlink` produces no samples until the downlink carries audio. scrcpy sometimes
failed to start a capture: 3 of about 120 starts hung with no output.

Galaxy S9+ (Android 10): scrcpy refuses audio before Android 11, so there is no capture at all.

`voip-player/` plays the stimulus with `USAGE_VOICE_COMMUNICATION` from `app_process`, outside a
call. `playback` captured it bit-exact, and so did `voice-performance` and `mic`; `output` and
`voice-call*` stayed silent. `playback` also captured it with `ALLOW_CAPTURE_BY_NONE`, but the
player and the capturer are both the shell uid, so this says nothing about other apps'
opt-outs.

### Capture opt-outs (Pixel 9 Pro XL, Android 17)

`optout-app/` is a test APK under its own uid (never shell) that behaves like a VoIP app in a
call: `MODE_IN_COMMUNICATION`, the mic held with `VOICE_COMMUNICATION`, the stimulus played
through an `AudioTrack` with `USAGE_VOICE_COMMUNICATION`. It is launched with `am start`, one
fresh launch per run. Variants: track policy `ALLOW_CAPTURE_BY_ALL`, `_BY_SYSTEM` and `_BY_NONE`,
and a second package with `android:allowAudioPlaybackCapture="false"` and no track policy.
3 repeats × 6 scrcpy sources × 4 variants = 72 runs, with the controls interleaved:

| `--audio-source`      | `BY_ALL` | `BY_SYSTEM` | `BY_NONE` | manifest `false` |
| --------------------- | -------- | ----------- | --------- | ---------------- |
| `voice-call-downlink` | 3/3      | 2/2         | 3/3       | 1/1              |
| `voice-call`          | 2/2      | 3/3         | 3/3       | 2/2              |
| `playback`            | 3/3      | 3/3         | 3/3       | 3/3              |
| `output`              | 0/3      | 0/3         | 0/3       | 0/3              |
| `mic`                 | 3/3      | 2/2         | 2/2       | 3/3              |
| `voice-performance`   | 3/3      | 2/2         | 3/3       | 3/3              |

Cells are heard/recorded. 8 of the 72 captures hung before writing any sample, spread across
variants, and are left out. `output` is digital silence in a call regardless of policy, as it
was with Chrome. `playback` was bit-exact (chirp correlation 1.0, −2 dBFS) under every opt-out.

- `dumpsys audio` showed `MODE_IN_COMMUNICATION` and the app's mic record active in every run.
- The player's flags carried the policy: `FLAG_NO_MEDIA_PROJECTION` for `BY_SYSTEM`, and also
  `FLAG_NO_SYSTEM_CAPTURE` for `BY_NONE`. The manifest flag does not show in `dumpsys audio`, so
  its enforcement could not be observed directly.
- **Controls.** Outside a call (`USAGE_MEDIA`, `MODE_NORMAL`), `BY_NONE` did not block
  `playback` or `output` either (3/3 each). The app-wide
  `AudioManager.setAllowedCapturePolicy(BY_NONE)` did not block capture in a call (`playback`
  3/3, `voice-call-downlink` 3/3, `mic` and `voice-performance` 2/2).

**No opt-out blocked any source.** The likely reason is that scrcpy does not capture through
MediaProjection, which is the path these opt-outs exist to stop. It registers its own
`AudioPolicy` mix as the privileged shell user, and the `voice-call*` and mic sources are HAL
capture sources outside playback capture policy. This is inferred from the server binary and
the results, not checked against AOSP source. It is a shell privilege measured on one build
only, so a later release or another OEM may close it.

### iOS: CoreMediaIO audio (iPhone 17 Pro Max, iOS 27.2.1)

- The muxed capture device used for video (ADR-0006) carries audio: 48 kHz, stereo, 16-bit
  interleaved PCM. Audio flows only while a video output is attached as well; with audio alone,
  0 buffers arrived in 8 s.
- Safari media playback was captured bit-exact: chirp correlation 1.0, WER 0 (earlier phrase),
  DTMF decoded. While captured, the phone's audio is routed to the Mac.
- **WebRTC call, capture started mid-call: silent, because playback stopped.** 5 captures were
  digitally silent while WebRTC stats showed the iPhone decoding audio, but Safari's `<audio>`
  element was **paused**: it stops when capture starts and the route moves to the Mac. Resuming
  needs a user gesture; WebDriverAgent's connection reset during those captures.
- **WebRTC call, capture started first: heard 3/3.** The probe started, then (9 s later) a WDA tap
  started the call in Safari (receive-only, `calleemic=0`), with the Pixel calling. The `<audio>`
  element stayed playing (`paused: false`, time advancing) and every play was captured: chirp
  correlation 0.66–0.99, DTMF `159#` each time, peak −1.5 dBFS, whisper WER 0.09/0.18/0.09
  (ceiling 0.09). One 86 s capture, scored per play (`results/ios/call-capturefirst*.json`).
  The call was receive-only because Safari's microphone needs HTTPS, so iOS was not in its
  voice-processing (two-way call) audio mode.
- **Two-way call audio modes: capture silent; app-side tap heard everything.** `ios-call-app/`
  (signed with a free team, installed with `ideviceinstaller`, launched through WDA with launch
  arguments) plays the stimulus 3 times in each audio mode. It reports its engine state, player
  position and audio route once a second on device port 8302. It also streams the decoded
  downlink frames it hands to the audio stack on device port 8301: a JSON header line, then
  float32 PCM in real-time 100 ms frames. Both are read through `iproxy`, like the native agents.

  | App audio mode                                                         | CoreMediaIO capture (started first) | App-side tap over USB | Route          |
  | ---------------------------------------------------------------------- | ----------------------------------- | --------------------- | -------------- |
  | `media`: `.playback`                                                   | 1/1 runs, 3/3 plays                 | –                     | to the capture |
  | `voicechat`: `.playAndRecord` + `.voiceChat`, voice processing, mic on | 0/1 runs (silent)                   | 1/1 runs, 3/3 plays   | `Speaker`      |
  | `callkit`: the same inside a CallKit call (`CXStartCallAction`)        | 0/2 runs (silent)                   | 2/2 runs, 6/6 plays   | `Speaker`      |
  - **Capture:** in the valid capture runs the status stream shows the engine running, the player
    advancing and all 3 plays happening, yet the capture held digital silence. iOS sends
    voice-chat and CallKit audio to the phone's own speaker or receiver, not to the USB capture
    route.
  - **Tap:** every play scored chirp correlation 1.0, DTMF `159#`, and whisper at its ceiling
    (WER 0.09, 4/5 keywords). The chirp reached the tap −58…+66 ms from the app's own play
    timestamp, within one 100 ms frame. The tap carries what the app received and decoded, not
    proof that the speaker played it.
  - **Two traps, both fixed in the app.** Turning on voice processing reconfigures the audio I/O
    and stops `AVAudioEngine`, so the app restarts it on `AVAudioEngineConfigurationChange`. The
    first 4 voice-chat/CallKit capture runs had a stopped engine (nothing played) and are void
    (`results/ios/old-invalid/`). CallKit also needs the `voip` background mode, without which
    `CXStartCallAction` fails with `requesttransaction` error 1.
  - **Setup limits:** the free team allows 3 sideloaded apps per device, and WDA sessions on a
    leased device end after 120 s idle.

### Injection and end-to-end checks (Galaxy S9+ caller → Pixel callee, Wi-Fi)

| Path                                                 | Result                                                                                                                                                                  |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| App-side debug source → callee app tap               | 16/16 heard, DTMF 15/16, whisper at its ceiling in 15/16. Inject-to-tap latency 104–267 ms over 15 timed runs, median 125 ms                                            |
| Acoustic: Mac speaker → caller mic, in a call        | Chirp arrives (correlation 0.42–0.55) and speech is lost (WER 1.0) in 6/6, already in the caller's own mic recording, with and without WebRTC echo and noise processing |
| Acoustic control: Mac speaker → Pixel `mic`, no call | Speech heard: WER 0.27–0.36, 3/5 keywords (2 runs)                                                                                                                      |
| Wired loopback (TRRS / USB-C headset adapter)        | **Not measured**: no adapter                                                                                                                                            |

The 104–267 ms figure is from audio entering the caller's WebRTC track to audio decoded in the
callee page. It includes encode, network, jitter buffer and decode, but not the mic, the speaker
or the device's own playout. ScriptProcessor block timing adds up to ~85 ms of uncertainty, so it
is **not mouth-to-ear**. Acoustic placement was uncontrolled: the phones lay wherever they were
plugged in, and the Mac mic could not be used as a reference (TCC returned zeros).

## Findings

1. **Android call audio can be captured without root,** on Android 11+ with scrcpy 3.x or later,
   but only if the source matches the audio mode: `voice-call-downlink` (or `playback`) during a
   call, `playback` or `output` otherwise. `output` is silent in a call and volume-scaled outside
   one, and it mutes the device. Xenon vendors scrcpy-server 2.7, which offers only `output` and
   `mic`.
2. **Capture is clean enough for speech checks.** Transcripts of captured call audio matched the
   clean reference exactly.
3. **On iOS, validate calls through an app-side tap, not capture.** Capture hears media and a
   receive-only Safari WebRTC call at full quality, provided it starts before playback (starting
   it mid-call moves the route and Safari pauses). As soon as an app uses the voice-chat audio
   mode, with or without CallKit, iOS routes the call to the phone's own speaker and capture
   records silence (0/3 valid runs). A downlink tap in the app under test, streamed over USB,
   heard 9/9 plays in voice-chat and CallKit calls at full quality. It needs a debug build of the
   app; without one the remaining routes are wired headset loopback or a reference microphone.
4. **The app-side debug source is the only injection path that worked reliably.** Acoustic
   injection depends on placement and on the caller's voice processing; wired loopback is
   untested.
5. **App capture opt-outs did not block scrcpy** on this Pixel: neither `setAllowedCapturePolicy`
   (track or app-wide, `BY_SYSTEM` or `BY_NONE`) nor `allowAudioPlaybackCapture="false"`, in a
   call or out of one. This rests on shell privilege and one build, so it cannot be assumed
   elsewhere.
6. **A chirp plus DTMF is the robust "was it heard" check.** It survived every working path. VAD
   gives onsets; whisper adds keyword-level meaning when the path carries speech.

## Decision (proposed, for XEN-167 and the multi-device runtime)

1. **Capability matrix.** Each device reports `audio.capture` with the sources that work, probed
   at connect time and not assumed by OS version (Android ≥ 11 with scrcpy ≥ 3.2; iOS:
   `media-only` for capture, opened before playback and kept open for the whole test; `app-tap`
   when the app under test ships the downlink tap, which is what iOS call checks use), and `audio.inject` as `app-hook`, `wired`,
   `acoustic` or none. Unsupported checks fail with `unsupported`, never faked (constitution).
   An opt-out is set per app and per track, so it is not a device capability. When a `listen`
   window is silent while `dumpsys audio` shows the target app playing with
   `FLAG_NO_SYSTEM_CAPTURE` or `FLAG_NO_MEDIA_PROJECTION`, that step reports
   `blocked-by-app`, not "not heard". The flags go into the step's evidence either way. The
   fallbacks are the app-side hook and wired loopback. On the Pixel this case never occurred.
2. **Upgrade the Node's scrcpy server** to 3.x or later and choose the source per audio mode:
   `voice-call-downlink` while the device is in `MODE_IN_COMMUNICATION` or `MODE_IN_CALL`,
   `playback` otherwise. Re-probe on mode change.
3. **Audio over the existing media channel** as optional protocol v1 messages: a
   `stream.meta` with `codec: "opus"` or `"pcm_s16le"`, sample rate and channels on an audio
   stream id, and binary frames in the same flags + pts layout as video. Hubs and viewers that
   don't know it ignore it (`docs/spec/node-protocol.md` compatibility rule).
4. **Runtime steps** (`docs/spec/automation-runtime.md`):
   - `say` (TTS or a WAV through the device's injection capability), `play` (a WAV), `listen`
     (record a window on a role's downlink) and `expect heard` (marker, DTMF, keywords or phrase,
     with a WER threshold and a timeout).
   - The steps target device roles and use barriers, e.g. `caller: say …` →
     `barrier: spoken` → `callee: expect heard …`.
   - Waits and matching live in the runtime (ADR-0009); Nodes only record and play.
5. **Validation in layers.** Chirp or DTMF cross-correlation decides whether audio arrived and when
   (one-way-audio detection); the energy VAD gives onset and reply latency; transcription is
   local-first (whisper.cpp on the Node or a Hub worker) behind a provider interface, with hosted
   speech-to-text optional.
6. **Evidence.** Each `listen` window is stored as a WAV artifact through XEN-052 (ADR-0012), with
   the transcript and scores on the step timeline.
7. **Injection.** Document the app-side hook as the supported route for apps under test: a
   debug-build audio source fed by Xenon. Wired loopback is a lab-hardware option to be proven
   next; acoustic injection is best effort and reported as such.

## Implementation (XEN-167, Android, 2026-11-22)

Built from decisions 1, 2, 4, 5 and part of 6: scrcpy-server 5.0.1 in the Node, the capture probe
reported as `ReportedDevice.audio`, and the runtime steps `listen`, `expectHeard` and `play` with
role lanes and barriers (`docs/spec/automation-runtime.md`). `say`, audio on the media channel
(decision 3), artifact upload of the WAV, iOS and `audio.inject` reporting are not built.

`examples/xenon-tests/call-audio` (Galaxy S9+ caller playing through the stand-in app's hook,
Pixel 9 Pro XL callee listened to with `voice-call-downlink`): 5/5 consecutive runs passed,
about 16.5 s each. Chirp correlation 0.66–0.84, DTMF `159#` every time, whisper WER 0.09 in four
runs and 0.18 in one ("courier" heard as "Korean"), 3–4 of 5 keywords. With `play` removed the
same test fails as `not_heard`. The Galaxy reports `capture: []` (`android_below_11`) and `listen`
there is `unsupported`. Outside a call, the Node's `playback` capture of Chrome media was bit-exact
(correlation 1.0).

## Not measured

- FaceTime itself, and real VoIP apps on iOS. The test app's voice-chat and CallKit modes were
  silent to capture, so these are expected to be silent too, but they were not run.
- An iOS tap inside a real VoIP stack (e.g. WebRTC's remote audio sink). The spike's tap streams
  the frames its own app hands to the player. Other iOS fallbacks are also unmeasured: wired
  headset loopback, and a reference mic at the iPhone's speaker.
- Capture opt-outs in real VoIP apps (WhatsApp, Signal, banking, Teams). The test APK set every
  opt-out and none blocked capture, but no real app was installed. Also not measured: apps on a
  Telecom self-managed `ConnectionService`, opt-outs on other OEMs and Android versions, and a
  capturer that is not shell (app MediaProjection).
- Wired loopback (no TRRS or Lightning adapter) and its hardware list.
- True mouth-to-ear latency (needs a shared reference mic).
- Other Android OEMs and versions. Capture results come from one Pixel; the Galaxy is too old to
  capture.
- Cellular calls (neither phone has a SIM).
