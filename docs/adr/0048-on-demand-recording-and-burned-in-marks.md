# ADR-0048: On-demand recording, and marks burned into a copy (XEN-187)

Status: accepted, 2026-11-29. Catalogue: STR-019, STR-010, DBG-002. Supersedes in part ADR-0037
("on-demand recording is not built", "not burned in") and ADR-0030 ("the recording tools refuse").
Related: ADR-0018 (session recording), ADR-0019 (capabilities), ADR-0026 (timeline), ADR-0036.

## Context

ADR-0037 attached marks, bookmarks and proof bundles to session recordings and left two things
out: starting a recording mid-session, and marks burned into the video. ADR-0030 served the
plugin's MCP recording tools only to refuse them.

**Decided by the owner, 2026-11-29**, reversing both:

1. A session, or an MCP agent holding a lease and running a session on it, may start and stop
   recording mid-session, not only with `xenon:record` at its start.
2. Marks and bookmarks may be burned into a copy of the video.

## Decision

### On-demand recording

**Protocol.** Two new optional Node commands (`docs/spec/node-protocol.md`):

- `recording.start {lease_id, owner_id, recording {max_size, max_bytes, max_seconds}}` answers
  `state: started` once the capture runs, or `already_recording` (nothing changes) while that
  lease is recorded. A capture that does not start within 25 s is refused `capture_failed`
  (amended 2026-12-01, see Verification);
- `recording.stop {lease_id}` answers `stopped` or `not_recording`.

Both carry the token of the device's current lease and never move it. The Hub sends them only to a
Node that lists them in `supported_commands`; otherwise it answers `409 unsupported`.

**Node** (`crates/xenon-node/src/recording.rs`). The existing recorder, with the same limits and
upload path, `media_started_at` included.

- The lease check is repeated under the recorder's own lock just before capture starts. A start
  that loses a race with `lease.end` is refused `lease_not_current` and never records the cleanup.
- Each take started mid-lease has its own segment (the starting command's id). The segment is in
  its spool file names, its upload `request_id` (`recording:{lease}:{segment}:{part}`) and its
  artifact name, so a second take of one lease never collides with the first. A recording asked
  for at the grant keeps the names older Nodes used.
- A stop finishes the take's parts and uploads them.
- `lease.end`, cleanup and a newer grant still stop any recording.

**Hub** (`recordings/RecordingControl.ts`), one service behind three surfaces:

- `POST /xenon/api/v1/sessions/:id/recording/start|stop`, with `devices:control`;
- `xenon: startRecording` / `xenon: stopRecording` on `/wd/hub`. These are Xenon's own scripts:
  the plugin had none. It recorded through its REST and MCP tools only.
- the MCP tools `xenon_start_recording` / `xenon_stop_recording` (`devices:control`).

Rules the service applies on every surface:

- **Who.** Always the real caller, on every surface, the scripts included: `devices:control`, and
  the session's creator or a role that acts on others' sessions, as for input. A key that may run
  sessions but not control devices cannot start one through `xenon: startRecording` either.
  Someone else's session is 403, another organisation's 404, and a hidden one 404 by team
  visibility.
- **How much.** `XENON_RECORDING_MAX_SECONDS` and `XENON_RECORDING_MAX_BYTES` hold per session,
  not per take. Each start asks the Node for what is left:
  - seconds: the takes this Hub started and stopped, each counted at most up to the seconds it was
    allowed;
  - bytes: the session's stored videos.

  Nothing left is `409 recording_limit_reached`. A session has at most 20 takes
  (`409 too_many_takes`, the one asked for at its start included) and one start every 5 s
  (`429 too_soon`); a start while a take runs costs nothing.

  The seconds and takes are kept in the Hub process. After a restart, a session recorded at its
  start counts as one take running since then. Bytes of a take not yet uploaded are not counted;
  its seconds are.

- **When.** Only while the session holds its device (`409 lease_not_held`). A stop after the end
  answers `not_recording`, since the end stopped it.
- **Storage.** No artifact storage is `501 storage_not_configured`.
- **Recorded.** A successful start marks the session recorded (`Session.videoRecordingEnabled`,
  `session_requests.recording = 'on'`), so the player and the "recorded" filter show it.
- **Trail.** Each start and stop is audited (`session.recording_start`, `session.recording_stop`,
  with `via`), naming the caller (an admin acting on someone's session is the admin). It is also
  noted on the Appium session's timeline through that session's own
  cursor; a script writes its own entry with its command's correlation.

**MCP mapping.** The plugin's shapes are kept: `udids` in and `{groupId}` out for start, `groupId`
in and `{proofBundleUrl}` out for stop. Here a recording belongs to a session (ADR-0037), so:

- each udid names the caller's own session running on that phone, compared with the session's
  creator (`no_session` if none, or if it is someone else's, an admin's caller included: the tool
  names phones, and an agent must not start recording another person's run by naming one);
- every phone is resolved before any recording starts;
- `groupId` is those session ids joined by commas;
- stop holds every session of the group to the same rule (`no_session` for one the caller did
  not create, an admin included) and checks them all before any stops; the REST route keeps
  its rule that a role acting on others' sessions may stop theirs;
- `proofBundleUrl` is the first session's `POST …/proof-bundle`, with each session's in
  `sessions`.

### Burned-in marks

`GET /xenon/api/v1/sessions/:id/recording/burned?part=N` (`artifacts:read`, team visibility)
answers an MP4 copy of one part, with the marks showing at each moment and each bookmark's label
(for 4 s) drawn on. The stored part is never changed. Audited: `session.recording_burn`.

**How it is drawn** (`recordings/BurnIn.ts`):

- The Hub copies the part through the artifact store into a private temporary directory (0700).
- It cuts the part's time at every change of what shows. For each moment it renders a transparent
  PNG the picture's size: SVG through sharp, drawn as the dashboard player draws it.
- ffmpeg overlays that PNG sequence (a concat list) on the video and encodes H.264.
- Every frame of the part keeps its moment, and the copy ends where the part does (amended
  2026-12-01, see Verification):
  - the part's end is read from its packets (a `framecrc` copy, nothing decoded);
  - the encode uses the input's time base (`-enc_time_base`, spelled `demux` or `-1` by ffmpeg
    version, found at the probe), with no B-frames, `-fps_mode passthrough`, and a `trim` at the
    part's end;
  - a stream copy then sets the last frame's length, so it lasts until the part's end.

**ffmpeg is optional.** It is found through `XENON_FFMPEG` (an absolute path), else on PATH. The
Hub probes it at first use for `overlay`, `scale`, the `concat` demuxer, the PNG decoder and an
H.264 encoder (libx264, VideoToolbox or OpenH264). Missing any of these, the route answers
`501 burn_in_unavailable`. Only a usable ffmpeg is kept; a failed probe is tried again after a
minute.

The overlay is drawn by the Hub, not by ffmpeg's `ass` or `drawtext`, for two reasons:

- the Homebrew ffmpeg on the lab Mac has neither libass nor freetype;
- no mark text ever reaches an ffmpeg argument or filter string.

**Safety.**

- ffmpeg runs from an argument array, never a shell, in the temporary directory, on file names the
  Hub chose (`in.mp4`, `overlays.txt`, `oN.png`, `out.mp4`).
- Every text drawn is XML-escaped with control characters dropped. Colours pass only as checked
  `#RRGGBB`.
- The stored part is read as MP4 only (`-f mov`) and from the local file only
  (`-protocol_whitelist file`); the overlay list only as the Hub's own concat list
  (`-f concat -safe 1`). ffmpeg otherwise picks a demuxer from the content: an HLS playlist or
  concat list stored as a video would make it fetch URLs or read other files.
- Limits:
  - one deadline of 15 minutes for the whole burn: copying in, drawing and ffmpeg
    (`504 burn_in_timeout`);
  - 4 GiB in and out (`-fs`); a copy that reaches the limit is `413 too_large`, never a cut-short
    200;
  - pictures of at most 4096 pixels a side (`422 picture_too_large`);
  - 3000 moments;
  - two burns at once (`429 busy`).
- The copy-in and ffmpeg stop when the client goes away, a client gone before ffmpeg starts
  included.
- The output is written to a file first, so a failure answers a status before the first byte. The
  directory is removed afterwards, and at start the Hub removes `xenon-burn-*` directories older
  than a burn may take (left by a Hub that stopped mid-burn).

**Docker.** The Hub image installs Debian's `ffmpeg` (libx264, overlay, concat) and
`fonts-dejavu-core` for the labels; its `xenon` user has a home directory, so fontconfig keeps a
cache. CI's Docker job runs `docker/check-hub-burn-in.cjs` in the Hub image of every PR that changes
the Hub or its image: the image's
ffmpeg burns a red rectangle and a bookmark label into a clip it makes, through the Hub's compiled
`burn`, and the check reads both back from the copy's pixels.

### Dashboard

- A running session's evidence panel has Start recording and Stop recording for who holds
  `devices:control`. The Hub decides whether that person may act on the session.
- The recording player has "Download with marks" for the part on screen.

## Consequences

- A session may have several takes, each with its own parts, placed on the Hub's clock by their
  first frames. Marks, bookmarks, the player and proof bundles take them like any part.
- Burning is CPU work on the Hub, bounded to two at once.
- Not built:
  - recording a phone outside any session (the plugin's recording groups);
  - a composite of several phones in one video;
  - burning a whole session's parts into one file (one part per request).
- The Hub image's Debian bookworm ffmpeg 5.1 (libx264, the `-1` spelling) burns a mark and a
  label (2026-12-01, below); it has not burned a part recorded by a phone.

### Limit on a real iPhone (2026-12-04)

Starting or stopping an iPhone's capture re-enumerates the phone on usbmuxd (ADR-0006), which can
cut the running session's WebDriverAgent and Appium connections; the Node cannot hold connections
that are already open. Since 2026-12-04 the Node holds a capture for the whole of every real-iPhone
lease (ADR-0006, "A capture held for the lease"), so a mid-lease `recording.start` or
`recording.stop` opens or closes a second capture, which changes nothing; verified on the iPhone
with a session running. The Node still logs a warning when one happens with no held capture (the
helper could not open it, or `XENON_IOS_HOLD_CAPTURE=0`).

## Verification on real devices (2026-12-01)

The devices were a Galaxy S9 (SM-G965F, Android 10) and an iPhone (iPhone18,2, iOS 27.2.1), both
in Settings. The run went through `/wd/hub` with a real Hub, Node, MinIO and Homebrew ffmpeg 9.0.2
(libx264). Each phone recorded three takes in one session:

- one by `xenon: startRecording` / `stopRecording`;
- two by the REST routes, the first about 1 s long.

Marks, a text mark and a bookmark were added during the first take.

**What held from the start:**

- The answers: `started`, `already_recording`, `stopped`, `not_recording`, and `429 too_soon`
  for a start within 5 s.
- Android stored three parts with exact start times and segment names.
- Marks, escaped text and the bookmark label were drawn where they were placed.

**What the run found, and the fixes:**

- **iPhone takes were lost.** The iPhone's capture takes 3.6 to 5.3 s to come up, and
  `recording.start` answered `started` at once. A stop during that time ended the take with
  nothing in it, while every answer said it had recorded: two of three takes were missing.
  - Fix: `recording.start` now answers once the capture runs, holding the device's start lock,
    so a stop waits for it. A first iPhone start now takes about 6.5 s; Android about 0.8 s.
  - Afterwards all three iPhone takes were stored, a 1 s take included.
- **Burned copies had the wrong length.** A phone writes a frame only when the screen changes,
  so a take ending on a still screen holds its last frame.
  - The copy of a 4.29 s part was 1.1 s long. B-frames left the held frame's length with no
    packet to carry it, and a frame-rate time base rounded every moment to 0.1 s.
  - Keeping the input's time base then showed a second fault: marks that change after the part's
    last frame (they are clipped to the next part's start) made ffmpeg add frames past its end,
    so a 0.3 s part became 13 s.
  - A label going away inside a held last frame gave the frame ffmpeg added there the whole hold,
    0.115 s past the part.
  - After the fixes, nine real parts (six Android, three iPhone) burn with every frame at its
    moment and the same end to the millisecond.

**The Hub image (2026-12-01).** Built from `docker/hub.Dockerfile` (Debian 12, ffmpeg
5.1.9-0+deb12u1) and run as the image's user: the probe found libx264 and the `-1` spelling, and a
720×1280 Baseline clip came back with the rectangle (red 0 before the mark, 253 after) and the
label's letters (1135 white pixels; with the fonts removed, 176 from empty glyph boxes, and the
check fails). Two image faults turned up:

- The build failed on a working checkout: with no ignore file the build context carried the
  checkout's `node_modules`, and `COPY packages/hub/` put its links over the modules installed in
  the image (a stale sharp 0.34 there, whose 0.35 types the build needed). CI builds from a clean
  checkout, so only local builds and `docker/smoke-test.sh` failed. `docker/hub.Dockerfile.dockerignore`
  now sends the manifests and the two packages only.
- The `xenon` user had no home, so fontconfig had nowhere for its cache and logged an error on
  every label drawn.

**Still not verified:**

- Debian's ffmpeg on a part a phone recorded (the cut tests' `xenon-gops.mp4` has the Node's
  layout but no decodable pictures);
- VideoToolbox or OpenH264 on a real part (VideoToolbox was tried on one: exact after the stream
  copy);
- the dashboard's buttons;
- the MCP recording tools on a device.
