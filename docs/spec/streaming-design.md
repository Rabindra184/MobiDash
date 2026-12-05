# Streaming design

Live device screens in the browser and input back to the device. Decisions: ADR-0002 (H.264 over
WebSocket), ADR-0005 (Android), ADR-0006 (iOS capture), ADR-0007 (iOS input).

## Path

```
device ──USB──▶ Node capture source ──▶ /ws/nodes/media/:id ──▶ Hub StreamRelay ──▶ viewers (WebCodecs)
device ◀──USB── Node input sink    ◀── media channel input ◀── Hub (lease check) ◀── controlling viewer
```

- **One stream per device**, shared by all viewers. Opened on the first viewer (`stream.open`),
  closed 10 s after the last leaves (`stream.close`).
- **Codec:** H.264, Annex B, no B-frames. Android reads scrcpy 5.0.1's layout (session packets,
  then 8-byte pts with config/key flag bits, 4-byte length, payload); the iOS capture helper writes
  scrcpy 2.x's (no session packets). Both reach the Hub in the media channel's own frame layout.
- **Size changes:** the Node sends `stream.meta` again with the new size before that size's codec
  config (a rotation), so a late viewer is told the size it will decode.
- **Late viewers:** the Hub caches the codec config plus all frames since the last keyframe (≤ 900)
  and replays them before live frames, so a viewer decodes immediately. A group that outgrows the
  cache drops it back to the config alone (`stream/gopCache.ts`): a viewer given the start of a
  group and then live frames with a hole between them would show a corrupt picture. Such a viewer
  waits for the next keyframe, and the Hub asks the Node for one (`stream.keyframe`, Nodes that
  list it; on Android scrcpy's `RESET_VIDEO`), at most every 3 s per stream, since restarting the
  encoder resets every viewer's decoder. A viewer that can decode from the cache never causes one.
- **Backpressure:** a viewer more than 8 MB behind is disconnected (`1013`).
- **Browser:** WebCodecs `VideoDecoder` with `optimizeForLatency`; the config is prepended to each
  keyframe; the codec string is read from the SPS.
- **Reconnection (STR-008):** a viewer whose stream ends or whose socket drops opens it again on
  its own: after 1, 2, 4, 8 and 16 s, then every 30 s (`web/src/reconnect.ts`), with "Reconnect
  now" to skip the wait. A picture resets the back-off; the countdown stands still while the tab
  is hidden, so a forgotten tab does not keep restarting a device's capture. Remote control, the
  wall view and share links all do this; a share link stops once it expires or the Hub refuses it
  (`4401`, or three refused upgrades in a row), and keeps trying while its device is offline
  (`4409`).
- **Health (STR-012):** the relay counts each stream's time to first picture, frames and bytes,
  viewers, failed starts, drops under watching viewers and slow viewers (ADR-0033, "Stream
  health"); the Lab page's "Device screens" and the `xenon_stream*` metrics show them. A still
  screen may send no frames, so frame rate is never treated as a fault.

## Android (Built)

| Aspect    | Design                                                                                                         |
| --------- | -------------------------------------------------------------------------------------------------------------- |
| Capture   | `scrcpy-server` 5.0.1, embedded in the Node binary, pushed when the device lacks it                            |
| Launch    | `adb shell app_process … scid=<id> tunnel_forward=true control=true video_codec=h264 max_size=1280 max_fps=60` |
| Transport | `adb forward tcp:0 localabstract:scrcpy_<scid>`; readiness = dummy byte on the video socket                    |
| Input     | scrcpy control socket: touch, key down/up, text, reset video; coordinates clamped to the stream size           |
| Cleanup   | the server and port forward end on session end, disconnect, SIGTERM and `kill -9` (see below)                  |
| Measured  | 55–60 fps, input to next frame 90–125 ms (Pixel 9 Pro XL, Galaxy S9+)                                          |

scrcpy 5.0.1 (3.2+ is needed for the call-audio sources, ADR-0017). The video stream announces the
frame size in session packets, again after a rotation; the Node maps input to the latest size
(checked on the Galaxy S9+: after a rotation the stream turned and taps landed, 2026-11-24).

Start and failure (`scrcpy.rs`): the server's stderr (its warnings and errors) goes to the Node's
log at warn. Readiness gives up after 20 s, or at once when the server has exited, under the
recorder's 25 s start timeout and the Hub's 45 s open timeout; the control socket connects within
5 s. A video codec id other than H.264 fails the start with what it means (0: the device refused
capture, 1: the encoder could not be configured). Jar pushes are serialised per device, so two
servers starting together never push over each other. A control write that does not finish in
2 s ends the stream: a half-written message would corrupt every later one.
The same server runs audio-only sessions (`video=false audio=true audio_codec=raw`) for
`listen` steps; see `automation-runtime.md`. The browser stream itself carries no audio yet
(ADR-0017 decision 3).

Cleanup when the Node dies (checked on the Galaxy S9+, Android 10). The server ends once its
sockets close. A server still waiting for its first connection did not end when the process that
started it was killed (a shell parent in the test, not a Node), and adb kept a dead Node's forward
for as long as it was watched (30 s). So the `adb shell` runs as a `ProcessTree` (XEN-056); ending
the host's `adb shell` ended the server on the device. A guard shell, holding a pipe only the Node
can close, removes the forward when that pipe closes, so it also runs after a `kill -9`.
`adb track-devices` is a `ProcessTree` as well: orphans from Nodes killed a day earlier were still
running. SIGTERM was clean before and after. Audio-only sessions share the code but were not run on
a phone (they need Android 11+).

A guard killed with the Node (a service manager ending the whole group) leaves its forward. So the
Node writes each scrcpy forward it holds (`serial local remote`) to `<state>.scrcpy-forwards`, and
at start removes, in the background, those an earlier run left that adb still lists exactly; it
never removes one it did not write (another tool's scrcpy uses the same `scrcpy_<scid>` names).
Records it could not clear stay for the next start. Lease cleanup removes any scrcpy forward the
Node does not hold open (ADR-0013). Checked on the Galaxy S9+ (2026-12-05): a forward leaked by
killing the guard and the Node was removed at the next start, and a hand-made
`localabstract:scrcpy_deadbeef` forward was left alone.

## iOS (Built, macOS hosts)

| Aspect    | Design                                                                                                                                                                                                                                     |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Discovery | `idevice_id -l` every 3 s; `ideviceinfo` once per new device                                                                                                                                                                               |
| Capture   | `XenonCapture.app` (`native/ios-capture`): CoreMediaIO opt-in, `AVCaptureDevice` of the iPhone, `AVCaptureVideoDataOutput` scaled to ≤ 1280 long edge, VideoToolbox H.264 (keyframe ≤ 2 s / 120 frames)                                    |
| Launch    | `open -n -g -W XenonCapture.app --args serve --device-name <name> --connect 127.0.0.1:<port> --token <t>` — LaunchServices gives it its own camera permission                                                                              |
| Transport | localhost TCP to the Node, token line first, then codec meta and frames                                                                                                                                                                    |
| Input     | the input runner: `xcodebuild test-without-building` + `iproxy`, started per stream; touches collected into tap / touch-and-hold / swipe, sent on release; Home → `/wda/homescreen`, app switcher → `/wda/appSwitcher`, text → `/wda/type` |
| Measured  | 50–60 fps at 588×1280; swipe visible ~180 ms after the request; runner ready in ~10 s                                                                                                                                                      |

Hard-won rules:

- **Never poll `xcrun devicectl`** while capturing: macOS drops the capture device.
- **Do not call `ideviceinfo` during capture**: it blocks.
- **Pick the capture device in the capturing process**: it is briefly unavailable after another
  process enumerates it.
- Capture-device ↔ UDID mapping is by device name; iPhones on one Mac need unique names.
- Camera permission is tied to the helper's signature: an ad-hoc rebuild asks again. Signed with
  an Apple Development certificate (free teams have one), the permission survives rebuilds and
  upgrades (ADR-0022). A helper Xenon could ship ready-signed needs Developer ID, so a paid team.
- Stream start takes several seconds; the Hub allows 45 s.

Rotation (XEN-044, checked on the iPhone 17 Pro Max, iOS 27.2.1, 2026-11-24):

- When the screen turns, the capture helper's frames arrive letterboxed in the other orientation.
  It used to drop them all, so the stream froze on the last portrait frame. Now it starts a new
  encoder for the screen's own size the other way round. The codec meta still goes out once;
  the new size reaches the dashboard (which reconfigures its decoder on every config packet) and
  the Node (which reads it from the SPS) in the new config.
- The input runner's fast routes take portrait screen points whichever way the content is
  turned, and the runner cannot say which way a landscape phone is turned: `/orientation` and
  `/rotation` gave `LANDSCAPE` and 90° for both directions, which need opposite mappings. So
  landscape gestures go through the runner's session routes (`/session/:id/wda/tap`,
  `touchAndHold`, `dragfromtoforduration`), which XCTest resolves in the app's own coordinates;
  about 1.2 s a tap instead of milliseconds. Portrait keeps the fast routes.
- Verified: the stream follows portrait → landscape → portrait. Taps through the stream typed
  the expected digits in Calculator in portrait (fast routes) and, in one landscape direction,
  through the session routes. In the other direction the session route was not tried. Taps there
  worked through the fast routes with the opposite mapping, which is why that mapping cannot be
  chosen. Not verified: a landscape swipe's effect (Calculator ignores swipes), portrait
  upside-down (iPhone apps rarely allow it; it would be mapped as portrait), and a recording
  across a turn (it starts a new part, as on Android).

## Input authorisation

- Viewing needs `streams:view` in the device's organisation (cookie or API key; ADR-0011).
- A viewer connects with `session=<id>`; the Hub forwards its input only when the caller has
  `devices:control`, the session belongs to the caller's organisation (an engineer's own session) and
  holds the device's ownership lease (re-checked at most every 2 s), attaching the lease's fencing token.
- The Node applies input only when the token is the device's current lease token.
- Inputs from one viewer are handled in order.

## Planned

| Item                  | Notes                                                                                                                                              |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Recording             | Built (ADR-0018): on `xenon:record` the Node captures the session itself, writes MP4 without ffmpeg, uploads it as an artifact                     |
| Dashboard screenshots | Built (XEN-113): `device.screenshot`; the Node takes a PNG (Android `screencap`; iOS the open stream's input runner) and uploads it as an artifact |
| Quality controls      | per-viewer max size / bitrate through `stream.open` params                                                                                         |
| Live iOS drag         | held touches across several synthesized records                                                                                                    |
| WebRTC                | only when sub-150 ms control over the public internet or audio is required                                                                         |
| Multi-iPhone hosts    | measure several captures on one Mac; USB bandwidth limits                                                                                          |
