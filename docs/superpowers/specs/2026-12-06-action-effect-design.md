# Action effect: did the tap or typing change the screen?

Design, 2026-12-06. Size: a project (Hub, schema, dashboard, OpenAPI; no protocol or Node change).
Written against `rb/device-rotation`.

## Intent

A flaky Appium test usually fails several steps after the thing that went wrong. A tap landed on
a button that was covered, not yet wired up or already disabled, Appium answered 200, and the test
carried on until a later find failed. Today the timeline shows every one of those commands as a
success, so the person reading it has to guess which tap did nothing.

With action effect on, the Hub looks at the screen before and after each action and writes on that
command's timeline entry whether the screen changed. A failed session then reads "click, no
effect" at the step where it really went wrong.

```js
capabilities: {
  platformName: 'Android',
  'appium:automationName': 'UiAutomator2',
  'xenon:actionEffect': true,
}
```

The idea is taken from Mika's `ActionEffect` (github.com/wangzan101/Mika, Apache-2.0). No code is
ported: Mika reads Android's accessibility tree in-process, and Xenon reads Appium's page source
through the session's tunnel.

## Goals

- With `xenon:actionEffect`, each checked action's timeline entry says `changed`, `no_effect` or
  `unknown`, and the reply carries the same word in `X-Xenon-Effect`.
- After typing, the entry also says whether the field holds what was typed (`matched`, `mismatch`,
  `unreadable`), without the text being stored anywhere.
- `no_effect` means exactly "the UI tree did not change within the settle time", and is only said
  when the Hub could see the place that was acted on. Where it could not, it says `unknown` with a
  reason (Mika's "blind" case).
- The dashboard's session timeline shows the result, and the session's failure panel names the
  last action with no effect before the failure.
- Works on Android (UiAutomator2) and iOS (XCUITest) sessions on `/wd/hub`.

## Non-goals

- Sessions that do not ask for it: they send no extra request and their timeline rows hold nulls.
- Webview and browser contexts: answered `unknown`, reason `webview`. A later change may hash the
  DOM.
- Lease-only sessions, the native runtime (`run-test`) and take control: only `/wd/hub` commands.
- Turning it on or off mid-session by script, an organisation-wide default, and an environment
  default. One capability, per session.
- A new failure category, an MCP report field, or any change to a session's result. The result is
  information on the timeline.
- Deciding whether the change was the one the test wanted. `changed` means the screen differed.

## Anti-goals

- A command that fails, or answers differently, because the check failed. The reply's status and
  body are always Appium's own.
- `no_effect` said by guess. When a read failed, timed out or could not see the target, the answer
  is `unknown`.
- Typed text, page source or any part of either in the database, a log line, a span, an audit
  record or a header.
- An unbounded wait. Every check ends within its budget.

## Constraints

- The timeline never holds a body or what was typed (ADR-0026). Only the result words are stored.
- The Hub's own requests go down the session's tunnel with `evidence: false`, as healing's and
  autowait's do, so the Node takes no failure screenshot for them and they are not timeline rows.
- The check makes each action slower: two page-source reads at least. The expectation, not yet
  measured, is a few hundred milliseconds on Android and up to seconds on a heavy iPhone screen;
  the real-device run replaces it with numbers. It is a diagnostic mode, and the documentation
  must say so.
- UiAutomator2's page source can itself wait for the app to go idle, so a read needs its own
  timeout.

## Approaches

1. **Read before and after, inside the command (chosen).** The Hub reads the page source, forwards
   the action, then reads again until the screen differs or a short settle time passes, and only
   then replies. Accurate, and the test can read the header. Slower per action.
2. **Read only after the reply.** Like step screenshots: no slowdown, compared with the previous
   read. A screen that changes by itself, or a next command that arrives quickly, gives wrong
   answers. Rejected: a diagnostic that is sometimes wrong sends people after the wrong step.
3. **The Node watches Android screen events.** Cheap at run time, but Android only, needs a
   protocol message and an agent that competes with UiAutomator2 for the accessibility connection.
   Left for later.

Rabindra chose approach 1, as a diagnostic mode, on 2026-12-06.

## Which commands are checked

A successful (`status < 400`) command in the native context, one of:

| Command | Path below the session |
| --- | --- |
| click | `POST /element/:id/click` |
| type | `POST /element/:id/value` |
| clear | `POST /element/:id/clear` |
| pointer or key actions | `POST /actions` |
| back | `POST /back` |

This is a subset of `changesScreen` (`AutomationService.ts`). Navigation, `mobile:` scripts,
`/appium/*`, orientation and alert answers are not checked: either they plainly change the screen
or nothing can be concluded from a diff. Their entries hold null.

The Hub's own answers (vision commands, `xenon:` scripts, an autowait refusal that never reached
the Node) are not checked.

## How one check runs

In `AutomationService.runCommand`, around the existing forward, only when the session has action
effect on and the command is in the table:

1. **Before.** `GET /source` through `hubRequest`, turned into a signature (below). Kept in memory
   for this command only.
2. **Act.** The command is forwarded exactly as today (autowait's enabled wait, healing and the
   network profile's delay are unchanged and come first where they do today).
3. **After.** If the reply is an error, stop: no result. Otherwise read the source again. A
   different signature is `changed`. The same signature is read again every `SETTLE_INTERVAL_MS`
   (200) until `settleMs` (default 1000) has passed since the reply; still the same is `no_effect`.
4. **Blind check.** A `no_effect` is kept only if the Hub could see the target (below); otherwise
   it becomes `unknown`, reason `blind`.
5. **Typed check.** For `type`, see below.
6. **Record and reply.** The result goes on the command's timeline entry and in `X-Xenon-Effect`.

Bounds (constants in a new pure module, `automation/actionEffect.ts`):

- Each read has `EFFECT_READ_TIMEOUT_MS` (5000). A read that fails or times out makes the result
  `unknown`, reason `read_failed` or `timeout`.
- The whole check adds at most `EFFECT_BUDGET_MS` (8000) to a command; past it the result is
  `unknown`, reason `budget`.
- A failed before-read skips the after-reads: the action is forwarded at once and the result is
  `unknown`.
- When the client hangs up (`context.signal`), checking stops.
- **What the budget does and does not bound.** These timeouts bound the Hub's waiting. They do not
  stop the device: `forward` answers 504 at its timeout and forgets the request, while Appium may
  still be running the read, and a command sent behind it may queue on the driver. So after any
  read times out, checking is suspended for the session until that read's late reply has arrived
  (`forward` already takes a settled callback, used by the inspector) and rows meanwhile are
  `unknown`, reason `timeout`, with no read sent. The Hub never changes driver settings
  (`waitForIdleTimeout`, snapshot limits) to make reads faster: that would change how the test's
  own commands behave. The documentation says a stuck page-source read can delay the command
  after it by more than the budget.
- `hubRequest` takes no timeout today; the per-read timeout is new plumbing on it.
- **Drivers.** Only UiAutomator2 and XCUITest sessions are checked. With the capability on any
  other driver or an unknown platform, the session starts normally and every checked command
  answers `unknown`, reason `unsupported`, with no read.
- A session not in the native context answers `unknown`, reason `webview`, with no read. The
  session keeps its own record of the context from successful `POST /context` commands, starting
  at `NATIVE_APP`. Healing's `noteContext` does the same but exists only when self-healing is on,
  so action effect cannot lean on it; healing's own state is not refactored here. A context
  changed by anything other than `POST /context` is not seen, and such a command may be given a
  result from the wrong kind of source. That is an accepted limit.

**A late change corrects the row.** The last after-signature of a `no_effect` is kept with the
session. If the next checked command's before-read differs from it, the screen changed after the
settle time with no action in between, so the earlier row is rewritten to `unknown`, reason `late`
(the timeline can already update a row after the fact, as `attachScreenshot` does). The header
already sent is not corrected; the documentation says the timeline is the record.

`xenon:actionEffect` takes `true`, `false` or `{ "enabled": true, "settleMs": 1500 }`; `settleMs`
is 0 to 3000. A value of the wrong type refuses the session with `invalid argument`, as
`xenon:autowait` does. The capability is the Hub's own and must not reach Appium; the builder
follows whatever keeps `xenon:screenshotOnEveryCommand` from it (not verified for this spec). The
Xenon plugin has no equivalent, so `pluginCompat.ts` translates nothing new.

## The signature

A SHA-256 over the page source's elements in document order. For each element: its type or class,
its identifier (`resource-id`, `name`), its text (`text`, `content-desc`, `label`, `value`), its
state (`enabled`, `checked`, `selected`, `focused`, `displayed`/`visible`) and its bounds. Only
the hash and the small facts the blind check needs (below) leave the function; the source is
dropped.

Left out, so that the screen is not "changed" by something no action caused:

- iOS status bar elements (`XCUIElementTypeStatusBar` and what is under it): the clock.
- Attribute order and whitespace.

The signature function is pure and tested against stored Android and iOS sources.

`parseSource` in `healing/locatorMatch.ts` already returns every element with all its attributes
and its rectangle, so the signature is built on it (not on `redactedSource`, which drops
attributes).

## Limits, stated in the documentation

- **A screen that animates by itself** (a video, a spinner, a ticking counter) reads as `changed`
  whatever the tap did. This errs toward not saying `no_effect`.
- **A slow effect** (a network call, then navigation, with nothing shown meanwhile) can outlast
  the settle time and read as `no_effect`. A later checked command corrects it to `unknown`/`late`
  (above); the last action of a session cannot be corrected.
- **An effect the page source does not show** (a toast on some Android versions, a clipboard copy,
  a download starting, a vibration) reads as `no_effect`. The dashboard words the result as "No
  change within 1 s", not "the tap failed".

## The blind check

`no_effect` claims "the Hub looked at where you acted and nothing moved". That claim is false when
the page source cannot describe that place: a game or Flutter canvas, a map, a video surface, a
secure window that dumps as one empty node.

- **Element commands** (click, type, clear): the element's rectangle (`GET /element/:id/rect`,
  asked before the action with the before-read) must lie over an element of the before-tree.
- **`/actions`**: every pointer-down point must fall inside the before-tree. Only points given in
  viewport coordinates are resolved. An action whose pointer moves use an element origin or a
  pointer-relative origin is not resolved: its `no_effect` becomes `unknown`, reason `blind`.
  Actions with no pointer (keys only) and `back` have no point and skip this check.
- In both cases the deepest element under the point is the witness. If it is a childless element
  covering more than a quarter of the screen, or the tree has no element under the point at all,
  the tree is blind there.

The quarter is a starting value; the builder tunes it against the fixtures and says what was
chosen.

## The typed check

After a successful `POST /element/:id/value`:

1. The sent text is taken from the request body in memory.
2. The field is read: `GET /element/:id/attribute/text` on Android, `.../attribute/value` on iOS.
3. The result is `matched` when the field's text contains the sent text, `mismatch` when it is
   readable and does not, and `unreadable` when:
   - the field is a password field (Android `password="true"`; iOS
     `XCUIElementTypeSecureTextField`), which shows dots;
   - the sent text carries WebDriver special keys (U+E000 to U+F8FF), such as Enter;
   - the read failed.

Both strings are compared and dropped. Neither is stored, logged or put in a span. The timeline's
existing rule that a typing command's error message is not kept is unchanged.

`mismatch` is the useful one: a field with a formatter, a keyboard that autocorrected, or typing
that went into another field.

## What is stored and answered

`session_commands` gets four nullable columns (one migration, no backfill):

| Column | Values |
| --- | --- |
| `effect` | `changed`, `no_effect`, `unknown` |
| `effect_reason` | for `unknown`: `blind`, `webview`, `read_failed`, `timeout`, `budget`, `late`, `unsupported` |
| `typed_check` | `matched`, `mismatch`, `unreadable` |
| `effect_ms` | milliseconds the check added |

`duration_ms` is today the wall time from the command's arrival to its record, which would
include the check. The check's time is subtracted from it and stored as `effect_ms`, so durations
still compare between sessions with and without the check. (It keeps including autowait and
healing time, as today.)

- `TimelineEntry` and `TimelineView` (`CommandTimeline.ts`) carry
  `effect: { result, reason, typed, ms } | null`.
- `GET /xenon/api/v1/sessions/:id/commands` answers it; `packages/cli/openapi/xenon-v1.yaml`
  gets the field. No route is added, so the isolation matrix and route inventory do not change.
- The reply header `X-Xenon-Effect` holds the result word only, and `X-Xenon-Typed` the typed
  check when there is one.
- The bug report's command list is built from `TimelineView` (`failures/BugReportService.ts`), so
  it carries the same fields.
- Tracing (ADR-0040): the command span gets one attribute named in `ATTR` for the result word. No
  new metric.

## Dashboard

`web/src/screens/SessionEvidence.tsx`, following `docs/spec/design-system.md`:

- A checked command's row shows its result as a word with a shape, never colour alone:
  `No change within 1 s` (the settle time used; the state that matters, with the warning shape), `Unknown` with its reason in
  plain words on hover or beneath, and nothing extra for `changed` (it is the normal case and
  would be noise on every row).
- A `mismatch` shows `Typed text did not match`.
- A filter, "No effect only".
- The failure panel (`SessionFailure.tsx`) adds one line when the session has any: "Last action
  with no effect: step 14, click, 6 steps before the failure", linking to that row. It is worked
  out from the command list `SessionEvidence` already holds (the failure panel is rendered inside
  it).

Text sketch of a row:

```
14  click                             200   312 ms   ◇ No change within 1 s
15  find    id com.shop:id/receipt    404   10.2 s   no such element
```

The click row shows no locator: the timeline keeps a locator only on finds, and the Hub has no
map from element id to locator. Adding one is not part of this work.

## Documentation

- A new ADR, `docs/adr/0062-action-effect.md`: the decision, the three approaches, the limits
  (slower, animated screens, webviews).
- `docs/adr/0026` (evidence): one paragraph pointing to it.
- `docs/spec/feature-catalogue.md`: a new DBG row; `docs/spec/api-contracts.md`: the capability,
  headers and the commands field.
- `CHANGELOG.md`, and a short paragraph in `AGENTS.md` under WebDriver.

## Tests

- **Pure** (`actionEffect.ts`): signature equal for reordered attributes and a changed iOS clock,
  different for a changed text, state or bounds; blind decisions on a canvas-like tree and on an
  ordinary one; typed check for each outcome, including special keys and password fields.
- **Hub with `FakeNode`**: each result reaches the timeline entry and the header; a session
  without the capability sends no extra tunnel request; the reply's status and body equal the
  device's in every case; a slow or failing read gives `unknown` and the command still succeeds;
  the budget holds; a hung-up client stops the reads; the Hub's reads are `evidence: false` and
  leave no timeline row.
- **Postgres** (`*.pg.spec.ts`): the four columns round-trip through `CommandTimeline` and the
  commands route.
- **OpenAPI**: `openapi-routes.spec.ts` still passes.
- **Real devices**: one Android phone and one iPhone. A tap on a disabled-looking but enabled
  control that does nothing reads `no_effect`; a normal tap reads `changed`; a tap on a map or
  video reads `unknown`/`blind`. The run reports the measured time added per action on each
  platform, which goes into the ADR.

## Left to the builder

- The exact attribute list per platform in the signature, and the blind threshold, settled against
  fixtures.
- Whether the before-read and the element rectangle can be asked concurrently on the tunnel.
- The plain-language wording of each `unknown` reason on the dashboard.
