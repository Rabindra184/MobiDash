# ADR-0037: Recording marks, bookmarks, proof bundles and side-by-side (XEN-187)

Status: accepted, 2026-11-27

Superseded in part by ADR-0048 (2026-11-29): recording can be started and stopped mid-session,
and marks can be burned into a copy of a part. The rest stands.

## Context

The Xenon plugin lets people draw marks on screens while recording, keeps bookmarks, builds a proof
bundle ZIP, and plays several phones' recordings side by side (STR-019, MLT-010). There, all of it
hangs off recording groups started on demand from the dashboard or MCP. Here a recording is made
for an Appium session that asks for one (`xenon:record`, ADR-0018), by its Node.

**Decided with the user, 2026-11-27:** marks, bookmarks, bundles and side-by-side attach to
sessions; side-by-side is a session group's recordings (ADR-0022). On-demand recording is not
built.

Two facts the design rests on:

- A recording part's own clock starts at its first frame. The Hub did not know when that was, so
  nothing could be placed in it.
- The Hub has no ffmpeg (ADR-0018).

## Decision

### One clock

Everything is placed on the **Hub's clock**: the command timeline already is.

- The Node notes its own clock at each part's first frame and keeps it in the spool description (an
  older description has none). `artifact.upload_request` gains optional `media_started_at` and
  `sent_at`, stamped at every attempt, since uploads retry for a day and across restarts.
- The Hub stores `artifacts.media_started_at` = `media_started_at + (now − sent_at)`, only when the
  result is in the past and under two days old.
- A part without it (an older Node) is placed at the session's start and marked `approximate`.

A moment's place in a recording is the latest part that started at or before it, and the offset
into that part.

### Marks and bookmarks (`recordings/RecordingMarks.ts`)

**Marks** (`recording_marks`):

- a shape (`rect`, `circle`, `arrow`, `freehand`, `text`) over the picture, in coordinates from 0
  to 1 (sizes and arrow deltas from −1 to 1);
- at most 2000 points;
- colour `#RRGGBB`, text up to 200 characters on one line;
- shown from `at` until `endAt`. `POST …/marks/clear {at}` ends every mark showing then; repeating
  it changes nothing.

**Bookmarks** (`recording_bookmarks`): a label up to 120 characters and a note up to 1000, one line
each, `source` `test` or `user`.

- Tests add them with **`xenon: bookmark`** (`{ label, note? }` or the label alone), new here: the
  plugin has no way to create one. It is stamped with the Hub's time when the command arrived,
  also written on the timeline as a step, and never fails a test.
- People add them from the player.

**Rules:**

- At most 2000 marks and 1000 bookmarks per session.
- A time must fall within the session, give or take a minute.
- Reading needs `artifacts:read` (as watching the recording does). Writing also needs
  `sessions:create`.
- Removing one is for its author, or a role that acts on others' sessions; it is audited
  (`session.mark_remove`, `session.bookmark_remove`).
- Another organisation's session is 404.

**Routes** (`/xenon/api/v1`):

- `GET sessions/:id/recording`: parts with their start, size and SHA-256, marks, bookmarks, and
  the group and role;
- `POST sessions/:id/marks`, `POST sessions/:id/marks/clear`, `DELETE sessions/:id/marks/:id`;
- `POST sessions/:id/bookmarks`, `DELETE sessions/:id/bookmarks/:id`;
- `GET session-groups/:id/recordings`: every member's.

### Proof bundle (`recordings/ProofBundleService.ts`)

`POST sessions/:id/proof-bundle` and `POST session-groups/:id/proof-bundle` (`artifacts:read`)
stream a ZIP:

- `manifest.json`: the sessions, each part's file, start, `approximate` and SHA-256 (as the Hub
  verified it at upload), and warnings;
- `README.md`, with bookmarks as `part N @ s`;
- per session: `recording/partN.mp4` (as recorded, stored uncompressed), `marks.json`,
  `bookmarks.json` and `timeline.json`, every entry with its `part` and `offsetMs`.

**Not burned in.** Marks are data, drawn by a player. With no ffmpeg on the Hub, burning them in
is not built.

**Limits.** At most 8 GiB of video (the rest named in `warnings`), 16 sessions, 2 bundles at
once. Each is audited (`session.proof_bundle`).

**The ZIP writer** (`artifacts/zipStream.ts`, shared with bug reports, ADR-0036):

- opens each stored file only when the archive reaches it;
- breaks the download on a failure rather than ending a ZIP short;
- takes its slot while it streams.

### Dashboard

The session's recording player draws the marks showing at the current moment over the picture,
and takes new ones by dragging (box, circle, arrow). It also lists bookmarks (click to seek, across
parts), adds them, clears marks, and downloads the proof bundle.

**Side by side.** For a session in a group, the player can show every member at once:

- one clock drives every phone's video, each tile showing the part that covers the moment
  (re-seeked when it drifts more than 250 ms while playing);
- marks are drawn on each tile;
- one list of bookmarks, steps, verdicts and failed commands from all members seeks them all.

## Consequences

- Alignment is by clock only. A part's start is the Node's clock at its first frame, corrected by
  one request's transit time (well under a second on a lab network). There is no content-based sync.
- Not built:
  - on-demand recording and live marks while recording;
  - marks burned into video;
  - a server composite video;
  - editing a mark (remove and draw again);
  - `freehand` and `text` drawing in the dashboard (the API takes them);
  - marks through MCP. A bookmark can be added there since `xenon_execute_script` runs
    `xenon: bookmark` (ADR-0030).
