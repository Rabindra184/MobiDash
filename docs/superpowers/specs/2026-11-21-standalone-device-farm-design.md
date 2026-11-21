# Xenon standalone device farm — design

Status: approved 2026-11-21. Supersedes the "wraps Appium" direction in `docs/design.md` where
the two conflict; that document stays as the record of the current TypeScript implementation.

## Intent

Turn Xenon from an Appium plugin into an independent mobile device farm: teams reserve, view,
manually control and automate physical iOS and Android devices from one Hub, across several
Node hosts, with evidence captured for every run. Appium becomes one automation adapter, not
the architecture.

## Goals

- Device ownership decided by Postgres leases with fencing tokens; no double allocation.
- Screen streaming that never depends on WebDriverAgent.
- Manual control and automation with separate, arbitrated ownership.
- A Node failure never takes down the Hub or other Nodes.
- Appium tests keep working through a compatibility adapter.

## Non-goals (for now)

- A Rust Hub, Hub high availability, Kubernetes operator.
- WebRTC and a media gateway.
- Native XCTest / UiAutomator runners replacing Appium.
- New AI features. Existing healing and AI commands stay in the Appium plugin unchanged.
- Multi-tenant organizations, SSO, RBAC (phase 5).

## Anti-goals

- A second half-wired codebase. Every phase ends with something that runs against real devices.
- Committing to an iOS streaming or input design before it is measured on hardware.
- Rewriting working TypeScript in Rust for its own sake.

## Constraints

- One builder, new to Rust.
- Physical iOS Nodes must be macOS hosts; Linux hosts can serve Android only.
- XCTest is the only supported route to iOS UI automation; Rust does not replace it.
- The legacy plugin at `../xenon` is read-only reference; code is ported, never edited there.

## Approaches considered

1. **Full Rust greenfield** (the blueprint as written). Cleanest end state. Re-implements auth,
   leases, dashboard API and MCP that already exist, and is the longest path to a usable farm
   for one person learning Rust.
2. **Stay in TypeScript.** Fastest to a working farm. Keeps device supervision and media
   handling in Node.js, where subprocess control and backpressure are weakest.
3. **Rust Node, TypeScript Hub** — chosen. Rust is used where it pays most (per-device
   supervision, scrcpy, media), the Hub reuses existing TypeScript and Prisma. Cost: two
   languages and a protocol that must be defined language-neutrally.

## Decisions

| Area                  | Decision                                                                        | Record        |
| --------------------- | ------------------------------------------------------------------------------- | ------------- |
| Languages             | Rust Node, TypeScript Hub                                                       | ADR-0001      |
| Media transport       | H.264 over WebSocket, WebCodecs in the browser; WebRTC deferred                 | ADR-0002      |
| Hub↔Node protocol     | Plain WebSocket, versioned JSON envelope, JSON Schema as source                 | ADR-0003      |
| Device ownership      | Postgres leases, fencing tokens, one active lease per device                    | ADR-0004      |
| Node identity         | Enrollment token → per-node credential over TLS; mTLS in phase 5                | ADR-0003      |
| Automation            | `AutomationDriver` contract; Appium adapter is the only implementation at first | —             |
| iOS capture and input | Undecided until the phase 0 spikes report                                       | ADR to follow |

## Phases

0. **Spikes** on real devices, in `spikes/`: iOS capture without WDA (S2), iOS input separate
   from automation (S3), Android scrcpy video and control from Rust (S1). Order S2, S3, S1.
1. **Hub control plane**: `Node` and `DeviceLease` tables, device state machine, transactional
   allocation, protocol v1 at `/ws/nodes`, fake Node harness, real-Postgres tests.
2. **Rust Node agent**: supervisor, Hub client, discovery, Android and iOS media adapters,
   recording and artifact upload.
3. **Remote control and arbitration**: control lease, state table, dashboard remote-control
   screen.
4. **Automation execution**: Appium adapter behind the Hub, executions, artifacts, timeline.
5. **Enterprise and hardening**: organizations, RBAC, OIDC, audit, mTLS, tracing, retention,
   fault injection.

First usable point: end of phase 3 for Android; iOS at the same point if the phase 0 gate passes.

## Phase 0 exit gate

Pass bar for S1 and S2: 30 FPS sustained, under 150 ms latency on LAN, automatic recovery after
USB replug, no disruption of a concurrent automation session.

- S2 works WDA-free but below the bar (15 FPS or more): ship it and publish the measured figure.
- No WDA-free iOS capture works: stop and re-decide with the product owner. Options are keeping
  WDA MJPEG for iOS, or a first release with Android live view and iOS automation only.
- S3 finds no independent input path: one WDA runner is shared, and manual input is gated by a
  control lease that pauses automation.

## Left to the builder

- Crate layout inside `crates/xenon-node`, error handling style, choice of journal format.
- Exact lease table columns beyond those named above.
- Dashboard layout of the remote-control screen.
- Which pieces of legacy `src/services/lease/` are ported versus rewritten; six of its 21 files
  depend on typedi or Appium types and need untangling.
