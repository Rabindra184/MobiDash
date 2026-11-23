# ADR-0008: Appium sessions through the Hub, over a tunnel the Node opens

Status: accepted, 2026-11-21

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
  `kill -9`; the watchdog's tests pass under bash, dash and busybox `sh`. Not yet verified on iOS
  (WebDriverAgent, `xcodebuild`) or with chromedriver; Windows Nodes only kill Appium itself.
- Not yet: per-run video and failure screenshots stored as artifacts; iOS sessions need Appium's
  WebDriverAgent to start, which on iOS 27 requires an `xcodebuild`-launched runner (ADR-0006).
