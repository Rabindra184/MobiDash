# ADR-0036: Failure categories, AI diagnosis and bug reports (XEN-137)

Status: accepted, 2026-11-28

Superseded in part by XEN-070 (2026-11-29): the legacy path and its AI providers are removed;
`Session` rows it wrote keep their old statuses. Its provider choice and tenancy are superseded by
ADR-0043 (marked below). Amended 2026-11-29: a slice cuts the recording ("Cutting the recording").
Amended 2026-12-06: the library-app end reasons of ADR-0060 are the Hub's own.

## Context

The Xenon plugin files every failed session under a category with a runbook (DBG-016), asks an AI
provider for a likely cause (DBG-022), and builds a bug report ZIP of a session (DBG-019). The v1
path had none of these. The `Session` table already has `failure_category` and `ai_analysis`,
which only the legacy path wrote; its analyser is not triggered for v1 sessions.

## Decision

### Categories (`failures/failureCategories.ts`, `FailureAnalysis`)

**The plugin's rules, ported unchanged** (2.39), with its test of quoted driver texts. Read
first, and matched whole, are the reasons the Hub itself ends a failed session with:

- `hub shutting down` → `HUB_RESTART`;
- `device connection lost`, `lease lost` → `SESSION_LOST`;
- `lease expired` → `TIMEOUT` (the client stopped sending commands);
- `appium_start_failed`, `appium_session_failed`, `network_tunnel_unsupported`,
  `network_capture_unsupported`, `network profile not applied`, `no_device`, `library_app_failed`
  (the Node's fetch or checks refused the build) and `library_app_unavailable` (the Hub refused it
  after the grant, ADR-0060) → **`SESSION_NOT_STARTED`**, a
  new id. The plugin's ids are a contract: added to, never renamed.

**When.** `SessionHistory.ended` tells `FailureAnalysis` after a failed end is committed, never
inside its transaction. The analysis flushes the timeline, reads the reason and the newest 5
failed commands (W3C error and message, as the timeline already keeps them), and writes the
category. It is queued, at most 4 at a time and 200 waiting, one per session.

**Exposed** on the session list and export (`failureCategory`, searchable), and at
`GET /xenon/api/v1/sessions/:id/failure` with the reason and the likely cause, readable like the
session's commands. The dashboard shows a short runbook per category.

### AI diagnosis (`FailureDiagnosis`)

_Superseded by ADR-0043: each organisation chooses its provider (Anthropic, OpenAI or
compatible, Gemini, Ollama) and whether failures are diagnosed; the environment below is the
Hub's default._ **Off unless asked for.** Needs `XENON_AI_PROVIDER=anthropic` and `XENON_ANTHROPIC_API_KEY` (or
`ANTHROPIC_API_KEY`). A key alone never turns it on: a key exported for something else must not
start sending lab data out. Another provider is refused at start; the legacy path's providers are
unchanged.

**What is sent**, after redaction:

- the platform, the end reason and its category;
- the last 10 timeline entries: kind, name, locator, HTTP status, W3C error and message.

Never a command body, typed text, a screenshot, a page source, a device log or capabilities.
Redacted first: emails, phone numbers, card numbers (Luhn), JWTs, bearer and basic credentials,
secret-named `key=value` pairs, and the lab's own `xk_`, `xne_` and `xwd1.` credentials.

**The call.** The official SDK (`@anthropic-ai/sdk` 1.8), model `claude-opus-5-5` unless
`XENON_AI_MODEL` says otherwise, effort `low`, server-side refusal fallbacks (`fallbacks:
"default"`), 60 s timeout, 2 retries. After 5 failed calls in a row nothing is sent for 60 s. A
declined request stores nothing.

**Stored** as plain text (at most 2000 characters) in `ai_analysis`, and shown as plain text: it
quotes the test's own reason and locators. Every send is audited (`session.ai_diagnosis`, system
actor, the model and the prompt's length; never the prompt).

_Superseded by ADR-0043, which gives each organisation its own provider, key and switch._
**Tenancy.** One provider key serves every organisation on the Hub. There is no per-organisation
switch yet; an operator who must keep one organisation's data in the lab leaves it off.

### Bug report (`BugReportService`)

`POST /xenon/api/v1/sessions/:id/bug-report?mode=full|slice&windowSec=5..600` (60) needs
`artifacts:read`. It answers a ZIP, streamed:

- `manifest.json`: the plugin's (`schemaVersion 1.0`): window, session, device, failure
  (reason and category), `lastCommand` from the timeline (the plugin's was a placeholder),
  artifacts and warnings. **No capabilities**, which exports never carry;
- `README.md`: the same in prose, with the likely cause;
- `commands.json` and `commands.txt`: the timeline entries in the window;
- `screenshots/`: the session's screenshots, all in full mode, in the window (plus 30 s, for a
  failure screenshot uploaded after the end) in a slice;
- `device-log/`, `network/` (the HAR: only with `devices:control`, otherwise left out with a
  warning, through `hiddenKindsFor`, the one place that rule is applied), `metrics.json`,
  `ai-summary.txt`;
- `recording/partN.mp4`: every part of the recording, numbered in clock order (as in proof
  bundles, ADR-0037), whole in full mode; in a slice, each part the window touches, cut to it
  (below). `artifacts.recording` keeps `artifactId` and `windowOffsetSec`, measured from the
  first frame of the part the window starts in (ADR-0037's clock, not the session's start), and
  lists the parts (`parts[]`: source id and SHA-256, file, the part's start, whether it was cut,
  where the cut starts, its lead-in and duration).

At most 512 MB of files (the rest named in `warnings`), 2 reports building at once, aborted when
the client goes away. A legacy session or another organisation's is 404. Each report is audited
(`session.bug_report`, the mode, whether it holds a network capture and whether it holds a cut
recording, `recordingCut`).

### Cutting the recording (amendment, 2026-11-29)

A slice carries the recording cut to its window, cut **in the Hub, in TypeScript, without
ffmpeg** (`recordings/mp4Cut.ts`). Shipping ffmpeg in the Hub image for one feature, or decoding
untrusted video in the Hub's process, was not worth it: the Node's writer (`mp4.rs`) always makes
the same simple file, so a cut is an index rewrite.

- **The layout is fixed and checked.** ftyp, moov, one mdat; one `avc1` track, version-0 boxes,
  32-bit chunk offsets, no `ctts` (no B-frames) and no `edts`, samples back to back in the mdat.
  The file comes from a Node, so it is parsed strictly: a second track, `co64`, `ctts`, `edts`,
  another codec or several sample descriptions, version-1 boxes, a moov over 16 MiB, tables that
  run past their box, offsets outside the object, samples that are not contiguous or a first
  frame that is not a keyframe are refused with a reason.
- **Keyframe-aligned.** The cut starts at the last keyframe at or before the window, so its first
  frame decodes, and stops at the first frame at or after the window's end. There is no edit
  list hiding the lead-in: the manifest says where the cut really starts (`cutStartedAt`) and
  how much comes before the window (`leadInSec`).
- **A new index over the same bytes.** ftyp and the sample description are copied; `stts`,
  `stss` and `stsz` are trimmed and renumbered, `stsc` becomes one chunk and `stco` one offset,
  and the movie, track and media durations are recomputed. Nothing is decoded or re-encoded.
- **Read by ranges.** The index is read with at most two ranged GETs (the first 64 KiB, then
  exactly ftyp + moov when larger), and the cut's samples with one ranged GET streamed into the
  ZIP after the new index, stored, not deflated. The whole object is never fetched, and the cut's
  size is known before the response starts, so the 512 MB budget stays exact.
- **Never fails a report.** A part that cannot be read or cut is named in the manifest, not
  included, with a warning naming the artifact and how far into it the window starts; a store
  error's text goes to the Hub's log, not the report. A part whose Node did not say when it
  started (`approximate`) is still cut, with a warning that the cut may be off; when its guessed
  start puts it before the window, it is named uncut rather than dropped. When the recording
  ended before the window, the manifest says so. At most 16 parts are cut per report, the last
  16 (nearest the failure; earlier ones are named uncut), and at most 64 MiB of rebuilt indexes
  (a part past that is named uncut). A report takes one of the two slots before it reads any
  index, so preparing one is bounded like streaming it.
- **Only the one path.** Only moov → trak → mdia → minf → stbl is descended, read or rebuilt; a
  container or sample table anywhere else is refused, so a file cannot make the Hub recurse.
- **Simulator recordings are not cut.** `simctl io recordVideo` (ADR-0039) writes the mdat before
  the moov; such a part is refused with that reason and named uncut. A cut over 4 GiB (past
  32-bit offsets) is refused the same way.

## Consequences

- With diagnosis on, failed sessions' reasons and command names leave the lab for Anthropic.
  It is off by default and its inputs are listed above.
- A cut starts at a keyframe, up to one GOP before the window; a player shows that lead-in.
- Not built: screenshots sent for diagnosis, re-running a diagnosis, the category in webhook
  payloads, and the plugin's `/xenon/api/sessions/:id/bug-report` path. (Other providers and a
  per-organisation switch came with ADR-0043.)
