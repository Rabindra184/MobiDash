# ADR-0008: Appium sessions through the Hub, over a tunnel the Node opens

Status: accepted, 2026-11-21

Superseded in part by XEN-070 (2026-11-29): the xenon-orchestrator Appium plugin left this
repository with `packages/node`; `XENON_APPIUM_ARGS` still loads any plugin installed with Appium.

## Context

Test suites speak WebDriver to an Appium server. The Hub decides which device a test gets, but in
the hybrid model (hosted Hub, customer-run Nodes) the Hub cannot open connections to Nodes: they
sit behind NAT or a firewall and only connect outbound.

## Decision

- Clients point their remote URL at `http://<hub>/wd/hub`, authenticating with the API key as the
  `X-Xenon-API-Key` header or as the basic-auth password.
- `POST /session` leases a matching device through the session queue (waiting up to
  `xenon:queueTimeoutMs`, default 5 minutes), then sends the Node `automation.start` carrying the
  lease's fencing token. The Node refuses it unless that is the device's current lease.
- The Node starts Appium for that session on a free local port and opens an outbound WebSocket to
  `/ws/nodes/tunnel/<id>` authenticated with its credential. The Hub forwards each WebDriver request
  over it as a `TunnelRequest`; the Node answers from Appium. Only `/session...` and `/status` paths
  are forwarded.
- Capabilities are pinned to the leased device (`appium:udid`), with `UiAutomator2` or `XCUITest`
  as the default driver. Appium's session id is the client's session id.
- Every command renews the lease (at most every 30 s). Quitting the session, losing the tunnel, or
  the lease running out stops Appium on the Node, ends the lease and closes the `Session` row
  (success on quit, failed otherwise).

## Consequences

- The Hub never connects to a Node, so this works for the hosted model unchanged.
- One Appium process per session keeps sessions isolated; Appium start-up costs about 2 s.
- The Node can run Appium with plugins (`XENON_APPIUM_ARGS`, e.g. the xenon-orchestrator plugin).
- Verified on a Pixel 9 Pro XL: session in 8 s, page source, screenshot, quit freeing the device.
- Appium leads its own process group, guarded by a watchdog shell that reads a pipe only the Node
  holds (`crates/xenon-node/src/process_tree.rs`, XEN-056). When the session ends, the Node stops,
  or the Node is killed outright, the watchdog sends the group SIGTERM (Appium deletes its
  sessions, removing its forwards and on-device server), then SIGKILL after 10 s. A device cleanup
  waits until the tree has gone. Helpers that leave the group on purpose, like the shared adb
  server, are untouched. Verified on the Pixel for quit, a Hub-ended lease, Node SIGTERM and
  `kill -9`; the watchdog's tests pass under bash, dash and busybox `sh`. Not yet verified with
  chromedriver; Windows Nodes only kill Appium itself.
- Not yet: per-run video and failure screenshots stored as artifacts.

## iOS sessions (XEN-051, 2026-11-24)

- **The Node starts WebDriverAgent, not Appium.** Appium's XCUITest driver spawns `xcodebuild`
  with `detached: true` (`appium-webdriveragent`'s `xcodebuild.js`), so it leads a process group
  of its own and the watchdog above would never reach it; and on iOS 27 a runner launched by
  bundle id does not start (ADR-0006). For an iOS `automation.start` the Node runs
  `xcodebuild test-without-building` with a prebuilt xctestrun (`XENON_IOS_WDA_XCTESTRUN`, built by
  `native/ios-wda/build.sh` from the WebDriverAgent bundled with the installed driver, bundle id
  `com.xenon.WebDriverAgentRunner`, separate from the input runner's) and an `iproxy` forward, on
  free ports, each as its own watched process tree, at the same time as Appium. Appium gets the
  runner's URL as the default capability `appium:webDriverAgentUrl` and only connects to it
  ("Do not stop xcodebuild nor XCTest session since the WDA session is managed by outside this
  driver"). Ending the session stops Appium first, then the runner and the forward.
- **The Hub drops a client's `webDriverAgentUrl` and `udid`,** at the top level and inside
  `appium:options`. Appium lets client capabilities override defaults, and lifts what is in
  `appium:options` over the top level, so a client could otherwise point its session at another
  session's runner or at another device on the same Node (the nested `udid` was open before this
  change).
- Without `XENON_IOS_WDA_XCTESTRUN` the Node neither lists `automation.start` for an iPhone
  (ADR-0019) nor accepts it, rather than let Appium start an unguarded `xcodebuild`. A locked iPhone is reported at once: `xcodebuild` would otherwise wait
  for an unlock without end ("Unlock iPhone to Continue"). Lab phones need Auto-Lock off.
- Cleanup keeps the runner installed (every `.xctrunner` bundle is kept, ADR-0013).
- **Verified** on an iPhone 17 Pro Max, iOS 27.2.1, Xcode 26.6, Appium 3.1.1, XCUITest driver
  10.9.0 (WebDriverAgent 10.2.3), through a Hub on its own Postgres: session created in 8–9 s
  (18 s the first time), page source of Settings, screenshot, find by accessibility id, quit in
  1.4 s. A client's `appium:webDriverAgentUrl` was ignored. `ps` showed no Appium, `xcodebuild`,
  `iproxy` or watchdog left after a quit, after a Node SIGTERM with a session open (gone within
  15 s), and after `kill -9` of the Node with a session open (gone within 3 s); after the
  `kill -9` the device came back through `CLEANUP` and served a new session. A failed start (the
  phone locked) left nothing behind either.
- **Also verified** (same hardware, after the `appium:options` and capability changes):
  - The iPhone lists `automation.start` with `XENON_IOS_WDA_XCTESTRUN` set.
  - A Hub-ended lease (`DELETE /xenon/api/v1/sessions/:id`) stopped Appium, `xcodebuild` and
    `iproxy` and cleaned the device back to `AVAILABLE`; the client then gets `invalid session id`.
  - A lost tunnel (the Hub killed with `kill -9`, session open): the Node saw the reset at once and
    nothing was left 15 s later, with the Node still running. The device stays `LEASED` until the
    lease's 10-minute TTL runs out (ADR-0004: a lost connection alone never frees a device), then
    comes back `AVAILABLE`.
  - A full session while a dashboard viewer held a stream, so the input runner (port 8200) and
    WebDriverAgent ran side by side: both worked and the stream kept about 40–60 messages a second.
  - An Android session (Samsung SM-G965F, Settings) through the same changed code.
- Not checked: whether the runner app keeps running on the phone after a `kill -9` (the next
  session started normally); several iPhones on one Mac. (Simulators: ADR-0039.)
