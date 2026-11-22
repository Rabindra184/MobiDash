# ADR-0016: Spike S4 result — validating speech in app-to-app calls

Status: proposed, 2026-11-22. Android capture during a call is proven on one phone; iOS capture
during a call, app capture opt-outs and wired injection are not (see "Not measured").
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

### iOS: CoreMediaIO audio (iPhone 17 Pro Max, iOS 27.2.1)

- The muxed capture device used for video (ADR-0006) carries audio: 48 kHz, stereo, 16-bit
  interleaved PCM. Audio flows only while a video output is attached as well; with audio alone,
  0 buffers arrived in 8 s.
- Safari media playback was captured bit-exact: chirp correlation 1.0, WER 0 (earlier phrase),
  DTMF decoded. While captured, the phone's audio is routed to the Mac.
- **WebRTC call (Pixel or Galaxy calling Safari): inconclusive.** 5 captures were all digitally
  silent while WebRTC stats showed the iPhone decoding audio, but Safari's `<audio>` element was
  **paused**: it stops when capture starts and the route moves to the Mac. Resuming needs a user
  gesture, and WebDriverAgent's connection reset during capture, so no resumed run was possible.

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
3. **iOS call capture is unproven.** The capture path carries audio, but it interferes with the
   call app's playback, and the one in-call test could not separate "not captured" from "not
   playing".
4. **The app-side debug source is the only injection path that worked reliably.** Acoustic
   injection depends on placement and on the caller's voice processing; wired loopback is
   untested.
5. **A chirp plus DTMF is the robust "was it heard" check.** It survived every working path. VAD
   gives onsets; whisper adds keyword-level meaning when the path carries speech.

## Decision (proposed, for XEN-167 and the multi-device runtime)

1. **Capability matrix.** Each device reports `audio.capture` with the sources that work, probed
   at connect time and not assumed by OS version (Android ≥ 11 with scrcpy ≥ 3.2; iOS:
   `media-only` until in-call capture is proven), and `audio.inject` as `app-hook`, `wired`,
   `acoustic` or none. Unsupported checks fail with `unsupported`, never faked (constitution).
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

## Not measured

- iOS capture during a call (Safari WebRTC, CallKit, FaceTime). This needs an HTTPS test page
  trusted by the phone, or a native test app, and a way to keep its playback running while
  captured.
- Whether a real app's capture opt-out (`allowAudioPlaybackCapture=false`,
  `ALLOW_CAPTURE_BY_NONE`) blocks `playback` or `voice-call*`. This needs a test APK under its own
  uid. No WhatsApp-style app was installed, so Chrome stood in for a VoIP app.
- Wired loopback (no TRRS or Lightning adapter) and its hardware list.
- True mouth-to-ear latency (needs a shared reference mic).
- Other Android OEMs and versions. Capture results come from one Pixel; the Galaxy is too old to
  capture.
- Cellular calls (neither phone has a SIM).
