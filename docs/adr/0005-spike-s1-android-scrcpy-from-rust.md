# ADR-0005: Spike S1 result — Android video and control through scrcpy-server from Rust

Status: accepted, 2026-11-21 (USB replug recovery still to be tested)

## Question

Can a Rust process drive scrcpy-server's video and control sockets directly, deliver H.264 to a
browser, and inject input, at the phase 0 bar (30 FPS, under 150 ms)?

## Method

`spikes/android-scrcpy` (Tokio, about 400 lines). It pushes `scrcpy-server-2.7.jar`, starts it
with `tunnel_forward=true control=true max_size=1280 max_fps=60`, reads framed H.264 from the
video socket, and writes touch, key and text messages to the control socket. A WebSocket carries
frames to a WebCodecs viewer and input back. `--measure 15` swipes the Settings app
continuously and reports statistics. Host: this Mac, devices on USB.

## Measurements

|                                         | Pixel 9 Pro XL (Android 17) | Galaxy S9+ SM-G965F (Android 10) |
| --------------------------------------- | --------------------------- | -------------------------------- |
| Stream size                             | 576×1280                    | 624×1280                         |
| FPS average / worst second              | 59.3 / 57                   | 58.2 / 55                        |
| Frame interval p50 / p95                | 16.8 / 28.0 ms              | 16.8 / 20.7 ms                   |
| Input to next frame on host, p50 / max  | 89 / 96 ms (10 trials)      | 124 / 159 ms (6 trials)          |
| Time to first frame, including jar push | 0.74 s                      | 1.19 s                           |
| Bitrate while scrolling                 | 8.5 Mbps                    | 7.6 Mbps                         |
| CPU of the Rust process                 | 1.6 % of one core           | 1.7 % of one core                |

"Input to next frame" is the time from writing a touch-down to the control socket until the
next encoded frame reaches the host, starting from a still screen. It includes Android input
dispatch, rendering, encoding and USB transfer; it excludes browser decode and display. CPU
excludes the adb server, which carries the tunnelled bytes.

Browser path checked by hand on the Pixel: the viewer decoded the stream, a drag sent from the
page scrolled Settings on the phone, and the Home button returned to the launcher.

## Decision

The Rust Node drives scrcpy-server directly for Android video and input. `adb input` and
`adb exec-out screencap` are not used for live control or streaming.

## Findings to carry into the Node

- scrcpy only sends a keyframe at start and every 10 s, so the Node must cache the config packet
  and the current group of pictures to start late viewers. The spike does this.
- WebCodecs accepts the stream as Annex B with the SPS/PPS prepended to each keyframe; the codec
  string is read from the SPS.
- scrcpy 2.7 sends the frame size once. After a rotation the encoder restarts with a new config
  packet but no new size message, and touch coordinates must match the current size. The Node has
  to parse the SPS for the new dimensions. Not handled in the spike.
- The spike leaves its `adb forward` entry and the pushed jar behind. The Node must remove both
  on session end and on startup recovery.
- The Galaxy S9+ misses the 150 ms bar on the worst trial (159 ms). Treat 150 ms as a target for
  current devices, not a guarantee for old ones.

## Not tested

- Recovery after unplugging and replugging USB mid-stream.
- More than one device streaming at once from one host.
- Android 11 and later audio, multi-display and foldables.
