# ADR-0062: Action effect: the Hub reads the screen around a tap or typing and says whether it changed

Status: accepted, 2026-12-06. Catalogue: DBG-027. Related: ADR-0026 (session evidence, whose timeline
carries the result), ADR-0031 (self-healing, whose page-source parser the signature reuses),
ADR-0036 (failure categories, unchanged by this).

## Context

A flaky Appium test usually fails several steps after the thing that went wrong. A tap landed on
a button that was covered, not yet wired up or already disabled, Appium answered 200, and the test
carried on until a later find failed. The timeline (ADR-0026) showed every one of those commands
as a success, so the person reading it had to guess which tap did nothing. The idea is taken from
Mika's `ActionEffect` (Apache-2.0); no code is ported. Mika reads Android's accessibility tree in
the device process, and Xenon reads Appium's page source through the session's tunnel.

## Decision

**With `xenon:actionEffect`, the Hub looks at the screen before and after each tap or typing
command and writes on that command's timeline entry whether the screen changed.** It is opt-in
per session and a diagnostic mode: it makes each checked action slower (see Limits and Measured).

```js
capabilities: { 'xenon:actionEffect': true }
// or { enabled: true, settleMs: 1500 }
```

`xenon:actionEffect` is `true`, `false` or `{ enabled, settleMs }`; `settleMs` is a whole number
from 0 to 3000 and defaults to 1000. Any other value refuses the session with
`400 invalid argument`, as `xenon:autowait` does; `null` counts as absent, and the capability
inside `appium:options` or `options` is refused the same way (the Hub reads the top level only). A session without it sends no extra tunnel
request and its timeline rows hold nulls.

### Three approaches

1. **Read before and after, inside the command (chosen).** The Hub reads the page source, forwards
   the action, then reads again until the screen differs or the settle time passes, and only then
   replies. Accurate, and the test can read the answer in a header. Slower per action. Chosen by
   the project owner on 2026-12-06 as a diagnostic mode.
2. **Read only after the reply.** Like step screenshots: no slowdown, compared with the previous
   read. A screen that changes by itself, or a next command that arrives quickly, gives wrong
   answers. Rejected: a diagnostic that is sometimes wrong sends people after the wrong step.
3. **The Node watches Android screen events.** Cheap at run time, but Android only, needs a
   protocol message and an agent that competes with UiAutomator2 for the accessibility connection.
   Left for later.

### Which commands are checked

A command in the native context whose reply status is below 400: `POST /element/:id/click`,
`/value` and `/clear`, `POST /actions` and `POST /back`. Nothing else is checked (navigation,
`mobile:` scripts, `/appium/*`, orientation, alerts, the Hub's own answers); those entries hold
null. A failed command is never given a result.

### How a check runs

`AutomationService.runCommand` hands the final forward to `ActionEffectChecker`
(`automation/ActionEffectChecker.ts`), one per session; the pure parts are in
`automation/actionEffect.ts`. The network profile's delay and autowait's enabled-wait come first,
so neither reads as the action's effect.

1. **Before.** `GET /source` through the session's tunnel, with `evidence: false` (no failure
   screenshot, no timeline row, as for healing and autowait). For an element command the element's
   rectangle (`GET /element/:id/rect`) is read too. The source becomes a signature; it is then
   dropped.
2. **Act.** The command is forwarded exactly once, with Appium's own status and body going back to
   the client whatever the check finds.
3. **After.** The source is read again. A different signature is `changed`. The same one is read
   again every `SETTLE_INTERVAL_MS` (200) until `settleMs` has passed since the reply; still the
   same is `no_effect`.
4. **Blind rule**, then the **typed check**, below.
5. **Record and reply.** The result goes on the timeline entry and in `X-Xenon-Effect`.

Bounds: each read has `EFFECT_READ_TIMEOUT_MS` (5000) and is clamped to what is left of the whole
check's `EFFECT_BUDGET_MS` (8000). A failed before-read skips the after-reads (the action is
forwarded at once, result `unknown`). A client that hangs up stops the reads. A check that fails,
runs slow or throws never fails or alters a command. Page source, typed text and any part of
either are never stored, logged, put in a span, an audit record or a header.

### Results and reasons

`changed`, `no_effect` or `unknown`. `no_effect` means exactly "the UI tree did not change within
the settle time", and is only said when the Hub could see the place acted on. `unknown` carries a
reason: `blind`, `webview`, `read_failed`, `timeout`, `budget`, `late` or `unsupported`.

- `unsupported`: only UiAutomator2 and XCUITest sessions are checked; any other driver or an
  unknown platform starts normally and answers `unknown`/`unsupported` with no read.
- `webview`: the session keeps its own record of the context from successful `POST /context`
  commands, starting at `NATIVE_APP` (or the session's webview start, as self-healing reads it);
  outside the native context nothing is read. The DOM is not hashed.
- `timeout` and `read_failed`: a read timed out or failed. After a read times out the device may
  still be running it, so checking is suspended for the session until that read's late reply has
  arrived, and rows meanwhile are `unknown`/`timeout` with no read sent.
- `budget`: the whole check hit its 8000 ms bound.

### The blind rule

`no_effect` claims the Hub looked where the test acted and nothing moved. That is false when the
page source cannot describe the place: a game or Flutter canvas, a map, a video surface, a secure
window that dumps as one empty node. So a `no_effect` is kept only if the before-tree has an
element at the point acted on; otherwise it becomes `unknown`/`blind`.

- Element commands: the element's rectangle is read before the action; only the centre of the
  rectangle is judged (where Appium taps), not the whole rectangle.
- `/actions`: every pointer-down point in viewport coordinates is judged. An action whose pointer
  moves use an element or pointer-relative origin cannot be resolved, so its `no_effect` becomes
  `unknown`/`blind`. Key-only actions and `back` have no point and skip the rule.
- The deepest element under the point is the witness. The tree is blind there if no element is
  under the point, or if the witness is a childless element covering more than a quarter of the
  screen, or if the screen has zero area (nothing can be judged). The quarter is a starting value. A large childless image therefore also reads blind,
  which errs toward `unknown`, never toward a false `no_effect`.

### The typed check

After a successful `POST /element/:id/value` the Hub reads the field (`attribute/text` on Android,
`attribute/value` on iOS) and compares it with the sent text in memory:

- `matched`: the field's text contains the sent text, or, ignoring case and anything that is not a letter or digit (a phone number's brackets and spaces), contains its letters and digits. `mismatch`: it is readable and does not.
- `unreadable`: a secure field (Android `password="true"`, iOS `XCUIElementTypeSecureTextField`),
  text with WebDriver special keys (U+E000 to U+F8FF, such as Enter), sent text that cannot be
  parsed out of the request, no node in the before-tree at the field's exact rect, or a failed
  read.
- Hint rule: an empty field may answer its hint (Android `hint`, iOS `placeholderValue`) as its
  text. Text equal to the hint counts as empty, so a hint never gives a false `matched`; when the
  hint itself contains the typed text, the check says `unreadable`.

Both strings are compared and dropped. `mismatch` is the useful one: an autocorrecting
keyboard, a formatter that changes letters or digits, or typing that went into another field.

### Late correction

The last after-signature of a `no_effect` is kept with the session. If the next checked command's
before-read differs from it, the screen changed after the settle time with no action in between,
so the earlier row is rewritten to `unknown`/`late`. A screen-changing command that is not checked
in between clears the remembered signature, so a false `late` is not written. The header already
sent is not corrected: the timeline is the record. The last action of a session cannot be
corrected. Under load a correction can be lost; it fails safe. Screen changes made outside `/wd/hub` or by
a path that only marks the timeline (an app-library launch, device configuration, network control,
remote-control input, `setAirplaneMode` and `setNetworkProfile`) do not call
`noteUncheckedAction`, so a `no_effect` may later be corrected to `unknown`/`late` by a change
that was not late at all; this too fails safe, toward `unknown`. A screen that changes by itself
(a clock, a carousel, a progress bar) does the same: the next before-read differs from the kept
signature, so a genuine `no_effect` may be rewritten to `unknown`/`late`. That is a limit of the
mode, not corrected.

### The signature

A SHA-256 over the page source's elements in document order: type, identifier (`resource-id`,
`name`), text (`text`, `content-desc`, `label`, `value`), state (`enabled`, `checked`, `selected`,
`focused`, `displayed`, `visible`) and bounds. Attribute order and whitespace do not matter. iOS
status bar subtrees (`XCUIElementTypeStatusBar`) are left out, because the clock changes with no
action. A source that is not a whole page gives no signature, so a cut-off read can never look
like "same". It is built on `parseSource` (`healing/locatorMatch.ts`).

### Storage and headers

`session_commands` gets four nullable columns, with no backfill: `effect`, `effect_reason`,
`typed_check` and `effect_ms`. `GET /xenon/api/v1/sessions/:id/commands` answers
`effect: { result, reason, typed, ms } | null` on each item (the OpenAPI document gains the
field; no route is added). The reply carries `X-Xenon-Effect` (the result word only) and, after
typing, `X-Xenon-Typed`. The command span carries two attributes, `xenon.command.effect` and `xenon.command.check_ms` (the span keeps its real end; the duration metric leaves the check out). The
bug report's command list is built from the same view and carries the fields.

For a checked command that succeeded, `duration_ms` is its wall time minus the check's time
(`effect_ms`), so durations still compare between sessions with and without the check. The dashboard's session timeline shows
"No change within the settle time" (with a shape, not colour alone) on a `no_effect` row, the reason in plain
words on an `unknown` row, "Typed text did not match" on a `mismatch`, nothing on `changed`, a
"No effect or mismatch only" filter, and a line in the failure panel naming the last action with no effect
before the failure.

## Limits

- **Slower.** Two page-source reads at least per checked action, and more while the screen is
  unchanged (every 200 ms until the settle time). A diagnostic mode, not for every run. The page
  source is parsed twice per before-read.
- **A screen that animates by itself** (a video, a spinner, a ticking counter) reads `changed`
  whatever the tap did.
- **Slow effects and effects the page source does not show** read `no_effect`: a network call
  then navigation with nothing shown meanwhile, a toast on some Android versions, a clipboard
  copy, a download starting, a vibration. The dashboard says "No change within the settle time", not
  "the tap failed". A later checked command may correct a slow effect to `late`.
- **Webviews and browsers** are `unknown`/`webview`. A context changed other than by
  `POST /context` is not seen, and such a command may be given a result from the wrong kind of
  source.
- **Drivers**: only UiAutomator2 and XCUITest.
- **A stuck read can delay the next command beyond the budget.** The budget and read timeouts
  bound the Hub's waiting, not the device: the tunnel answers 504 at its timeout while Appium may
  still be running the read, and a command sent behind it may queue on the driver. The Hub never
  changes driver settings (`waitForIdleTimeout`, snapshot limits) to make reads faster, because
  that would change how the test's own commands behave.
- **A failed checked command has no `effect`, but its `duration_ms` still leaves out the
  check's time** (its before-reads): the checker reports the time even without a verdict, so the
  stored `effect_ms` is null while the duration excludes the reads. The command span and the
  command metrics leave it out too.
- **The read-budget clamp excludes act time.** The 8 s budget counts the check's own time (reads
  and waits), not the action's, so a slow action never shortens the reads.
- **`xenon:debugLog` kept the read-back field text, and the Node now masks it.** On a real
  UiAutomator2 log (2026-12-07) the check's read of a field's text was logged as the driver's
  `Got response with status 200: {"value":"<typed text>"}`, a line the Node's masker did not
  cover (it handled only Appium's own `Responding to client` lines). The masker now hides the
  reply to a proxied read of the screen (page source, text, attributes, screenshot, clipboard,
  script result), and the log keeps every line. Page-source replies were already cut short by
  Appium itself. Only a Node built after this change masks it; XCUITest's log was not read.
- **Queue wait stays in `duration_ms`.** A command that waits behind an earlier command's check
  has that wait in its wall time; only the check's own time is subtracted.
- **The Android status bar clock is not excluded** from the signature (only iOS's is). On one
  Android 10 phone the UiAutomator2 source held the app window only, with no clock, so it did not
  matter there; other Android builds are untested.
- **Other `xenon:` capabilities still reach Appium today.** `xenon:actionEffect` is removed
  before the capabilities go to Appium; other `xenon:` keys (for example `xenon:build`) still
  reach it.
- `changed` means the screen differed, not that it changed as the test wanted.

## Measured

Run on 2026-12-07 against a Hub built from `main` (`e8b58766`) and a local Node, one session per
phone with the check on and one with it off, each running the system Settings app: three rounds of
open a list entry, back, tap a static title, then open search, type `wifi` and clear it (12 checked
actions per phone).

| Phone                                 | OS         | Median check time | Largest | Verdicts        |
| ------------------------------------- | ---------- | ----------------- | ------- | --------------- |
| Samsung SM-G965F (UiAutomator2)       | Android 10 | 1448 ms           | 1767 ms | all as expected |
| iPhone 14 Plus, iPhone14,8 (XCUITest) | iOS 27.2.1 | 4406 ms           | 6295 ms | all as expected |

- A tap on a list entry and a typing action read `changed`, a tap on a static title read
  `no_effect`, and typing `wifi` read back `matched` on both phones. A back from an opened entry
  read `changed`.
- The cost is higher than the earlier estimate of a few hundred milliseconds on Android. Most of
  it is the settle loop, which waits up to `settleMs` (1000 ms) when the screen does not change,
  so a `no_effect` is the slowest verdict (about 1.6 to 1.8 s on Android, about 4.4 to 4.5 s on
  the iPhone) and a `changed` that settles at once is the fastest (598 ms on Android). On the
  iPhone each page source read takes about 1.5 s on this screen. Three checked actions in a row
  cost about 13 s of check time on the iPhone.
- A checked command's recorded `duration_ms` stayed at its unchecked value (about 110 to 140 ms
  for a tap on the Android phone, against 160 to 230 ms as the client saw it with the check off),
  and the check time was in `effect.ms`, as designed.
- The Android page source holds the app window only, so the status bar clock was not in it, and
  `no_effect` read correctly three times with the clock visible.

A second run the same day (Samsung SM-G965F, Android 10) covered a password field and two blind
candidates:

- **Password field** (Sauce Labs My Demo App login): typing into the username field read
  `changed` with `matched`, and typing into the password field read `changed` with `unreadable`,
  as designed.
- **Camera app** (a full-screen GL preview): the raw page source differed between two idle reads
  1.5 s apart, and both taps read `changed`. The check's own signature was not compared when
  idle and no dead tap was run there, so whether a live preview defeats the check is unproven: a
  real tap also moves the focus reticle, so those `changed` verdicts may be right.
- **Google Maps**: the map is a childless full-screen view, but the topmost node at a tap is a
  full-screen `android.view.View` with children and no text, so `isBlindAt` is false (checked by
  running the real parser on a dump from a separate session) and a tap on empty map read
  `no_effect`, never `unknown`/`blind`. A pan read `changed`. So the blind rule did not fire on a
  real map, and a full-screen container over the blind area hides it; the rule is untuned and was
  not changed.

Not measured: a blind screen that reads `unknown`/`blind` on a device, an iPhone password field,
a second iPhone, an emulator and an older Android. A page-heavy iPhone screen may cost more than
the Settings app did. The check is a diagnostic mode; plan for roughly a second and a half on
Android and four to five seconds on an iPhone per checked action.

## Not in this change

Webview DOM hashing, lease-only sessions and the native runtime, switching it on or off by script
mid-session, an organisation or environment default, a new failure category, an MCP report field,
and any change to a session's result.
