# Automation runtime (design; native proof built)

Xenon's own automation engine (ADR-0009; catalogue area 6). This is the design to build against.
The native proof (ADR-0010) built the two agents and a local Node runtime: see "Built today".

## Layers

```
Xenon test (YAML/JSON spec, or an SDK in TypeScript / Kotlin / Python)
        │  submitted as an execution
        ▼
Hub — Execution manager: lease devices (multi-device aware), record the execution, collect events
        │  Xenon Command Protocol, over a Node-opened channel
        ▼
Node — Automation runtime: runs steps, waits, retries, timing, evidence (screenshots, video, logs)
        │  local socket (adb forward / iproxy)
        ▼
Platform agent on the device
   iOS:     Xenon XCTest agent (Swift)           — grows from the input runner (ADR-0007)
   Android: Xenon instrumentation agent (Kotlin) — UiAutomator + accessibility APIs
        ▼
Physical device
```

The test format never depends on the agent protocol; the agent protocol never leaks into the test
format. WebDriver (`/wd/hub`) is a separate compatibility adapter (ADR-0008).

## Built today (ADR-0010)

- `native/android-agent` and `native/ios-agent`: the agent command set below over JSON lines.
- `xenon-node run-test <test.yaml> (--udid <udid> | --device <role>=<udid> …) [--out dir]`: starts
  each role's agent when a step first needs it (installing it only when the APKs changed), runs the
  test, and writes `timeline.json` (per step: role, status, duration, attempts, agent and
  round-trip time, matched element, error code and message, evidence) with PNG screenshots and
  WAV recordings beside it. Exit code 0 passed, 1 failed, 2 unsupported.
- Test format v0 actions: `launchApp`, `terminateApp`, `tap`, `type`, `pressKey`, `waitFor`,
  `wait`, `assertVisible`, `assertNotVisible`, `assertText`, `assertApp`, `screenshot`, `openUrl`
  (Android: `am start -a VIEW`, optional `appId`), `barrier`, and the call-audio steps below;
  locators `accessibilityId`, `id`, `text` (exact or `{contains}`); per-step `timeoutMs`;
  `${runId}` in the test is replaced by a per-run id; a `teardown:` list.
- **Multi-device roles (minimum, local):** `devices:` names one or more roles. Each role runs as
  its own lane, all lanes at once; a step names its lane with `device:` (optional with one role).
  `barrier: <name>` (default timeout 60 s) holds every lane until all arrive; a barrier is its step,
  so a name may repeat. When a step fails, its lane stops, every other lane's waiting barrier fails
  and their remaining steps are skipped. `teardown` steps run on every lane, pass or fail, but only
  after all lanes finished their steps, so one lane's teardown cannot cut into another's step (a
  caller closing the call app while the callee still listens). Teardown cannot hold a barrier.
- **Shared data and events between roles (XEN-131, local):** `data:` seeds named values;
  `set: { name, value }` and `storeText: { target, as }` (an element's text) write one; any later
  step reads it as `${vars.<name>}` in its arguments (text, locators, URLs, app ids), resolved when
  the step runs. Names (barriers, signals, values, screenshots) are never substituted. A read of a
  value nothing writes is refused when the test loads; a read before it was written fails with
  `unset_variable`. `signal: <name>` fires a one-way event that stays fired;
  `awaitSignal: <name>` (default timeout 60 s) holds its lane until it has fired, and fails with
  `group_aborted` when another lane failed or `no_signal` when every lane that could fire it
  finished without doing so. A wait that only the same lane's later step could end, and signals in
  teardown, are refused when the test loads. Values never appear in labels, the console or
  `timeline.json`: labels show the `${vars.…}` reference.
- **Group report:** `timeline.json` has `group`: `cause` (role, step, label, code, error of the
  first step that failed on its own; steps that failed only because of it carry `group_aborted`),
  `roles` (per role: status and passed / failed / skipped / unsupported counts, duration),
  `signals` (who fired each and when) and `data` (each value's name and who last wrote it, never
  the value). The console ends with the cause.
- **Step status:** `passed`, `failed`, `skipped` or `unsupported`. `unsupported` means this device
  or host cannot do the step (constitution: never faked, never a pass); the lane continues. A run
  is `failed` if any step failed, else `unsupported` if any step was, else `passed`.
- Examples: `examples/xenon-tests/` (`call-audio/` is the two-phone call-audio test;
  `two-device-handoff.yaml` passes a value and a signal from an Android phone to an iPhone).

### Call-audio steps (ADR-0017; Android only)

| Step          | Fields                                                                                                                                  | What it does                                                                                                                                                                                                                                                                                                                                                       |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `listen`      | `device`, `name`, `seconds` (≤ 300)                                                                                                     | Starts an audio-only scrcpy capture of the device for the window and returns once the source is open (its codec header arrived; a hung start is retried once). Source: `voice-call-downlink` when `dumpsys audio` says `MODE_IN_COMMUNICATION`/`MODE_IN_CALL`, else `playback`.                                                                                    |
| `expectHeard` | `device`, `recording`, any of `marker` (WAV path, 48 kHz), `dtmf`, `keywords` + `minKeywords`, `phrase` + `maxWer`; `timeoutMs` (120 s) | Re-scores the growing recording every 500 ms until the marker and DTMF are found (and, when words are asked for, the recording has ended in 1.5 s of quiet after its last voice segment), the window ends or the timeout passes; then stops the capture, saves the WAV and transcribes with whisper.cpp when words are asked for. Words alone wait for the window. |
| `play`        | `device`, `file`                                                                                                                        | POSTs `{"type":"play","file":…}` to the role's `audioHook`: the app-side audio source the app under test exposes (the one injection route proven reliable). No hook: `unsupported`.                                                                                                                                                                                |

- Matching: marker by FFT normalised cross-correlation (found above 0.3), DTMF by Goertzel
  (both tones dominant), energy VAD for onsets, whisper keywords and WER (`XENON_WHISPER_MODEL`,
  `XENON_WHISPER_CLI`). Without a model, a step that asks for words is `unsupported` once the
  signal checks passed.
- Codes: `not_heard` (with the reasons), `blocked_by_app` (silent while a playing app sets
  `FLAG_NO_SYSTEM_CAPTURE`/`FLAG_NO_MEDIA_PROJECTION`), `unsupported` (Android below 11, iOS, no
  hook, no model).
- Evidence on the step: WAV file, source, audio mode, players, start attempts, scores (level, VAD
  segments, marker peak and time, DTMF, transcript, keywords, WER), gap-filled time.
- The WAV stays in the output directory: `run-test` has no Hub connection, so nothing is uploaded
  as an artifact yet (ADR-0012 upload exists on the Node, unused here).

Not yet: running through the Hub on leased devices (roles are assigned by hand; Hub-driven
multi-device executions need XEN-121/122, and the Hub side of a group is XEN-130), `say` (TTS), iOS listening (app-side tap), `scroll`/`swipe`, predicates and XPath,
control flow, soft assertions, the tree/inspector.

Agent commands and replies:

| Command        | Fields                                                   | Reply                                         |
| -------------- | -------------------------------------------------------- | --------------------------------------------- |
| `info`         | —                                                        | platform, OS version, model, screen size      |
| `find`         | `target`                                                 | `found`, `element` (bounds, text, ids, class) |
| `tap`          | `target` or `point {x,y}`                                | `element`                                     |
| `type`         | `text`, optional `target`                                | —                                             |
| `launchApp`    | `appId`                                                  | —                                             |
| `terminateApp` | `appId`                                                  | —                                             |
| `currentApp`   | —                                                        | `appId`                                       |
| `pressKey`     | `key` (home, back, enter, appSwitcher; iOS: home, enter) | `confirmed` (Android)                         |
| `screenshot`   | —                                                        | `png` (base64)                                |

Every reply has `id`, `status` (`ok`/`error`), `agentMs`, and on error a `code`
(`element_not_found`, `stale_element`, `timeout`, `invalid_request`, `unsupported`,
`agent_error`) and `message`. Agents never wait; the runtime retries `element_not_found` and
`stale_element` until the step times out.

## Public model

**Test** — metadata, devices (one or more roles, e.g. `caller`, `receiver`), apps, variables, setup,
steps, teardown.

**Locators** (in order of preference): `accessibilityId`, `id` (resource id / identifier), `text`
(exact or contains), `predicate` (platform-neutral attribute match), `xpath` (last resort),
`point` (coordinates).

**Actions** — `launchApp`, `terminateApp`, `installApp`, `clearAppData`, `tap`, `longPress`,
`doubleTap`, `swipe`, `scroll` (until a locator is visible), `type`, `clear`, `pressKey` (home, back,
enter, app switcher), `setOrientation`, `openUrl` (deep links), `wait`.

**Waits** — every action waits implicitly for its target (default 10 s, per step override);
explicit `waitFor` with a condition (`visible`, `gone`, `enabled`, `text`).

**Assertions** — `assertVisible`, `assertNotVisible`, `assertText`, `assertEnabled`, `assertCount`,
`assertApp` (foreground app); soft assertions collect failures without stopping.

**Control flow** — `if` (condition on an element or variable), `repeat`, reusable `flows` with
parameters, `onFailure` hooks.

**Multi-device** — steps target a device role; `barrier` waits for all roles to reach a point;
shared variables pass data between roles.

Example:

```yaml
name: settings-search
devices:
  phone: { platform: android, osVersion: '17' }
steps:
  - launchApp: { device: phone, appId: com.android.settings }
  - tap: { text: 'Search Settings' }
  - type: { text: 'battery' }
  - assertVisible: { text: { contains: 'Battery' } }
  - screenshot: { name: results }
```

## Xenon Command Protocol (draft)

Carried Hub → Node on a Node-opened channel `/ws/nodes/automation/:executionId` (same
authentication as media and tunnel channels), and Node → agent over a local socket with the same
envelope.

```json
{
  "id": 12,
  "step": "tap-search",
  "command": "tap",
  "target": { "accessibilityId": "Search settings" },
  "options": { "timeoutMs": 10000 }
}
```

```json
{
  "id": 12,
  "status": "ok",
  "durationMs": 184,
  "element": { "bounds": [24, 160, 552, 208], "attributes": { "label": "Search settings" } },
  "evidence": { "screenshot": "artifact://…" }
}
```

Errors carry a stable `code` (`element_not_found`, `timeout`, `assertion_failed`, `app_not_running`,
`device_lost`, `unsupported`) and a message. `unsupported` is returned when the capability matrix
says a platform cannot do something.

Every command and result becomes a timeline event with execution, device, session, step and trace
ids (catalogue DBG-014, DBG-018).

## Agents

|           | iOS agent                                                                                | Android agent                                                |
| --------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Language  | Swift, XCTest UI testing bundle                                                          | Kotlin, instrumentation APK                                  |
| Start     | `xcodebuild test-without-building` (iOS 17+ requires a host-initiated session; ADR-0006) | `adb shell am instrument -w …`                               |
| Transport | `iproxy` port forward                                                                    | `adb forward`                                                |
| Tree      | `XCUIApplication` snapshots, accessibility attributes                                    | `UiAutomation` / `AccessibilityNodeInfo`                     |
| Input     | XCTest event synthesis (already used, ADR-0007)                                          | `UiAutomation.injectInputEvent` (or the scrcpy control path) |
| Signing   | team provisioning profile                                                                | APK signing key                                              |

Both agents expose the same small command set (tree, find, act, app lifecycle, screenshot,
device info); the Node runtime builds waits, scrolling-to-find, retries and assertions on top, so
that logic exists once.

The Android agent's main APK also hosts on-phone network shaping (ADR-0049): a `VpnService`
whose engine is the Rust crate `crates/xenon-shaper` (`libxenon_shaper.so`), driven by the Node
through a guarded control service and status provider, never through the agent protocol's
socket. `run-test` and shaping each force-stop the other: `run-test` force-stops the package at
its start and end, and never shares a device with a Hub session.

## Milestones

1. ✅ **Native proof (P0, ADR-0010):** the example test above, plus its iOS equivalent, on a real Pixel and a
   real iPhone without Appium: launch, find by accessibility id and id, tap, type, assert, screenshot,
   timeline. Measure command latency.
2. **Element inspector** in the dashboard (tree + screenshot, click to get a locator).
3. **Execution manager + timeline UI**; step screenshots; video per execution.
4. 🟡 **Multi-device roles and barriers:** local lanes, barriers and teardown in `run-test`;
   Hub-allocated device groups not yet.
5. **WebDriver on the native runtime**, so `/wd/hub` no longer needs Appium.

## Open questions

- Test format: YAML first (readable, CI-friendly) with SDKs generating the same spec, or SDK first?
- How much of XPath to support versus a platform-neutral predicate language.
- Agent distribution: install per session or keep installed; versioning against the Node.
