# ADR-0010: Native automation proof — on-device agents plus a Node runtime, no Appium

Status: accepted, 2026-11-21. Follows ADR-0009. Design: `docs/spec/automation-runtime.md`.

## Context

ADR-0009 made Xenon's own automation engine the core differentiator and asked for a proof before
building on it (task XEN-100): a real test on a real Pixel and a real iPhone, without Appium, with a
step timeline and measured latency.

## Decision

Three pieces, each small enough to replace later:

1. **Android agent** (`native/android-agent`, Kotlin): an instrumentation test (`AgentServer`)
   started with `adb shell am instrument`. It serves one JSON command per line on a device port
   (6790), reached through `adb forward`, and uses UiAutomator for find, tap, type, keys, app
   launch/terminate and screenshots.
2. **iOS agent** (`native/ios-agent`, Swift, XcodeGen): a UI-testing bundle whose one test listens
   with `NWListener` (device port 8300, reached through `iproxy`) and answers the same commands
   with `XCUIApplication`, `XCUIScreen` and `XCUIDevice`. It is started with
   `xcodebuild test-without-building`, the host-initiated path that works on iOS 17+ (ADR-0006).
3. **Node runtime** (`crates/xenon-node/src/native`): `xenon-node run-test <test.yaml> --udid …`
   installs and starts the agent, runs the steps, and writes `timeline.json` plus PNG evidence.
   Waits, retries and assertions live only here; the agents never wait, they find or act once and
   report. `element_not_found` and `stale_element` are retried until the step's timeout
   (default 10 s, 250 ms polling); any other error ends the step at once.

Both agents speak the same commands (`info`, `find`, `tap`, `type`, `launchApp`, `terminateApp`,
`currentApp`, `pressKey`, `screenshot`) and replies (`status`, stable `code`, `agentMs`), so the
runtime has one code path for both platforms.

The iOS agent reuses the input runner's App ID (`dev.xenon.InputAgent`) because a free Apple team
can register only ten App IDs a week. `xcodebuild test-without-building` reinstalls whichever
runner it starts, so the two take turns on a device and cannot run on it at the same time.

## Results (2026-11-21)

`examples/xenon-tests/android-settings-search.yaml` on a Pixel 9 Pro XL (Android 17): passed 4 of 4
runs in 4.4–5.3 s, plus 2.2–3.3 s to install and start the agent. It launches Settings, taps
"Search Settings", types "battery", waits for a "Battery" result, takes a screenshot and presses
back and home.

`examples/xenon-tests/ios-settings-about.yaml` on an iPhone 17 Pro Max (iOS 27.2): passed 3 of 3
runs in 9.0–9.1 s, plus 4.0–4.7 s to start the agent. It launches Settings, taps General (by
identifier) and About (by text), checks that "Version" is visible, takes a screenshot and presses
home.

Per command, measured on the host; transport adds 3–10 ms to the time spent in the agent:

| Command        | Android    | iOS                |
| -------------- | ---------- | ------------------ |
| find (miss)    | —          | 50 ms              |
| find (hit)     | 5–15 ms    | 280–550 ms         |
| tap by locator | 180–210 ms | 700 ms–1.4 s       |
| type           | 550–800 ms | —                  |
| launchApp      | ~1 s       | 1.3 s (2.4 s cold) |
| screenshot     | 410–470 ms | 85–100 ms          |
| pressKey home  | ~560 ms    | ~470 ms            |

## What the proof found

- **Read before you click.** UiAutomator throws `StaleObjectException` when an element is read
  after a click that changed the screen, which reported a tap that had already happened as
  failed. The Android agent now describes the element first and clicks its centre.
- **"Not confirmed" is not "not sent".** `UiDevice.pressBack()` returns false when it cannot see
  the UI change, for example when back only closes the keyboard. The agent reports
  `confirmed: false` instead of an error.
- **Floating bars hide hittable rows on iOS.** Settings' floating search field covers the last
  visible row while XCTest still calls the row hittable, so the tap lands on the field. The iOS
  agent scrolls an element in the bottom 15% of the screen up before tapping it. This costs about
  3 s on the step (a slow swipe) and is a stopgap until the runtime's `scroll` action exists.
- **Apps resume where they were.** `launchApp` brings back the last screen, so tests start with
  `terminateApp`. Setup and teardown blocks (AUT-021) should make this the default.

## Consequences

- The engine works without Appium on both platforms; ADR-0009's direction stands.
- Next (tasks.md): the Hub↔Node automation channel and executions (XEN-121/122), so tests run on
  leased devices from the API rather than only a local CLI; the `scroll`, `swipe` and predicate
  locators; the element inspector, which needs a `tree` command in both agents; an agent
  conformance suite run against both platforms.
- iOS element types are reported as raw `XCUIElement.ElementType` numbers for now.
- Agents are installed on every run. Keeping them installed, and versioning them against the Node,
  is still open.
