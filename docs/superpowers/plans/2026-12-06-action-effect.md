# Action effect Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** With `xenon:actionEffect`, the Hub records on each checked `/wd/hub` command's timeline entry whether the screen changed (`changed`, `no_effect`, `unknown`) and whether typed text landed, and says so in reply headers and on the dashboard.

**Architecture:** A pure module (`actionEffect.ts`) holds the signature, blind and typed-text rules. A per-session `ActionEffectChecker` runs read-before, act, read-after around the existing forward, serialised per session, and never changes the reply. `AutomationService.runCommand` wires it in; `CommandTimeline` stores four nullable columns and can correct an earlier row.

**Tech Stack:** TypeScript (Hub, mocha + chai, `FakeNode`), Prisma/Postgres, React dashboard, OpenAPI YAML.

**Spec:** `docs/superpowers/specs/2026-12-06-action-effect-design.md` (approved 2026-12-06). Read it with this plan; where this plan names a value it is copied from there.

## Global Constraints

- Opt-in only: `xenon:actionEffect` is `true`, `false` or `{ "enabled": true, "settleMs": n }`; `settleMs` default 1000, 0 to 3000; a wrong type refuses the session `invalid argument`. A session without it sends no extra tunnel request and stores nulls.
- Checked commands (native context, `status < 400`): `POST /element/:id/click`, `/value`, `/clear`, `POST /actions`, `POST /back`. Nothing else.
- Constants: `SETTLE_INTERVAL_MS` 200, `EFFECT_READ_TIMEOUT_MS` 5000, `EFFECT_BUDGET_MS` 8000, blind threshold one quarter of the screen.
- Results: `changed` | `no_effect` | `unknown`. Reasons: `blind`, `webview`, `read_failed`, `timeout`, `budget`, `late`, `unsupported`. Typed: `matched` | `mismatch` | `unreadable`.
- Columns on `session_commands`: `effect`, `effect_reason`, `typed_check`, `effect_ms`, all nullable. Headers: `X-Xenon-Effect` (result word only), `X-Xenon-Typed`.
- The reply's status and body are always Appium's. A failed, slow or throwing check never fails or alters a command; `act` runs exactly once.
- Typed text, page source and any part of either: never stored, logged, in a span, an audit record or a header.
- The Hub's reads go down the tunnel with `evidence: false`, are not timeline rows, and never change driver settings.
- `duration_ms` excludes the check: it is today's wall time minus `effect_ms`.
- No new `/xenon/api/v1` route, so the isolation matrix and route inventory do not change; the OpenAPI document does (`SessionCommandPage` items).
- Only UiAutomator2 and XCUITest sessions are checked; other drivers or an unknown platform answer `unknown`/`unsupported` with no read.
- Repo rules (`AGENTS.md`): Prettier (100 cols, single quotes), comments say why, tests named for behaviour, commit `type(scope): summary`. The main checkout has unrelated staged work: execute in a worktree, `git add` only the paths a task names, never `git add -A` or `commit -a`.

## Review Focus

Most likely first; each has a test in the task that owns the code.

1. A page source that is not XML (an error body, a truncated dump, empty): reads as `unknown`/`read_failed`, never `no_effect` (Task 1, Task 3).
2. Two checked commands in flight on one session (a client that does not wait): results do not mix, each gets its own before and after (Task 3).
3. A full timeline (`record` returns null, no command id): the headers still go out, the late correction is skipped without error (Task 4).
4. Self-healing off for the session: context tracking and the `webview` rule still work (Task 3, Task 4).
5. `xenon:actionEffect` reaching Appium, or given as a string or number: refused or stripped as the spec says, never forwarded (Task 4).

---

## File Structure

| File | Responsibility |
| --- | --- |
| `packages/hub/src/automation/actionEffect.ts` (new) | Pure: types, constants, capability parsing, which command is checked, signature, blind rule, typed check. No I/O. |
| `packages/hub/src/automation/ActionEffectChecker.ts` (new) | One per session: context, reads, settle loop, budget, suspension, late correction, serialisation. Takes a request function; knows no database. |
| `packages/hub/src/automation/CommandTimeline.ts` | Four fields on entry and view; `attachEffect` to correct a row. |
| `packages/hub/src/automation/AutomationService.ts` | Parse the capability, build the checker, wrap `runCommand`, headers, duration, span attribute. |
| `packages/core/prisma/schema.prisma` + migration | The four columns. |
| `packages/cli/openapi/xenon-v1.yaml` | `effect` on the command schema. |
| `packages/hub/web/src/types.ts`, `screens/SessionEvidence.tsx` | Show the result, filter, failure-panel line. |
| `docs/adr/0062-action-effect.md` (new) and the docs listed in Task 7 | Decision record and references. |

---

### Task 1: Pure rules (`actionEffect.ts`)

**Files:**
- Create: `packages/hub/src/automation/actionEffect.ts`
- Test: `packages/hub/test/automation/action-effect.spec.ts`

**Interfaces:**
- Produces:
  - `type EffectResult`, `EffectReason`, `TypedCheck` (unions above); `interface EffectOutcome { result: EffectResult; reason: EffectReason | null; typed: TypedCheck | null; ms: number }`
  - `interface ActionEffectProps { enabled: boolean; settleMs: number }`; `ACTION_EFFECT_DEFAULTS` (`enabled: false`, `settleMs: 1000`)
  - `parseActionEffect(value: unknown): { props: ActionEffectProps } | { error: string }` (undefined gives defaults)
  - `type CheckedAction = { kind: 'click' | 'type' | 'clear' | 'actions' | 'back'; elementId: string | null }`; `checkedAction(method: string, rest: string): CheckedAction | null`
  - `signatureOf(xml: string, platform: Platform): string | null` (hex SHA-256; null when `parseSource` returns null or finds no element)
  - `isBlindAt(nodes: SourceNode[], point: { x: number; y: number }): boolean`
  - `pointsOf(body: string | undefined): { points: { x: number; y: number }[]; unresolved: boolean }`
  - `sentTextOf(body: string | undefined): string | null`
  - `typedCheck(sent: string, field: string | null, node: SourceNode | null, platform: Platform): TypedCheck`
  - constants `SETTLE_INTERVAL_MS`, `EFFECT_READ_TIMEOUT_MS`, `EFFECT_BUDGET_MS`, `MAX_SETTLE_MS`
- Consumes: `parseSource`, `SourceNode`, `Rect`, `Platform` from `healing/locatorMatch.ts`.

- [ ] **Step 1: Write failing tests** in `action-effect.spec.ts`, using small inline Android and iOS XML strings:
  - `parseActionEffect(true)` gives `{enabled:true, settleMs:1000}`; `'true'`, `7`, `{settleMs:'x'}`, `{enabled:true,settleMs:3001}` and `{enabled:true,settleMs:-1}` each give an `error`; `{enabled:true,settleMs:0}` is accepted.
  - `checkedAction('POST','/element/e1/click')` is `{kind:'click', elementId:'e1'}`; `/element/e1/value` is `type`; `/actions` and `/back` have `elementId: null`; `GET /source`, `POST /url`, `POST /element/e1/click` with method `GET`, and `POST /execute/sync` are `null`.
  - `signatureOf` is equal for the same tree with attributes in another order and whitespace changed, equal for an iOS tree that differs only in a `XCUIElementTypeStatusBar` clock, different when a `text`, `checked` or `bounds` changes, and `null` for `''`, `'<html'`, and `'not xml'`.
  - `isBlindAt`: a tree whose only leaf is a full-screen childless `View` is blind at its centre; a tree with a `Button` of 10% of the screen is not blind at the button's centre; a point outside every node is blind.
  - `pointsOf` returns the viewport pointer-down points of a W3C actions body and `unresolved: false`; a pointerMove with `origin: 'pointer'` or an element reference origin gives `unresolved: true`; a keys-only body gives `{points: [], unresolved: false}`.
  - `typedCheck`: `('abc','xabcx',…)` `matched`; `('abc','abd',…)` `mismatch`; special key `'a'` `unreadable`; `field === null` `unreadable`; a node with `password="true"` (Android) or tag `XCUIElementTypeSecureTextField` (iOS) `unreadable`; multibyte `'héllo 👍'` matches itself; empty `''` is `matched`.
  - **Review Focus 1:** `signatureOf` of a truncated dump returns null.
- [ ] **Step 2: Run to verify failure:** `pnpm --filter @xenon/hub exec mocha --no-config -r ts-node/register --exit test/automation/action-effect.spec.ts` Expected: FAIL, module not found.
- [ ] **Step 3: Implement the module.** The signature hashes, per element in document order, tag, `resource-id`/`name`, `text`/`content-desc`/`label`/`value`, `enabled`/`checked`/`selected`/`focused`/`displayed`/`visible`, and rect; it skips iOS status-bar subtrees. `isBlindAt` finds the deepest node containing the point and is blind when there is none, or it has no children and covers more than a quarter of the screen (screen = bounding rect of root nodes). Large childless images therefore read blind; that errs toward `unknown` and the test says so.
- [ ] **Step 4: Run the spec; expect PASS.**
- [ ] **Step 5: Commit**
```bash
git add packages/hub/src/automation/actionEffect.ts packages/hub/test/automation/action-effect.spec.ts
git commit -m "feat(hub): pure rules for action effect (signature, blind, typed text)"
```

---

### Task 2: Storage and timeline fields

**Files:**
- Modify: `packages/core/prisma/schema.prisma` (model `SessionCommand`), create `packages/core/prisma/migrations/<timestamp>_command_effect/migration.sql`
- Modify: `packages/hub/src/automation/CommandTimeline.ts`
- Test: `packages/hub/test/automation/command-timeline.spec.ts`, plus a case in `packages/hub/test/integration/automation.pg.spec.ts` or the timeline's existing pg suite

**Interfaces:**
- Consumes: `EffectOutcome` from Task 1.
- Produces:
  - `TimelineEntry.effect?: { result: EffectResult; reason: EffectReason | null; typed: TypedCheck | null; ms: number } | null`
  - `TimelineView.effect: { result; reason; typed; ms } | null` (null when `effect` column is null)
  - `CommandTimeline.attachEffect(cursor: TimelineCursor, entryId: string, effect: Pick<EffectOutcome,'result'|'reason'>): Promise<void>` rewrites result and reason on a queued entry or its row, keeping `typed` and `ms`; never throws.

- [ ] **Step 1: Failing tests.** Unit (fake `db` as in the existing screenshot tests): `record` with an `effect` queues `effect`, `effectReason`, `typedCheck`, `effectMs`; without one all four are null; `attachEffect` on a queued id changes the queued entry and issues no update; on a flushed id calls `updateMany` with `where` org, session, id; an `updateMany` that throws is logged, not thrown. Postgres: the four columns round-trip through `record`, `flush`, `list` (a view with `effect`, and `effect: null` for an old row).
- [ ] **Step 2: Run unit spec; expect FAIL.**
- [ ] **Step 3: Edit `schema.prisma`:** add `effect String?`, `effectReason String? @map("effect_reason")`, `typedCheck String? @map("typed_check")`, `effectMs Int? @map("effect_ms")` with doc comments. Generate the migration with `pnpm --filter @xenon/core exec prisma migrate dev --name command_effect` (check the model's `@@map` for the table name), run `prisma generate`, and check drift is empty with the command in `AGENTS.md`. Then add the fields to `record`, `views` and `attachEffect`, mirroring `attachScreenshot`.
- [ ] **Step 4: Run unit spec and the Postgres suite** (`XENON_TEST_DATABASE_URL` set, see `AGENTS.md`); expect PASS.
- [ ] **Step 5: Commit**
```bash
git add packages/core/prisma packages/hub/src/automation/CommandTimeline.ts packages/hub/test
git commit -m "feat(core,hub): store a command's action effect on the timeline"
```

---

### Task 3: The checker (`ActionEffectChecker.ts`)

**Files:**
- Create: `packages/hub/src/automation/ActionEffectChecker.ts`
- Test: `packages/hub/test/automation/action-effect-checker.spec.ts`

**Interfaces:**
- Consumes: Task 1 exports; `TunnelAnswer` from `healing/SelfHealing.ts`.
- Produces:
  - `type TimedRequest = (method: 'GET' | 'POST', path: string, body: string | undefined, timeoutMs: number, onSettled?: () => void) => Promise<TunnelAnswer>`
  - `interface Clock { now(): number; sleep(ms: number, signal?: AbortSignal): Promise<void> }`
  - `class ActionEffectChecker { constructor(info: { platform: Platform | null; automationName: string | null; settleMs: number }, request: TimedRequest, clock?: Clock); noteContext(rest: string, body: string | undefined, status: number): void; run<T extends { reply: { status: number } }>(action: CheckedAction, body: string | undefined, act: () => Promise<T>, signal?: AbortSignal): Promise<{ result: T; effect: EffectOutcome | null; correct: string | null }>; noteRecorded(entryId: string | null, effect: EffectOutcome): void }`
  - `effect` is null when the reply's status is `>= 400`. `correct` is the id of an earlier `no_effect` row to rewrite to `unknown`/`late`, returned once.

- [ ] **Step 1: Failing tests** with a scripted `request` (queue of answers keyed by path) and a fake `Clock`:
  - changed: before source A, act, after source B gives `{result:'changed', reason:null}`, and `act` ran once.
  - no effect: after reads equal to before until `settleMs` passes, polled every 200 ms, give `no_effect`; with `settleMs: 0` there is one after-read.
  - blind: an unchanged screen whose click rect lies on a full-screen childless node gives `unknown`/`blind`; `/actions` with an element-origin move gives `unknown`/`blind`.
  - typed: a `value` action reads `/element/:id/attribute/text` (Android) or `/attribute/value` (iOS) and sets `typed` to `matched`, `mismatch`, or `unreadable` for a password node; the sent text appears in no returned field (`JSON.stringify(effect)` does not contain it).
  - reasons: platform `null` or `automationName` `'Espresso'` gives `unknown`/`unsupported` and `request` is never called; `noteContext('/context', '{"name":"WEBVIEW_x"}', 200)` then a run gives `unknown`/`webview` with no read; a later `NATIVE_APP` restores checking; a read answered 504 gives `unknown`/`timeout`; a read answered 5xx gives `read_failed`; a before-read failure skips the after-reads and `act` still runs once; total check time over `EFFECT_BUDGET_MS` gives `unknown`/`budget`; `act` that throws propagates its error and sends no after-reads.
  - suspension: after a read timeout, the next run sends no read and returns `unknown`/`timeout` until the timed-out read's `onSettled` fires, then checks resume.
  - abort: a signal aborted during the settle loop stops reads and returns `unknown`.
  - late correction: after `noteRecorded('row-1', {result:'no_effect',…})` with after-signature S, a run whose before-signature differs returns `correct: 'row-1'`; one whose before-signature equals S returns `correct: null`; a second run does not return it again.
  - **Review Focus 2:** two `run` calls started together never interleave their reads (record the order of `request` calls: before-A, act-A, after-A, then before-B…).
  - **Review Focus 1:** a before-read answering `<html` yields `unknown`/`read_failed` and no `no_effect`.
  - **Review Focus 4:** the checker is built and `noteContext` honoured with no healing object anywhere.
- [ ] **Step 2: Run; expect FAIL.**
- [ ] **Step 3: Implement.** Serialise with a promise chain per instance. Each read uses `EFFECT_READ_TIMEOUT_MS` and passes `onSettled` so a 504 sets `suspendedUntilSettled`. Element rect read (`GET /element/:id/rect`) happens with the before-read for click, type and clear; the node for the password check comes from `nodeAt` on the before-tree. `ms` is the time spent in reads and settling, excluding `act`. Any exception inside the check yields `unknown`/`read_failed`, never a rejection.
- [ ] **Step 4: Run; expect PASS.**
- [ ] **Step 5: Commit**
```bash
git add packages/hub/src/automation/ActionEffectChecker.ts packages/hub/test/automation/action-effect-checker.spec.ts
git commit -m "feat(hub): per-session action effect checker"
```

---

### Task 4: Wire into `AutomationService`

**Files:**
- Modify: `packages/hub/src/automation/AutomationService.ts` (`AutomationSession`, `createSession` near the `xenon:autowait` parse and `stepShots` assignment, `runCommand` around the forward and `record`, `forward` callers), the tracing `ATTR` (`packages/hub/src/telemetry/tracing.ts`), and wherever `xenon:screenshotOnEveryCommand` is kept from Appium (`pluginCompat.ts`, session create)
- Test: `packages/hub/test/integration/automation.pg.spec.ts` (new `describe` beside the step-screenshot case), `packages/hub/test/automation/capabilities.spec.ts`

**Interfaces:**
- Consumes: Tasks 1 to 3; `CommandTimeline.attachEffect`.
- Produces: `AutomationSession.actionEffect: ActionEffectChecker | null`; exported `actionEffectRequested(requested: Record<string, unknown>): ActionEffectProps | { error: string }`; reply headers `X-Xenon-Effect`, `X-Xenon-Typed`; span attribute `ATTR` entry for the result word.

- [ ] **Step 1: Failing tests.**
  - `capabilities.spec.ts`: `actionEffectRequested({})` disabled; `{ 'xenon:actionEffect': true }` enabled; wrong types return `{error}`; the capability is not among those sent to Appium (assert on the capabilities handed to `automation.start`, as the neighbouring tests do for other `xenon:` keys). **Review Focus 5.**
  - `automation.pg.spec.ts` (FakeNode with `node.appium` scripted: `/source` returns A then B, `/element/el-1/rect`, click answers 200):
    - a click that changes the source: timeline entry `effect.result === 'changed'`, reply header `x-xenon-effect: changed`, no `x-xenon-typed`.
    - an unchanged source over the settle time: `no_effect`, header `no_effect`; the entry's `durationMs` is less than wall time minus the check (assert `effect.ms > 0` and `durationMs + effect.ms` is within wall time).
    - a type command: header `x-xenon-typed: matched`; the sent text appears nowhere in the timeline rows, the headers or captured log lines.
    - a session without the capability: the FakeNode receives no `/source` request and `effect` is null on every entry.
    - the Hub's reads leave no timeline row (the entry count equals the client's command count) and are sent with `evidence: false`.
    - the reply status and body of a checked click equal the scripted device reply even when `/source` answers 500.
    - a later command whose before-source differs from the earlier `no_effect` after-source rewrites that earlier row to `unknown`/`late`.
    - **Review Focus 3:** with the timeline at its cap (construct `CommandTimeline` with `maxPerSession` 2), the headers still carry the effect and the late correction is skipped without error.
    - **Review Focus 4:** a session with self-healing off still answers `unknown`/`webview` after `POST /context` to a webview name.
    - an `Espresso` session answers `unknown`/`unsupported` and receives no `/source`.
- [ ] **Step 2: Run the unit spec and the Postgres suite; expect FAIL.**
- [ ] **Step 3: Implement** `actionEffectRequested` beside `stepScreenshotsRequested`; refuse a bad value `invalid argument` as `xenon:autowait` does; build `ActionEffectChecker` in `createSession` with `session.leaseSession.device.platform`, the `appium:automationName` capability and the parsed `settleMs`, giving it a `TimedRequest` made from `forward(..., false, trace, timeoutMs, onSettled)`. In `runCommand`, when the session has a checker and `checkedAction(method, rest)` matches and the Hub did not answer the command itself, wrap the existing forward (autowait wait, find, healing and network delay stay unchanged and run inside `act`); call `noteContext` for every `POST /context` regardless of healing. After `record`, call `noteRecorded` and, if `correct` is returned and the earlier id exists, `timeline.attachEffect(...)`. Subtract `effect.ms` from the recorded `durationMs`. Add the headers and span attribute (follow neighbouring `ATTR` names).
- [ ] **Step 4: Run both; expect PASS.** Run the whole automation folder to confirm no regression: `pnpm --filter @xenon/hub exec mocha --no-config -r ts-node/register --exit "test/automation/*.spec.ts"`.
- [ ] **Step 5: Commit**
```bash
git add packages/hub/src packages/hub/test
git commit -m "feat(hub): xenon:actionEffect checks whether a tap or typing changed the screen"
```

---

### Task 5: OpenAPI and the other readers

**Files:**
- Modify: `packages/cli/openapi/xenon-v1.yaml` (the schema `SessionCommandPage` items), `packages/hub/src/failures/BugReportService.ts` only if it does not pass the view through
- Test: `packages/hub/test/openapi/openapi-routes.spec.ts`, the bug report spec in `packages/hub/test/failures/`

**Interfaces:** Consumes `TimelineView.effect` (Task 2).

- [ ] **Step 1: Failing test:** a bug report built from a timeline holding an effect includes `effect` in its command list (extend the existing bug report spec).
- [ ] **Step 2: Run; expect FAIL if the report drops it, PASS if it already passes the view through (then keep the test).**
- [ ] **Step 3: Add `effect`** (nullable object: `result`, `reason`, `typed`, `ms`, with the enums from Global Constraints) to the command item schema; adjust `BugReportService` only if needed.
- [ ] **Step 4: Run** `pnpm --filter @xenon/hub exec mocha --no-config -r ts-node/register test/openapi/openapi-routes.spec.ts` and the bug report spec; expect PASS.
- [ ] **Step 5: Commit**
```bash
git add packages/cli/openapi/xenon-v1.yaml packages/hub/src/failures packages/hub/test
git commit -m "docs(api): the commands list carries each action's effect"
```

---

### Task 6: Dashboard

**Files:**
- Modify: `packages/hub/web/src/types.ts` (`TimelineEntry`), `packages/hub/web/src/screens/SessionEvidence.tsx` (command rows near the screenshot cell, the filters, the failure panel)
- Test: the dashboard's existing spec location for this screen (`packages/hub/test/dashboard/` or beside the screen; follow what `SessionEvidence` already has), plus a model-level function test

**Interfaces:**
- Produces: `effectLabel(effect: TimelineEntry['effect']): string | null` and `lastNoEffectBeforeFailure(entries: TimelineEntry[]): { entry: TimelineEntry; stepsBefore: number } | null` in a small module beside the screen (for example `web/src/effectModel.ts`), pure.

- [ ] **Step 1: Failing tests** for the pure functions: `effectLabel` gives `'No change within the settle time'` for `no_effect`, `'Typed text did not match'` for `mismatch`, a plain-words reason for each `unknown` reason, and `null` for `changed` and for no effect data. `lastNoEffectBeforeFailure` returns the nearest earlier `no_effect` before the first failed command and the number of steps between, `null` when none or when no command failed.
- [ ] **Step 2: Run; expect FAIL.**
- [ ] **Step 3: Implement.** Rows show the label as a word with a warning shape (follow `docs/spec/design-system.md`; tokens, no hard-coded colours); `changed` shows nothing. Add the "No effect only" filter and the failure-panel line "Last action with no effect: step N, <name>, M steps before the failure" linking to the row. The spec's sketch says "No change within 1 s", but the settle time is per session and is not one of the four stored columns, so the label says "No change within the settle time" (a deliberate wording change from the spec; it keeps the claim true for any `settleMs`).
- [ ] **Step 4: Run the dashboard tests; then run the dev loop (`pnpm --filter @xenon/hub dev:web`) and compare `document.documentElement.scrollWidth` with the viewport at 375 and 768 px (the wide-table gotcha in `AGENTS.md`).** Expect no sideways scroll.
- [ ] **Step 5: Commit**
```bash
git add packages/hub/web
git commit -m "feat(web): show an action's effect on the session timeline"
```

---

### Task 7: Documentation

**Files:**
- Create: `docs/adr/0062-action-effect.md`
- Modify: `docs/adr/0026-*.md` (one paragraph pointing to 0062), `docs/spec/feature-catalogue.md` (new DBG row, next free number), `docs/spec/api-contracts.md`, `CHANGELOG.md`, `AGENTS.md` (WebDriver bullet)

- [ ] **Step 1: Write ADR-0062:** the decision, the three approaches and why approach 1, the limits listed in the spec (animated screens, slow effects, effects the source does not show, webviews, a stuck read can delay the next command), the diagnostic-mode slowdown, and a "Measured" section left for Task 8.
- [ ] **Step 2: Update the other documents** with the capability, headers, the commands `effect` field and the `0062` pointer.
- [ ] **Step 3: Run `pnpm lint` and the Prettier check on the changed Markdown** (`pnpm exec prettier --check docs CHANGELOG.md AGENTS.md`); expect clean.
- [ ] **Step 4: Commit**
```bash
git add docs CHANGELOG.md AGENTS.md
git commit -m "docs: ADR-0062 action effect, catalogue, API contract, changelog"
```

---

### Task 8: Real-device run and numbers

**Files:** Modify `docs/adr/0062-action-effect.md` ("Measured"); create `docs/superpowers/specs/2026-12-06-action-effect-measurements.md` if the table is long.

- [ ] **Step 1:** Run the Hub and a Node as `AGENTS.md` describes, one Android phone and one iPhone. For each, run a short script with and without `xenon:actionEffect`: a normal tap, a tap on a control that does nothing, a tap on a map or video, typing into a text field and into a password field.
- [ ] **Step 2:** Record: the result each tap got (expected `changed`, `no_effect`, `unknown`/`blind`, `matched`, `unreadable`), the median added time per action on each platform, and the largest seen. State any phone where the result was wrong.
- [ ] **Step 3:** Replace the estimates in the spec and ADR with the numbers, tune the blind threshold if the fixtures were wrong, and say in the ADR which phones and OS versions were used. If no device was available, say so in the ADR instead (`AGENTS.md` requires it).
- [ ] **Step 4: Run the checks before done** (`pnpm lint`, `pnpm test`, the Postgres suites, `cargo test` as in `AGENTS.md`) and commit.
```bash
git add docs
git commit -m "docs: action effect measured on real devices"
```
