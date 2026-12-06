# Device rotation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn a held phone between portrait and landscape from Remote control's Rotate button
and from `POST /xenon/api/v1/sessions/:id/device-config {orientation}`, report what the device
shows afterwards, and leave the phone as it was after cleanup.

**Architecture:** A new `orientation` setting of the existing `device.configure` command
(ADR-0024), capability `device.orientation`. The Node sets it over adb on Android and through the
stream's input runner (WebDriverAgent `/orientation`) on an iPhone, then reads back what is
shown. The Hub validates, refuses Appium sessions, and passes the read-back through. The
dashboard's Rotate button calls the route with the other orientation.

**Tech Stack:** Rust (tokio, serde_json) in `crates/xenon-node`, TypeScript (Express, mocha/chai)
in `packages/hub`, React in `packages/hub/web`, JSON Schema in `proto/node-v1`.

**Spec:** `docs/superpowers/specs/2026-12-06-device-rotation-design.md`

## Global Constraints

- Values are exactly `portrait` and `landscape`; Node answer `current` is `portrait`,
  `landscape` or `unknown`. A failed read-back is `unknown`, never a guess.
- Capability `device.orientation`: every Android device; a real iPhone only with
  `features.ios_input` and not an iPad; never a simulator.
- Android: `settings put system accelerometer_rotation 0`, then `settings put system
  user_rotation <n>`; natural-portrait display: portrait 0, landscape 1; natural-landscape:
  landscape 0, portrait 1.
- iPhone with no running input runner: Node error code `no_runner`, Hub status 409.
- Appium sessions asking for `orientation`: Hub `409 appium_session`; other settings unchanged.
- Protocol additions optional; never edit `v1.generated.ts` by hand.
- Dashboard: `docs/spec/design-system.md`; tokens only; label or `aria-label` "Rotate".
- Commits: `type(scope): summary`, body saying what was not verified.

## Review Focus

1. An app that stays portrait when landscape is asked: the answer says `current: portrait`,
   and the button says so instead of claiming a turn (tests in Tasks 3 and 7).
2. A natural-landscape Android tablet: `landscape` must be `user_rotation 0` (Task 3).
3. A read-back that fails or prints something unexpected: `unknown`, and the setting still
   counts as applied (Task 3).
4. An older Node or a device without the capability: Hub refuses `unsupported` before sending,
   and the button is hidden (Tasks 6 and 7).
5. An iPhone whose input runner is not up yet: `no_runner`, worded as "still starting" in
   Remote control (Tasks 4, 6 and 7).

---

### Task 1: Measure on real devices (gate for Tasks 3–5)

**Files:**
- Create: `docs/superpowers/specs/2026-12-06-device-rotation-measurements.md`

No code. Record commands, outputs and answers; later tasks use them.

- [ ] **Step 1: Android read-back.** On the Galaxy S9 and an API 33 emulator, with an app that
  rotates in front: run the two `settings put` commands for 1 and 0. For each, capture
  `wm size`, `dumpsys input | grep -i SurfaceOrientation` and
  `dumpsys window displays | grep -i mCurrentRotation`. Pick the read that is present on both
  and how long it takes to change (the settle). Repeat on the launcher (portrait only on the
  S9). Then set `accelerometer_rotation 1` and confirm the window manager follows.
- [ ] **Step 2: iPhone runner route.** With Remote control's stream open on the iPhone 17 Pro
  Max (input runner up, port from the Node log), call
  `POST /session/<id>/orientation {"orientation":"LANDSCAPE"}` and the session-less
  `POST /orientation` on the runner; note which works, the reply when the app in front is
  portrait only (e.g. the home screen) and `GET /session/<id>/orientation` afterwards.
- [ ] **Step 3: iPhone persistence.** Rotate to landscape through the input runner in an app
  that rotates, then end the stream (runner stops). Note whether the app stays landscape and
  whether a newly launched app opens landscape. Repeat with an Appium session
  (`driver.rotate`) and quitting it.
- [ ] **Step 4: Commit** the measurements file:
  `docs(rotation): measurements on the S9, an emulator and the iPhone`.

### Task 2: Protocol

**Files:**
- Modify: `proto/node-v1/protocol.schema.json` (the `device.configure` part of the command
  params description)
- Modify: `packages/core/src/protocol/v1.generated.ts` (regenerated only)
- Modify: `crates/xenon-proto/src/lib.rs:422` (doc comment)
- Create: `proto/node-v1/fixtures/device-configure-orientation.json` (and its result, following
  the naming of the existing `device.configure` fixtures)

**Interfaces:** Produces the wording later tasks implement: `orientation (portrait, landscape;
capability device.orientation)`; answer `{applied, orientation?: {requested, current}}`
(`current`: portrait, landscape, unknown); error `no_runner` on an iPhone with no input runner.

- [ ] **Step 1:** Add that text to the description, next to `screen_lock`.
- [ ] **Step 2:** Run `pnpm --filter @xenon/core proto:gen`; expect only the description to
  change in `v1.generated.ts`.
- [ ] **Step 3:** Add the fixture pair; run `pnpm --filter @xenon/core test` and
  `cargo test -p xenon-proto`; expect PASS.
- [ ] **Step 4: Commit** `feat(proto): orientation in device.configure`.

### Task 3: Node — capability, parsing, Android

**Files:**
- Modify: `crates/xenon-node/src/capabilities.rs` (`ORIENTATION`, `settings()`, `SETTINGS` to
  9 entries, `of_device`)
- Modify: `crates/xenon-node/src/ios.rs` (`is_ipad` registry filled where `Facts` are read)
- Modify: `crates/xenon-node/src/device_config.rs` (types, `Request`, `ORDER`, Android path,
  answer body; `FakeAndroid` in its tests answers `wm size` and the chosen read-back)

**Interfaces:**
- Produces in `device_config.rs`:
  - `pub enum Orientation { Portrait, Landscape }` with `parse(&str) -> Option<Self>`,
    `as_str(&self) -> &'static str`, `webdriver(&self) -> &'static str` (`PORTRAIT`/`LANDSCAPE`)
  - `pub enum Shown { Portrait, Landscape, Unknown }` with `as_str`
  - `Request.orientation: Option<Orientation>`; `ORDER` gains `"orientation"` last
  - `pub fn user_rotation(target: Orientation, natural: (u32, u32)) -> u8`
  - `pub fn parse_physical_size(wm_size: &str) -> Option<(u32, u32)>` (the `Physical size:`
    line, not `Override size:`)
  - `pub fn shown(natural: (u32, u32), rotation: Option<u8>) -> Shown`
  - `pub fn parse_rotation(output: &str) -> Option<u8>` for the read chosen in Task 1
  - success body adds `"orientation": {"requested", "current"}` when asked
- Produces in `ios.rs`: `pub fn is_ipad(udid: &str) -> bool` (product type starts `iPad`).

- [ ] **Step 1: Write failing tests** in `device_config.rs` `mod tests`:
  - `parses_an_orientation_and_refuses_anything_else`: `{"orientation":"landscape"}` →
    `Some(Landscape)`, names end with `"orientation"`; `"sideways"`, `1`, `null` → `Err`.
  - `maps_orientation_to_user_rotation_by_the_natural_shape`: `(1440,2960)`: portrait 0,
    landscape 1; `(2560,1600)`: landscape 0, portrait 1.
  - `reads_the_physical_size_not_the_override`: `"Physical size: 1440x2960\nOverride size:
    1080x2220"` → `(1440,2960)`; garbage → `None`.
  - `works_out_what_is_shown`: `shown((1440,2960), Some(1)) == Landscape`,
    `Some(0) == Portrait`, `shown((2560,1600), Some(0)) == Landscape`, `None == Unknown`.
  - `rotates_an_android_device_and_answers_what_it_shows` (FakeAndroid, natural portrait,
    read-back 1): `settings/system.accelerometer_rotation == "0"`,
    `settings/system.user_rotation == "1"`, answer `orientation == {requested: landscape,
    current: landscape}`, `applied == ["orientation"]`.
  - `answers_portrait_when_the_app_stays_portrait` (read-back 0): `current: portrait`, still
    applied.
  - `answers_unknown_when_the_read_back_fails` (read-back prints nothing): `current: unknown`,
    still applied.
  In `capabilities.rs`: `orientation_is_offered_on_android_and_real_iphones_only`: Android
  yes; iOS with `ios_input` yes, without no; `SIM-1` no; a udid registered as iPad no.
- [ ] **Step 2:** `cargo test -p xenon-node orientation`; expect FAIL (missing items).
- [ ] **Step 3:** Implement. Android path: one `shell` for both puts, sleep the settle from
  Task 1, then `wm size` and the read-back; a failed read gives `Shown::Unknown`, not an error.
  The `android`/`ios` helpers report `Shown` to `run` (an out-parameter like `applied`).
  `of_device`: drop `ORIENTATION` for `ios::is_ipad(udid)`.
- [ ] **Step 4:** `cargo test -p xenon-node` and `cargo clippy --all-targets -- -D warnings`;
  expect PASS. Cleanup needs nothing for Android (`ANDROID_SETTINGS` already holds both keys);
  confirm with `grep -n user_rotation src/cleanup.rs`.
- [ ] **Step 5: Commit** `feat(node): rotate an Android device as a device setting`.

### Task 4: Node — iPhone through the input runner

**Files:**
- Modify: `crates/xenon-node/src/cleanup.rs:529` (`Runner` trait gains a method; test fakes
  implement it)
- Modify: `crates/xenon-node/src/ios.rs` (`InputRunner` methods, `impl Runner`)
- Modify: `crates/xenon-node/src/device_config.rs` (`run` takes the runner; `ios()` handles
  `orientation`)
- Modify: `crates/xenon-node/src/hub.rs:677` (pass `streams.ios_runner(&udid)`)

**Interfaces:**
- Consumes: `Orientation`, `Shown` (Task 3).
- Produces:
  - `cleanup::Runner::set_orientation(&self, to: Orientation) -> BoxFuture<'_, Result<Shown>>`
  - `InputRunner::set_orientation(&self, to: Orientation) -> Result<Shown>`: the route from
    Task 1 Step 2; when WebDriverAgent refuses because the app did not follow, read
    `GET .../orientation` and return what it says (not an error); a transport failure is an
    error.
  - `DeviceConfig::run(&self, command, platform, busy, runner: Option<Arc<dyn Runner>>)`
- [ ] **Step 1: Write failing tests** in `device_config.rs`:
  - `rotates_an_iphone_through_its_running_input_runner` (fake `Runner` returning
    `Shown::Landscape`): answer `current: landscape`, fake saw `Landscape`.
  - `refuses_an_iphone_with_no_input_runner`: `runner: None` → error code `no_runner`,
    nothing applied.
  - `answers_portrait_when_the_iphone_app_stays_portrait` (fake returns `Portrait`).
- [ ] **Step 2:** `cargo test -p xenon-node iphone`; expect FAIL.
- [ ] **Step 3:** Implement; update every `Runner` fake in `cleanup.rs` tests.
- [ ] **Step 4:** `cargo test -p xenon-node` and clippy; expect PASS.
- [ ] **Step 5: Commit** `feat(node): rotate an iPhone through the stream's input runner`.

### Task 5: Node — iPhone cleanup back to portrait

Build only if Task 1 Step 3 found that orientation survives the runner or WebDriverAgent
stopping. Otherwise skip to Task 6 and record the finding in ADR-0013 (Task 8).

**Files:**
- Modify: `crates/xenon-node/src/cleanup.rs` (a step after `home` on iOS)

**Interfaces:** Consumes `Runner::set_orientation` (Task 4), `Runners::get_or_start`.

- [ ] **Step 1: Write failing tests** in `cleanup.rs`:
  - `puts_every_iphone_back_to_portrait`: fake runner; report has step
    `orientation` done; fake saw `Portrait` — whether or not this lease used the setting.
  - `starts_a_runner_to_put_an_iphone_back_when_none_is_running`: `Runners::new(None,
    Some(start))`; the start ran and was stopped afterwards.
  - `fails_the_cleanup_when_the_iphone_stays_landscape`: fake returns `Landscape` → the step
    fails as other iOS steps do; simulators get no such step.
- [ ] **Step 2:** `cargo test -p xenon-node cleanup`; expect FAIL.
- [ ] **Step 3:** Implement the step (use the running runner, else `get_or_start`).
- [ ] **Step 4:** `cargo test -p xenon-node` and clippy; expect PASS.
- [ ] **Step 5: Commit** `feat(node): cleanup puts every iPhone back to portrait`.

### Task 6: Hub — setting, Appium refusal, answer, OpenAPI

**Files:**
- Modify: `packages/hub/src/session/DeviceConfigService.ts`
- Modify: `packages/hub/src/server.ts:1041` (pass `automation`)
- Modify: `packages/cli/openapi/xenon-v1.yaml:2187` (`orientation` property; answer field)
- Test: `packages/hub/test/session/device-settings.spec.ts`,
  `packages/hub/test/integration/session-device-config.pg.spec.ts`

**Interfaces:**
- Produces:
  - `DEVICE_SETTINGS.orientation = { param: 'orientation', capability: 'device.orientation' }`
  - `export type Orientation = 'portrait' | 'landscape'`
  - `configure(...)` returns `{ applied: DeviceSetting[]; orientation?: { requested:
    Orientation; current: Orientation | 'unknown' } }` (from the Node result's `orientation`,
    kept only when both fields have those values)
  - options: `sessions.originOf(sessionId, orgId)` (as `NetworkControlService`) replaces
    `creatorOf`; `automation?: { isAppiumSession(sessionId: string): boolean }`
  - `NODE_CODE_STATUS.no_runner = 409`
- [ ] **Step 1: Write failing tests.** In `device-settings.spec.ts`:
  - `sends portrait or landscape as orientation`: `{orientation:'landscape'}` →
    `{settings:['orientation'], params:{orientation:'landscape'}}`.
  - `refuses any other orientation`: `'sideways'`, `90`, `null` → 400 with message
    `orientation must be portrait or landscape`.
  In `session-device-config.pg.spec.ts`:
  - `passes on what the device shows after a rotation`: FakeNode answers
    `{applied:['orientation'], orientation:{requested:'landscape', current:'portrait'}}` →
    route body has that `orientation`.
  - `refuses orientation for an Appium session, and still sends its other settings`:
    `webdriver` session → 409 `appium_session` for `{orientation}`, 200 for `{fontScale:1.2}`.
  - `answers 409 no_runner when the iPhone's input runner is not up`.
  - `refuses orientation on a device without the capability, without asking the Node`.
- [ ] **Step 2:** Run both files (`mocha --no-config -r ts-node/register --exit <file>`, the
  pg one with `XENON_TEST_DATABASE_URL`); expect FAIL.
- [ ] **Step 3:** Implement. The Appium check runs after parsing, only when `settings`
  includes `orientation`, before the lease lookup; message `an Appium session rotates with its
  own orientation command`. Update the OpenAPI document.
- [ ] **Step 4:** Run both files and
  `pnpm --filter @xenon/hub exec mocha --no-config -r ts-node/register test/openapi/openapi-routes.spec.ts`;
  expect PASS.
- [ ] **Step 5: Commit** `feat(hub): orientation as a device setting`.

### Task 7: Dashboard — Rotate button

**Files:**
- Modify: `packages/hub/web/src/deviceConfigModel.ts`
- Modify: `packages/hub/web/src/api.ts:1756` (answer type gains `orientation?`)
- Modify: `packages/hub/web/src/screens/RemoteControl.tsx` (keys row near line 1016)
- Test: `packages/hub/test/dashboard/web-device-config.spec.ts`

**Interfaces:**
- Consumes: the route answer from Task 6.
- Produces in `deviceConfigModel.ts`:
  - `export const ORIENTATION_CAPABILITY = 'device.orientation'`
  - `export function canRotate(capabilities: string[] | null, holdsControl: boolean): boolean`
  - `export function rotateTarget(width: number, height: number): 'portrait' | 'landscape'`
  - `export function rotationNote(answer: { orientation?: { requested: string; current: string } }): string | null`
  - `configErrorText` cases `no_runner` and `appium_session`
- [ ] **Step 1: Write failing tests** in `web-device-config.spec.ts`:
  - `offers Rotate only while holding control of a device that can turn`:
    `canRotate(['device.orientation'], true) === true`; `false` without the capability,
    with `null`, or with `holdsControl` false.
  - `turns to the other orientation of the picture on screen`: `rotateTarget(1080,2220) ===
    'landscape'`, `rotateTarget(2220,1080) === 'portrait'`.
  - `says when the app stays as it was, and nothing otherwise`:
    `{requested:'landscape', current:'portrait'}` → `'The app on screen stays in portrait'`;
    `current:'landscape'` → `null`; `current:'unknown'` → `null`; no field → `null`.
  - `words the rotation refusals`: `no_runner` → `"The iPhone's input is still starting. Try
    again in a moment."`; `appium_session` → `'A test is driving this device; rotate it from
    the test.'`
  - `keeps orientation out of the settings panel`: `availableSettings(['device.orientation'])`
    is `[]`.
- [ ] **Step 2:** Run the file; expect FAIL.
- [ ] **Step 3:** Implement the model, then the button: in the keys row, shown when
  `canRotate(device.capabilities, !!control)` (take control's `control`, not `inputSession`);
  target from the current picture's width and height; disabled while in flight; toast
  `rotationNote` when not null, `configErrorText` on a refusal. Lucide rotate icon, label
  "Rotate".
- [ ] **Step 4:** Run the file, `pnpm --filter @xenon/hub build` and `pnpm lint`; expect PASS.
  Open Remote control in the dev loop (`pnpm --filter @xenon/hub dev:web`) on an Android device
  and check the button at 375, 768 and 1280 px, light and dark; no sideways scroll.
- [ ] **Step 5: Commit** `feat(dashboard): Rotate in Remote control`.

### Task 8: Docs

**Files:**
- Modify: `docs/adr/0024-*.md` (amendment), `docs/adr/0013-device-cleanup-after-every-lease.md:214`
- Modify: `docs/spec/feature-catalogue.md` (CFG-004, CTRL-007), `docs/spec/tasks.md` (XEN-044 note)
- Modify: `AGENTS.md` (device configuration paragraph: orientation, `no_runner`,
  `appium_session`)

- [ ] **Step 1:** Write the amendment from the spec and Task 1's measurements; replace
  ADR-0013's "Orientation is not restored" with what Task 1 found and Task 5 built (or why
  not). Mark catalogue rows by what Task 9 verifies.
- [ ] **Step 2:** `pnpm exec prettier --check` on the changed Markdown; expect PASS.
- [ ] **Step 3: Commit** `docs: orientation setting and rotation (CFG-004, CTRL-007)`.

### Task 9: Verify

- [ ] **Step 1:** `pnpm lint`, `pnpm test`, `cargo test`,
  `cargo clippy --all-targets -- -D warnings`, `cargo fmt --all --check`; the Postgres suites
  for device config; expect PASS.
- [ ] **Step 2:** Real devices through a local Hub and Node: on the Galaxy S9 rotate an app both
  ways from Remote control, then the launcher (expect the "stays in portrait" toast); end the
  session and confirm auto-rotate is back. Same on an API 33 emulator. On the iPhone 17 Pro Max
  rotate an app from Remote control, then end the session and confirm the phone is portrait
  afterwards. Call the route with an API key for a lease-only session on the S9.
- [ ] **Step 3:** Record any device run not done in the final commit body and the catalogue.
