# ADR-0007: Spike S3 result — iOS manual input through a second XCTest runner

Status: proposed, 2026-11-21. Independence is shown, and a direct-synthesis path reaches the
screen in under 200 ms; live drag streaming is still open.

## Question

Can manual input reach an iPhone through a path separate from the automation session, so that
manual control does not go through Appium's WebDriverAgent?

## Method

Two XCTest runners on one iPhone 17 Pro Max (iOS 27.2, USB), both started from the Mac with
`xcodebuild`:

- **A, "automation"**: the existing WebDriverAgent, bundle id `com.xenon.WebDriverAgentRunner`,
  port 8100.
- **B, "input agent"**: the same WebDriverAgent source built under a second bundle id,
  `dev.xenon.InputAgent`, port 8200 (`TEST_RUNNER_USE_PORT=8200`,
  `TEST_RUNNER_MJPEG_SERVER_PORT=9200`).

Scripts: `spikes/ios-input/two_runners.py`, `spikes/ios-input/tune_latency.py`. B is stock
WebDriverAgent, not a purpose-built slim runner.

## Results

**Two XCTest sessions coexist.** Both runners stayed up as separate processes and answered
throughout; neither start-up disturbed the other.

**B's actions take effect and A observes them.** B launched Settings and A reported
`com.apple.Preferences` as the active app; B pressed Home and A reported `com.apple.springboard`.

**Running both under load caused no errors.**

|                                       | Calls | Errors | Median  | Max     |
| ------------------------------------- | ----- | ------ | ------- | ------- |
| A alone, 12 s (drags and screenshots) | 9     | 0      | 1957 ms | 2325 ms |
| B alone, 12 s (drags)                 | 6     | 0      | 2333 ms | 2364 ms |
| A, with B running, 25 s               | 17    | 0      | 2078 ms | 3758 ms |
| B, with A running, 25 s               | 12    | 0      | 2302 ms | 2720 ms |

**Latency per gesture is too high for live control.**

| Input runner configuration                                         | Time for one 0.1 s drag |
| ------------------------------------------------------------------ | ----------------------- |
| Stock settings, `/wda/dragfromtoforduration`                       | about 2050 ms           |
| `waitForIdleTimeout=0`, `animationCoolOffTimeout=0`, same endpoint | about 1020 ms           |
| Same settings, W3C `/actions` with an 80 ms move                   | about 480 ms            |

These are HTTP round-trip times: the WebDriver endpoints block until the gesture and its
settling waits finish.

### Fast path: direct event synthesis, fire-and-forget

The WebDriverAgent fork in use (`~/Workspace/WebDriverAgent`, with `FBGadsCommands` and
`XCUIDevice+Gads`) already has sessionless routes that hand an `XCSynthesizedEventRecord`
straight to `XCUIDevice.eventSynthesizer` and return without waiting. No new runner code was
written; the routes were measured on the input runner.

Latency here is measured end to end: from sending the request until the captured screen
(`ios-capture measure --no-encode --motion`, ADR-0006) first changes, on a still home screen,
10 swipes per mode (`spikes/ios-input/gesture_to_screen.py`).

| Path                                | HTTP round trip            | Request to visible change on host, median (range) |
| ----------------------------------- | -------------------------- | ------------------------------------------------- |
| Direct synthesis, `POST /wda/swipe` | 6–18 ms (54 ms first call) | 182 ms (130–204)                                  |
| W3C `/actions`, idle waits set to 0 | about 1100 ms              | 892 ms (716–1041)                                 |

- An idle `GET /status` round trip is 3–4 ms, so HTTP over the USB forward is not the cost.
- The "visible change" figure includes the capture path's own delay (about 50 ms host-side in
  ADR-0006) and the distance a finger must travel before the home screen starts to page. The
  on-device input delay is therefore lower than 182 ms, by an amount not measured separately.
- For comparison, Android through scrcpy measured 90–125 ms from touch to next frame
  (ADR-0005), without the capture-side delay included.
- A gesture is still submitted whole. Streaming pointer moves while the user drags (a touch
  held down across several requests) was not tried.

## Decision (provisional)

- Manual input on iOS goes through a dedicated Xenon input runner with its own bundle id, not
  through the automation session's WebDriverAgent. This satisfies the separation the blueprint
  asks for, and it means manual control works when no automation session exists.
- The control-lease arbitration from the design still applies: two runners can inject touches
  at the same time, so nothing on the device prevents manual input from colliding with a test.
- The input runner uses direct event synthesis that returns immediately, never the WebDriver
  gesture endpoints. Taps and completed gestures reach the screen in under 200 ms as seen on the
  host.
- The dashboard sends a gesture when the pointer is released (or in short segments), not as a
  live stream of moves, until held-touch streaming is proven.

## Open

- Streamed pointer moves: whether a touch can stay down across several synthesized records, so
  a drag follows the user's pointer live. Not tried.
- The fast routes come from a third-party WebDriverAgent fork. Its licence and maintenance need
  checking before shipping it; the alternative is a small Xenon-owned runner using the same
  XCTest calls.
- The fast path was measured with only the input runner running, not while the automation
  runner was also active.
- The CoreDevice/HID route from the plan was not explored.
- Signing at fleet scale: each runner needs a bundle id and provisioning profile per team. A
  personal Apple team allows 10 App IDs per 7 days and profiles expire after 7 days; a paid team
  is needed for a real lab. (Until then the Node renews the profiles itself: ADR-0022.)
- Both runners needed a host-initiated XCTest session (`xcodebuild`); see ADR-0006.
- Tested on one device and one iOS version only.

## Implementation (2026-11-21)

The Node starts the input runner (`xcodebuild test-without-building` with the runner's xctestrun,
plus `iproxy`) in the background when an iOS stream opens, and stops it when the stream ends. It
was ready in about 10 s on the iPhone 17 Pro Max. Touches from the dashboard are collected into
whole gestures: a short press becomes `/wda/tap`, a long one `/wda/touchAndHold`, a drag
`/wda/swipe` sent when the pointer lifts. Home maps to `/wda/homescreen`, the app switcher button to
`/wda/appSwitcher`, typed text to `/wda/type`. Verified from the dashboard: swiping between home
screen pages, tapping Calculator open, Home to close it.

Still open: live drag (the finger follows the pointer only after it lifts); Home does nothing when
already on the home screen; the runner is the third-party fork named above, signed with a personal
team profile that expires after 7 days.

### Process lifetime (2026-11-24)

`xcodebuild` and `iproxy` each run as a `ProcessTree` (XEN-056, `process_tree.rs`), not with
`kill_on_drop`, which acts only when the Node drops the handle. On the iPhone 17 Pro Max (iOS
27.2.1), a Node killed with `kill -9` used to leave both running, reparented to launchd and still
holding the device's XCTest session, for as long as anyone watched (30 s and more). Now the trees'
watchdogs end them within a second of a `kill -9` or a SIGTERM. When a stream ends, the Node
stops the runner and waits for both to exit (about 0.1 s after the Hub's 10 s idle close); a
stream that ends while the runner is still starting abandons the start, and the watchdogs end what
it had spawned (covered by a unit test only: on the device the runner was ready in 5–7 s, before
the Hub's idle close). If a cleanup is pressing Home through the runner at that moment, the runner stops
when the cleanup lets go of it. The capture helper needs none of this: it is launched by
LaunchServices (`open -W`), so it is not the Node's child, and it exits when its connection to
the Node closes, which a `kill -9` also does; both it and `open` were gone after the test.

A start now fails at once, not after 2 minutes, when `xcodebuild` exits early (an expired team
profile, which on a personal team happens every 7 days) or its output says the phone is locked;
the stream then stays view-only. On the iPhone, a missing xctestrun stood in for the expired
profile and the start failed in 2 s; the locked-phone path is unit-tested only, using the message
seen on hardware for WebDriverAgent (XEN-051).

### Landscape (2026-11-24, XEN-044)

The fast routes synthesize touches with no interface orientation, so they take portrait screen
points even when the content is turned; and this runner named both landscape directions
`LANDSCAPE`, though they need opposite mappings. A landscape stream's gestures therefore go
through the session's coordinate routes, which XCTest maps in the app's own coordinates (about
1.2 s a tap, against milliseconds on the fast path). A runner of our own could pass the real
interface orientation with the synthesized events and keep landscape fast.
