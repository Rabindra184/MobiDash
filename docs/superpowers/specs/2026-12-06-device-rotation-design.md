# Device rotation: a Rotate button and an orientation setting

Catalogue: CFG-004 (Orientation, P0) and CTRL-007 (Rotation, P1). Extends ADR-0024 (device
configuration) and amends ADR-0013 (cleanup) for iPhones.

## Intent

A person in Remote control or a lease-only session over the API must be able to turn a phone
between portrait and landscape without anyone picking it up, and the next person to get the
phone must find it as it was. Today the picture already follows a rotation (STR-007, XEN-044:
the Node re-announces the size, the relay and recordings follow), and Appium tests already
rotate through Appium itself (`driver.rotate()`, `appium:orientation`, passed through `/wd/hub`).
What is missing is a way to turn the phone that is not Appium's.

Order agreed: the Remote control button first, the API behind it in the same change.

## Goals

- `orientation` is a device setting of `POST /xenon/api/v1/sessions/:id/device-config`
  (ADR-0024), values `portrait` and `landscape` (Appium's words), with its own device
  capability `device.orientation`.
- Remote control shows a Rotate button beside the hardware keys while the viewer holds control
  and the device lists `device.orientation`. It calls that same route with the other
  orientation.
- The answer says what the device shows afterwards, not only what was asked: an app that is
  portrait only stays portrait, and the caller is told so.
- Cleanup leaves the device as it was at the grant.

## Non-goals

- Upside-down portrait, landscape the other way round, or turning auto-rotate back on through
  the API. Two values only; cleanup restores auto-rotate.
- iOS simulators (no input runner outside an Appium session; `simctl` cannot rotate). They do
  not list the capability.
- Rotating during an Appium session through this route: Appium's own commands do that. The
  route refuses it (below).
- MCP agents: they hold SDK leases and drive phones through Appium (appium-mcp), whose own
  rotate works; their OAuth token reaches only `/xenon/mcp`, not this route. No MCP tool or
  plugin capability (`xe:`) now; later if asked.
- iPads (my call): an iPad's home screen turns, so "portrait at cleanup" is not "as it was",
  and nothing can read its orientation at the grant without a runner. iPads do not list the
  capability until that is solved.
- Changes to streaming or recording: they already follow a rotation.

## Anti-goals

- Reporting a rotation that did not happen (constitution: never fake).
- A phone left in landscape for the next tester.

## Constraints

- Device settings go through `DeviceConfigService` and the Node's `device.configure` with the
  lease's fencing token; a request naming a setting the device lacks is refused whole as
  `unsupported` (ADR-0024).
- iPhones are reached only through an XCTest runner (ADR-0007); the free signing team shares
  one App ID between the input runner and WebDriverAgent, which take turns.
- The Hub↔Node protocol change must be optional: an older Node does not list the capability, so
  the Hub never sends it the setting.

## Approaches considered

1. **One setting, the button uses it (chosen).** `orientation` in `device.configure`; the
   button is a thin client of the API. One path to build and test, one permission rule, and
   Android cleanup already covers it. Each press is an HTTPS round trip, acceptable at the rate
   people press it.
2. Button over the stream (scrcpy's rotate message, WebDriverAgent on iPhone), API over device
   settings. Snappier, but two paths for one thing, and scrcpy's rotate only toggles and works
   only while a stream is open.
3. Button over the stream only. Smallest, but leaves CFG-004 open.

Picked by the user: 1.

## Design

### Hub

- `DEVICE_SETTINGS.orientation = { param: 'orientation', capability: 'device.orientation' }` in
  `packages/hub/src/session/DeviceConfigService.ts`; `parseDeviceSettings` accepts exactly
  `'portrait'` or `'landscape'` (`orientation must be portrait or landscape`).
- The answer grows one optional field, passed through from the Node when present:
  `{ applied: [...], orientation?: { requested, current } }`, `current` being `portrait`,
  `landscape` or `unknown`. Existing callers ignore it.
- An Appium session asking for `orientation` is refused `409 appium_session`, with the same
  check `NetworkControlService` uses (`creator.webdriver || automation.isAppiumSession(id)`),
  only when the request names `orientation` (my call: the other settings keep working for
  Appium sessions as they do today). The live inspector's session is an Appium session, so it
  is refused too; Appium's own rotate is the way there.
- Audit stays as is (setting names only).
- No new route: the isolation-matrix and route-inventory rows for `device-config` already
  exist. `packages/cli/openapi/xenon-v1.yaml` gains the `orientation` property and the answer's
  `orientation` field.

### Protocol

- `proto/node-v1/protocol.schema.json`: the `device.configure` description names
  `orientation (portrait, landscape)` with capability `device.orientation`, and the answer's
  optional `orientation {requested, current}`. Regenerate with
  `pnpm --filter @xenon/core proto:gen`; update the doc comment in `crates/xenon-proto`; add a
  fixture in `proto/node-v1/fixtures/` for the command and its answer.

### Node (`crates/xenon-node`)

- `capabilities.rs`: `ORIENTATION = "device.orientation"`, added to `SETTINGS`. Listed for every
  Android device (phone or emulator, USB or wireless adb), and for real iPhones only when the
  Node can run the input runner (`features.ios_input`) and the device is not an iPad (lockdown's
  `DeviceClass`, already read when the device is described). Never for simulators.
- `device_config.rs`: `Request.orientation: Option<Orientation>` parsed from `"portrait"` /
  `"landscape"`, anything else `invalid_params`.
- **Android:** one `adb shell`: `settings put system accelerometer_rotation 0` then
  `settings put system user_rotation <n>`. `n` depends on the display's natural shape (my call,
  so a natural-landscape tablet is not turned the wrong way): read the physical size
  (`wm size`); on a natural-portrait display `portrait` is 0 and `landscape` 1 (90°, Appium's
  LANDSCAPE); on a natural-landscape one `landscape` is 0 and `portrait` 1. Then, after a
  short settle, work out `current` from the shape actually shown (rotation index and natural
  size together, or the display's current size; the builder picks the most portable read and
  measures it on the Galaxy S9 and an API 33 emulator). A read that fails is `unknown`, never a
  guess. Cleanup already records `system/accelerometer_rotation` and
  `system/user_rotation` at the grant and puts them back (`cleanup.rs` `ANDROID_SETTINGS`):
  nothing new there. Verify the window manager follows the restored values (it observes both
  settings) on the S9.
- **iPhone:** through the device's running input runner (the one Remote control's stream
  holds; `Streams::ios_runner`): WebDriverAgent's `POST /orientation` (`PORTRAIT` /
  `LANDSCAPE`), then `GET /orientation` for `current`. WebDriverAgent answers an error when the
  app in front does not follow; the Node treats that as applied with `current` read back, not
  as a failure, since the device orientation was set. With no running input runner, refuse
  with a new code `no_runner` (Hub: 409, "open the device's screen in Remote control first").
  My call: starting a runner for an API call costs 30 s or more and would fight WebDriverAgent
  for the shared App ID; an agent that needs an iPhone rotated today can hold Remote control's
  stream or use Appium. Revisit if agents need it.
- **iPhone cleanup (decided by the user):** first measure on the iPhone 17 Pro Max whether an
  orientation set through an XCTest runner survives that runner stopping, for both the input
  runner and an Appium session's WebDriverAgent. If it reverts on its own, record that in
  ADR-0013 and build nothing more for cleanup. If it survives, every iPhone cleanup puts the
  phone back to portrait, whoever rotated it (this route, Appium, the inspector): set
  `PORTRAIT` through the cleanup's runner (`cleanup_runners`, asking for one when none is
  running) and fail the cleanup step as other iOS steps do if it cannot. The runner start
  (30 s or more) and taking turns with WebDriverAgent for the shared App ID are accepted. The
  builder may skip starting a runner when it can prove the phone is already portrait, but only
  with a measured, reliable signal.

### Dashboard (`packages/hub/web`)

- `RemoteControl.tsx`: a Rotate button in the hardware keys row (both platforms), shown when
  the viewer holds take control (`control`, not the inspector's `inputSession`) and the device
  lists `device.orientation`. Its target is the other
  orientation of the picture now on screen (width > height is landscape), so it needs no
  state of its own. Disabled while a press is in flight.
- After the answer: nothing to say when `current` is the target (the picture turns by itself).
  When it is not, a toast: "The app on screen stays in portrait" (or landscape). `no_runner`
  and other refusals through the existing `configErrorText` in `deviceConfigModel.ts`.
- Not added to `DeviceSettingsPanel`: the button is the one control. `availableSettings` leaves
  `orientation` out.
- Follow `docs/spec/design-system.md`; a lucide rotate icon with a visible label or
  `aria-label` "Rotate", in line with the other keys.

### Docs

- ADR-0024: amendment for the orientation setting (values, platforms, read-back, `no_runner`).
- ADR-0013: replace "Orientation is not restored" with what was measured and built.
- `feature-catalogue.md`: CFG-004 and CTRL-007 to what was verified; AGENTS.md's device
  configuration paragraph names orientation.

## Testing

- Node unit tests: parsing, the capability table (Android yes, iPhone with input runner yes,
  simulator no), the Android shell sequence and read-back against the fake device in
  `device_config.rs` tests, the iPhone path against a fake runner (applied, app-did-not-follow,
  no runner), cleanup putting an iPhone back to portrait only when the lease rotated it.
- Hub unit tests for `parseDeviceSettings`; the existing `DeviceConfigService` tests (Postgres
  where they already are) for a pass-through answer and the `no_runner` status. OpenAPI route
  check.
- Dashboard model tests for the button's target and the toast text.
- Real devices: Galaxy S9 (an app that rotates, and a portrait-only launcher), an API 33
  emulator, the iPhone 17 Pro Max through Remote control; cleanup afterwards on both phones.

## Left to the builder

- The exact Android read-back command and settle time, from measurements.
- The icon and the button's position within the keys row.
- Whether the iPhone runner's `POST /orientation` needs a session route or works without one.
