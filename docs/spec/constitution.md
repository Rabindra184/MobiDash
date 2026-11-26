# Constitution

The principles every change must respect. They come from the product blueprint, the ADRs and what
we learned on real hardware. Changing one of them needs an ADR, not a pull request comment.

## Architecture

1. **The Hub decides, the Node does.** The Hub chooses which device serves which user or test and
   records it. The Node talks to devices. No Hub component touches a USB device; no Node decides
   ownership.
2. **Postgres is the source of truth for ownership.** A `device_leases` row is the only statement of
   who owns a device. In-memory caches, Redis or Node state never grant a device (ADR-0004).
3. **Fencing tokens guard every ownership-bearing command.** Each lease has a monotonic token. A
   Node refuses a command whose token is older than the newest it has seen for that device, and
   persists the newest token before acknowledging (ADR-0003, ADR-0004).
4. **Nodes connect outbound only.** The Hub never opens a connection to a Node. Control, media and
   automation all ride on connections the Node opens (ADR-0003, ADR-0002, ADR-0008). This is what
   makes a hosted Hub with customer-run Nodes possible.
5. **The device state machine is the only way state changes.** Connection (is it reachable?) and
   operation (what is it doing?) are separate concerns. Every lifecycle change goes through
   `DeviceStateMachine`; a missing heartbeat alone never frees a device.
6. **Streaming never depends on WebDriverAgent.** Android uses scrcpy; iOS uses CoreMediaIO capture.
   WDA screenshots or MJPEG are not a streaming path (ADR-0006).
7. **Manual control and automation have separate ownership contracts.** Viewing needs no lease;
   input needs the device's lease; automation runs under its own lease. A test never resumes
   automatically after someone else touched the device.
8. **Xenon owns its automation engine.** The public automation model, command protocol, runtime
   and platform agents are Xenon's; Appium, Maestro and similar frameworks are never required.
   WebDriver at `/wd/hub` is a compatibility adapter (ADR-0008, ADR-0009).
9. **One protocol, one source.** `proto/node-v1/protocol.schema.json` defines every Hub↔Node message.
   TypeScript types are generated; Rust types are checked against the same fixtures.
10. **Modular monolith before services.** The Hub is one deployable with clear module boundaries.
    Split a module out only when a measured need requires it (blueprint ADR-012).

## Reliability

11. **Every failure mode has a defined outcome.** Node crash, Hub restart, USB unplug, lost tunnel,
    expired lease: each has a tested behaviour (`docs/spec/device-lifecycle.md`,
    `docs/spec/testing-strategy.md`).
12. **Retries never duplicate effects.** Commands carry an idempotency key (`command_id`); a Node
    replays the stored result for a repeated id. A command whose outcome is unknown is fenced out
    by a newer lease, not retried blindly.
13. **Bounded everything.** Queues, caches, buffers and per-viewer backlogs have limits; a slow
    consumer is dropped, not buffered without end.
14. **Clean up what you start.** Subprocesses (scrcpy, Appium, capture helper, xcodebuild, iproxy)
    and port forwards are stopped on session end, disconnect and SIGTERM.

## Security

15. **Least access by default.** Every API needs authentication; Node credentials are per Node and
    stored hashed; only WebDriver paths are forwarded to Appium; no remote shell. A Node connects
    to targets for a phone only when its session asked for network capture, and then only to
    public addresses (ADR-0034).
16. **Every resource will be organisation-scoped.** New tables carry `organization_id` from the start
    even before multi-tenancy is enforced (`docs/spec/security.md`).
17. **No secrets in logs, URLs we build, or fixtures.**

## Engineering

18. **Prove risky ideas on hardware before building on them.** Spikes live in `spikes/`, end in an
    ADR with measurements, and are rewritten rather than promoted.
19. **A feature is done when it is tested at the level it can fail.** Unit tests for rules, Postgres
    tests for ownership and queueing, real-device runs for device I/O. Say what was not verified.
20. **Specs change with the code.** A change that alters behaviour described in `docs/spec/` updates
    the spec in the same commit.
