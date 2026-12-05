# ADR-0018: Session recording on the Node

Status: accepted, 2026-11-22

## Context

A session leaves no video (STR-010, DBG-002). The pieces exist: Nodes capture H.264 for live
viewers, and artifact storage takes a file from a Node and links it to a session (ADR-0012). What
is missing is something that captures for the length of a session and turns the result into a file.

Facts this design rests on:

- A stream exists only while someone is viewing. It belongs to a device, not to a session, and
  nothing at a lease's start or end touches it (`StreamRelay`, `stream.rs`).
- The media channel carries Annex B access units with flags and a microsecond pts; parameter sets
  arrive as their own packet. No audio. Android (scrcpy) sends a frame only when the screen changes
  and does not rebase its pts; iOS sends a steady 60 fps with pts from the first frame.
- Nothing in the v1 path, CI or the Node installer has ffmpeg.
- The Node hears `lease.grant` (with the session id as `owner_id`), sometimes `lease.end` (best
  effort), and `device.cleanup` when the lease is gone. It does not hear renewals. An unknown
  `lease.grant` parameter is ignored by an older Node.
- A presigned upload signs the exact size and SHA-256, so the file must be complete before the
  upload is requested. The Node does not know the Hub's size limit.
- Measured on a Pixel 9 Pro XL (Android 17) and an iPhone18,2 (iOS 27.2.1): a second capture of a
  phone that is already being viewed starts and runs beside the first, both at full rate.

## Decision

### Opt-in, per session

A session is recorded only when its capabilities carry `"xenon:record": true`. There is no
retention yet (XEN-067), so nothing is stored unasked. The Hub asks the Node to record when all of
these hold: the session asked, artifact storage is configured, and the session's Node advertises
`session.recording`. Otherwise the session starts unrecorded and its answer says why
(`recording: { "state": "unavailable", "reason": … }`); asking for a recording never fails a session.

### Protocol v1, additive

- `node.hello.supported_commands` may list `session.recording`. It names a capability, not a
  command type.
- `lease.grant` params gain optional `recording: { max_size, max_bytes, max_seconds }`. Present
  means "record this lease". `max_bytes` and `max_seconds` are the Hub's limits
  (`XENON_RECORDING_MAX_BYTES`, default 1 GiB, never above the artifact limit or 3.5 GiB;
  `XENON_RECORDING_MAX_SECONDS`, default 3600); `max_size` is the longer side in pixels
  (`XENON_RECORDING_MAX_SIZE`, default 1280). Added later, `bit_rate` is an Android recording's
  encoder rate in bits per second (`XENON_RECORDING_BIT_RATE`, default 2 000 000, 250 000 to
  20 000 000; a Node given none uses 2 000 000).
- No new message for the result. The Node uploads the file as an artifact of kind `video`,
  content type `video/mp4`, with the session id, through the existing `artifact.upload_request`.

### The Node records with its own capture

The recorder starts its own capture of the device (a second scrcpy server, or a second capture
helper; the scrcpy one opens a control socket it never writes to, since `scrcpy::start` is
shared with live view), independent of any viewer stream. Viewers come and go without
touching the recording, and the recorder needs nothing from `StreamRelay`.

It writes samples to a spool directory of its own beside the Node state (`<state>.recordings/`) as they
arrive, and keeps the sample table in memory.

### When a recording stops

| What happens                                         | Recorder                                                               |
| ---------------------------------------------------- | ---------------------------------------------------------------------- |
| `lease.end` for the recorded lease                   | stops capture, finalises, uploads                                      |
| `device.cleanup` (expiry: no `lease.end` was sent)   | stops capture **before** the cleaner touches the device, then as above |
| a newer `lease.grant` for the device                 | stops the older recording before the grant is answered                 |
| grant failed or abandoned (nothing reaches the Node) | stops at `max_seconds`; the file is uploaded like any other            |
| `max_seconds` or `max_bytes` reached                 | stops; the file ends there                                             |
| device unplugged, capture ends by itself             | finalises what it has, uploads                                         |
| Hub connection lost                                  | keeps recording; the upload waits for the connection                   |
| Node told to stop (SIGTERM)                          | stops capture, finalises; uploaded at the next start                   |
| Node crashes                                         | the recording in progress is lost                                      |

Two rules matter more than the rest:

- **Capture ends before cleanup acts and before the next grant is answered.** A recording never
  shows the device being wiped or the next session.
- **Finalising and uploading run outside the cleanup command and the device lock.** A slow or
  failed upload cannot quarantine a device, delay the next session or fail the one that ended.

Finished files stay in the spool until uploaded. The Node retries at each connection and gives up on
a file after 24 hours or when the Hub answers that it will never take it (`unknown_session`,
`too_large`, `invalid_request`).

### The file

A plain MP4 written by the Node itself (`mp4.rs`), no ffmpeg: one H.264 track, `ftyp` + `moov` +
`mdat` in that order so a browser can start playing before the whole file has arrived.

- Access units are converted from Annex B to length-prefixed NAL units; the first parameter sets
  become the `avcC` record.
- Time starts at the first frame. Each sample lasts until the next one; the last sample lasts until
  the recording stopped, so a session that ends on a still screen keeps its real length.
- A parameter-set change (the device rotated) ends the current file and starts another. A session
  can therefore have several recordings, named `…-part2.mp4` and so on. Fixing rotation in the live
  stream stays with STR-007.
- A recording with no frames is not uploaded.

### Hub and dashboard

- `LeasedSessionService` decides, adds `recording` to the grant and records the outcome in the
  session's history row (`videoRecordingEnabled`).
- `GET /xenon/api/v1/sessions` lists the organisation's sessions, so the dashboard's session list
  no longer needs `legacy:access`. Recordings are found through the existing artifact list
  (`?sessionId=…&kind=video`) and played from the signed download URL; the player asks for a new URL
  when the old one has expired.

## Consequences

- Recording doubles the encoding work on a device that is also being viewed.
- A recording shows everything on the screen, passwords and personal data included. It is as
  sensitive as the session itself: organisation-scoped, `artifacts:read` to watch, no share links.
- Recordings accumulate until retention exists (XEN-067). Opt-in keeps that bounded by intent.
- An hour of iOS capture at about 6 Mbps is roughly 2.7 GB, above the default 1 GiB limit; such a
  recording stops early. Lowering the recorder's bitrate is a follow-up.
- Android capture ran at scrcpy's default bitrate (8 Mbps): 30 s of scrolling at 576×1280 was
  38 MB, so a busy session reached the default 1 GiB limit in under 15 minutes. The recorder's own
  scrcpy server now runs at `bit_rate` (2 Mbps by default), so an hour of a busy screen fits;
  live viewing keeps scrcpy's default. iOS is unchanged: a recording joins the lease's held
  capture, whose encoder (6 Mbps) it does not own.
- Since ADR-0019 a device whose Node cannot record it (an iPhone on a Node without
  `XENON_IOS_CAPTURE_APP`) is answered `unavailable` with reason `device_unsupported`.
- A lease the Hub gave up on, but the Node applied, is recorded until `max_seconds` and uploaded:
  its lease row exists, so the Hub accepts the file, for a session that never ran.
- No audio (STR-013).

## Not in this change

- Recording Appium (`/wd/hub`) sessions by a W3C capability other than `xenon:record`.
- Several phones side by side (MLT-010), annotations, the execution timeline (XEN-123).
- Resuming a recording after a Node crash.

## Real-device run (2026-11-22)

Scratch Hub, Postgres and MinIO on one Mac; every app on the phones kept by cleanup.

- Pixel 9 Pro XL (Android 17), explicit end: a 14 s session gave a 13.7 s, 576×1280 High-profile
  file of 77 frames that ffmpeg decodes without error; uploaded and listed under the session.
- iPhone18,2 (iOS 27.2.1), explicit end: 9.2 s, 588×1280, 474 frames, decodes cleanly.
- Samsung SM-G965F (Android 10), lease expiry with no `lease.end`: the recording stopped at
  `device.cleanup`, before the cleaner ran; 9.0 s, 624×1280, 448 frames.
- A second capture of a phone that is being viewed runs beside the viewer's (Pixel and iPhone).
- Dashboard, Chromium: the player plays and seeks a 43 s recording straight from the signed URL;
  with a 20 s link lifetime, a seek after expiry fetched a new link and kept its position.

## Android recordings were empty from 2026-11-22 to 2026-11-25

Found and fixed in XEN-123 (ADR-0026). XEN-167 moved the Node to scrcpy-server 5.0.1 the same
afternoon this recorder landed. 5.0.1 puts the packet flags one bit lower (session 63, config 62,
keyframe 61). The live stream switched to the new reader (`scrcpy::read_packet`); the recorder
kept `scrcpy::read_frame`, which reads the iOS capture helper's scrcpy 2.x layout.

On Android every parameter-set packet therefore looked like an ordinary picture, no file was ever
opened, and each recording ended with `parts=0`: nothing was uploaded and nothing was logged as an
error. The runs above predate the change.

`record_stream` now takes the source's framing (`Layout::Scrcpy5` for Android,
`Layout::CaptureHelper` for iOS). A test feeds the same 5.0.1 bytes through both readers. On the
Galaxy S9+ a 14 s recorded `/wd/hub` session then gave one 622×1280 H.264 file of 139 frames,
13.7 s, which ffmpeg decodes and the dashboard plays.

## A real iPhone's capture re-enumerates it (2026-12-04)

A lease granted with `recording` launches the iPhone's capture at the grant without waiting for it
(the grant is answered at once), and the capture's first frame comes 3.6 to 6.5 s later. The Hub's
`automation.start` arrives in between, so WebDriverAgent was started just before the capture's
re-enumeration (ADR-0006) cut its connection: in the failing run the grant was at 26.3 s, Appium was
ready at 28.8 s, WebDriverAgent at 30.9 s, the phone dropped at 31.9 s and the first frame came at
32.9 s. The end of the capture re-enumerates it twice more, up to 9.5 s later, into the next lease's
session start.

The recorder now holds the iPhone's re-enumeration gate (`ios_usb.rs`) from the grant until the
phone has settled after the capture came up, so the session's WebDriverAgent starts only after it,
and from the end of the capture until the phone has settled again, which cleanup and the next lease
wait for. The hold is taken in the capture's own task, not in `stop`, because a capture that ends
at a limit or on its own re-enumerates the phone too; it is taken before `stop` returns, and the wait
itself runs on a task of its own, so `stop` and the answer to a mid-lease `recording.start` are not
delayed by it. A recorded iPhone session therefore starts up to about 8 s later, and its cleanup
begins up to 15 s after the lease ends.

## Not verified

- Rotation during a recording (several parts) on a real device; covered by a unit test only.
- Reaching `max_bytes` or `max_seconds` on a real device; unit tests only.
- A failed upload, the retry at the next connection and the 24-hour drop.
- A Node stopped (SIGTERM) or killed while recording.
- Stopping before a newer grant is answered, a `lease.end` for another lease leaving the
  recording alone, and a Hub disconnect during a recording: by reading the code only.
- The iPhone and lease-expiry runs were made before the frame loop was moved into its own
  function; only the Pixel run was repeated afterwards.
- Playback in Safari and Firefox.
- A recording that starts while a viewer stream is open on the Samsung (Android 10).
- The re-enumeration gate on a real iPhone: built from the Node and usbmuxd logs of the failing
  acceptance runs and tested against a fake usbmuxd; it takes effect on the device only once the
  Node is reinstalled from a build that has it.
