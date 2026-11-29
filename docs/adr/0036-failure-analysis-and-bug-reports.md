# ADR-0036: Failure categories, AI diagnosis and bug reports (XEN-137)

Status: accepted, 2026-11-28

Superseded in part by XEN-070 (2026-11-29): the legacy path and its AI providers are removed;
`Session` rows it wrote keep their old statuses.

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
  `network_capture_unsupported`, `network profile not applied` → **`SESSION_NOT_STARTED`**, a
  new id. The plugin's ids are a contract: added to, never renamed.

**When.** `SessionHistory.ended` tells `FailureAnalysis` after a failed end is committed, never
inside its transaction. The analysis flushes the timeline, reads the reason and the newest 5
failed commands (W3C error and message, as the timeline already keeps them), and writes the
category. It is queued, at most 4 at a time and 200 waiting, one per session.

**Exposed** on the session list and export (`failureCategory`, searchable), and at
`GET /xenon/api/v1/sessions/:id/failure` with the reason and the likely cause, readable like the
session's commands. The dashboard shows a short runbook per category.

### AI diagnosis (`FailureDiagnosis`)

**Off unless asked for.** Needs `XENON_AI_PROVIDER=anthropic` and `XENON_ANTHROPIC_API_KEY` (or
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
- the recording whole in full mode. A slice is not cut: the Hub has no ffmpeg, so the manifest
  names the recording and where the window is in it.

At most 512 MB of files (the rest named in `warnings`), 2 reports building at once, aborted when
the client goes away. A legacy session or another organisation's is 404. Each report is audited
(`session.bug_report`, the mode and whether it holds a network capture).

## Consequences

- With diagnosis on, failed sessions' reasons and command names leave the lab for Anthropic.
  It is off by default and its inputs are listed above.
- Not built: other AI providers on the v1 path, a per-organisation diagnosis switch, screenshots
  sent for diagnosis, re-running a diagnosis, cutting the recording, the category in webhook
  payloads, and the plugin's `/xenon/api/sessions/:id/bug-report` path.
