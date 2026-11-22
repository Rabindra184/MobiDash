# Architecture

## Shape

```
 Browser (dashboard)      Test client (Appium)            CI / scripts
        │  REST + WS               │  WebDriver                 │  REST
        ▼                          ▼                            ▼
┌──────────────────────────────── Hub (TypeScript) ─────────────────────────────────┐
│  REST /xenon/api/v1/*   /wd/hub   /xenon/api/reservation   /xenon/api/devices     │
│  NodeGateway ── DeviceRegistry ── LeaseService ── SessionQueue/LeasedSessionService│
│  StreamRelay (viewers ⇄ media)   AutomationService (WebDriver ⇄ tunnel)            │
│  DeviceAdminService   SessionHistory   ReservationManager                          │
└───────────────────────────────────────┬───────────────────────────────────────────┘
                                         │ PostgreSQL (source of truth)
             Node connects OUT ──────────┤ /ws/nodes  /ws/nodes/media/:id  /ws/nodes/tunnel/:id
                                         │
┌───────────────────────────── Node (Rust, per host) ──────────────────────────────┐
│  Hub client ── LeaseBook (fencing) ── Streams ── Automation (Appium per session)   │
│  Discovery: adb track-devices │ idevice_id (macOS)                                 │
│  Android: scrcpy-server (video + control)                                          │
│  iOS: XenonCapture.app (video) + input runner (XCTest)                             │
└───────────────────────────────────────────────────────────────────────────────────┘
        USB                                   USB
   Android phones                        iPhones (macOS hosts only)
```

The Hub decides which device should be used; the Node decides how to talk to it; Appium (run by
the Node) decides how automation commands execute; the Hub relays media and WebDriver traffic so
viewers and clients never reach a Node.

## Hub modules (`packages/hub/src`)

| Module                                                                                             | Responsibility                                                                               | Status                          |
| -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ------------------------------- |
| `node-gateway/NodeGateway`                                                                         | `/ws/nodes`: enrollment, per-Node credentials, heartbeats, acked commands with deadlines     | Built                           |
| `node-gateway/DeviceRegistry`                                                                      | Applies inventory snapshots to the device state machine                                      | Built                           |
| `lease/LeaseService`                                                                               | All leases: acquire (LRU, filters), reserve, renew, release, expiry sweep, fencing           | Built                           |
| `session/SessionQueue`                                                                             | `session_requests`: persisted queue, `SKIP LOCKED` claims, deadlines, crash recovery         | Built                           |
| `session/LeasedSessionService`                                                                     | Serves the queue: lease → `lease.grant` → session; retries; renew; end                       | Built                           |
| `session/SessionHistory`                                                                           | Dashboard `Session` rows for v1 sessions                                                     | Built                           |
| `device/DeviceAdminService`                                                                        | Maintenance, quarantine, automatic quarantine after failed grants                            | Built                           |
| `reservation/ReservationManager`                                                                   | Reservations as `RESERVATION` leases                                                         | Built                           |
| `stream/StreamRelay`                                                                               | One stream per device, fan-out to viewers, GOP cache, lease-gated input                      | Built                           |
| `automation/AutomationService`                                                                     | `/wd/hub`: lease, start Appium on the Node, forward WebDriver over a tunnel                  | Built                           |
| `routers/*`                                                                                        | HTTP surface (`docs/spec/api-contracts.md`)                                                  | Built                           |
| `web/`                                                                                             | React dashboard (Vite, Tailwind)                                                             | Built (remote control; history) |
| Legacy: `allocation/DeviceAllocator`, `node-registry`, `session/SessionRouter`, Socket.io `/nodes` | Previous in-memory path                                                                      | To be retired                   |
| `auth/*`, `routers/auth`, `routers/identity`                                                       | Principal resolver, users, sessions, roles, API keys, organisation scoping (ADR-0011)        | Built                           |
| `audit/*`, `routers/audit`                                                                         | Append-only organisation-scoped audit trail, emitted by services; read and export (ADR-0014) | Built                           |
| `artifacts/*`, `routers/v1-artifact`                                                               | Artifact rows, presigned uploads for Nodes, verified storage, signed downloads (ADR-0012)    | Built (no producer yet)         |
| Recordings                                                                                         |                                                                                              | Planned                         |

The Hub is a modular monolith. All modules that decide ownership work against Postgres with
row locks, so several Hub processes can run against one database; HA deployment is still Planned.

## Node (`crates/xenon-node/src`)

| Module          | Responsibility                                                                              |
| --------------- | ------------------------------------------------------------------------------------------- |
| `hub.rs`        | Connection loop, enrollment, heartbeats, inventory, command dispatch, reconnect with jitter |
| `leases.rs`     | `LeaseBook`: fencing checks, duplicate replay, current lease per device                     |
| `state.rs`      | Persisted identity and newest tokens (0600 JSON file)                                       |
| `adb.rs`        | Android discovery (`adb track-devices`), audio capture probe on attach                      |
| `ios.rs`        | iOS discovery (`idevice_id`), capture helper launch, input runner, gesture building         |
| `scrcpy.rs`     | scrcpy 5.0.1 protocol: server launch, frames, control messages, audio-only sessions         |
| `stream.rs`     | Streams per device: source by platform, media channel, input dispatch                       |
| `automation.rs` | Appium per session, tunnel client                                                           |
| `http.rs`       | Minimal local HTTP client                                                                   |
| `audio/`        | Call audio (ADR-0016): capture, `dumpsys audio`, marker/DTMF/VAD matching, whisper, WAV     |
| `native/`       | Native automation runtime: test format, role lanes and barriers, agents, audio steps        |

Each long-lived activity is its own task with bounded channels. Frame reading runs in a dedicated
task because it is not cancellation-safe. External tools run as supervised child processes killed
on drop.

## Native components

- `native/ios-capture` → `XenonCapture.app`: launched through LaunchServices so macOS grants it its
  own camera permission; streams H.264 to the Node over a localhost socket.
- `native/ios-input-runner/build.sh` → the input runner xctestrun, started per stream with
  `xcodebuild test-without-building` plus `iproxy`.

## Key flows

**Node enrollment.** Node → `node.hello{enrollment_token}` → Hub creates `nodes` row, returns a
credential once → Node stores it → later connections present `node_id + credential`.

**Lease a device.** Client → `POST /xenon/api/v1/sessions` → `session_requests` row → dispatch
claims it → `LeaseService.acquire` (transaction, `FOR UPDATE SKIP LOCKED`) → `lease.grant{token}` to
the Node → Node checks token, persists it, acks, confirms the device → session `ALLOCATED`.

**Watch and control.** Browser → `/xenon/api/v1/devices/:udid/screen` → `StreamRelay` sends
`stream.open` → Node starts scrcpy or the capture helper and opens `/ws/nodes/media/:id` → frames fan
out to viewers. Input from a viewer whose session holds the lease is forwarded with the lease token;
the Node checks it again.

**Automated test.** Client → `POST /wd/hub/session` → lease (queue) → `automation.start{token}` →
Node starts Appium and opens `/ws/nodes/tunnel/:id` → Hub forwards `POST /session` and every later
command → `DELETE /session/:id` stops Appium and ends the lease.

## Deployment

- **Today:** Hub + Postgres (+ MinIO for artifacts in `docker-compose.yml`) via `docker/` compose files; Nodes run on macOS (Android + iOS) or Linux
  (Android) hosts with `XENON_HUB_URL` and an enrollment token.
- **Planned:** HA Hub replicas behind a load balancer;
  hosted Hub for the hybrid model with tenant isolation.

## Design decisions

See `docs/adr/`. The ones that shape everything: ADR-0001 (Rust Node, TS Hub), ADR-0003 (protocol
v1), ADR-0004 (Postgres leases with fencing), ADR-0008 (automation over a Node tunnel).
