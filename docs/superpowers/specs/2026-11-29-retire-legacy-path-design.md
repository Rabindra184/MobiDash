# Retire the legacy path (XEN-070): audit and design

Status: draft for approval. Nothing has been deleted. Audit date 2026-11-29, by grep and spot reads;
no tests or Prisma drift check were run for the audit.

## Intent

Xenon is a new project that has never been deployed. It is built by comparing against the original
`xenon` plugin, and every capability of that plugin must exist and work here. The TypeScript path that
predates protocol v1 and the Rust Node (Socket.io `/nodes` and `/dashboard`, `NodeRegistry`,
`DeviceAllocator`, `SessionRouter`, the legacy routers, `packages/node`, and the legacy parts of
`@xenon/core`) is dead weight and a security gap (spec/security.md gap 10). Retire it so that the
dashboard and APIs use v1 only (XEN-070's acceptance line).

## Goals, non-goals, anti-goals

- Goal: remove the legacy path completely, in reviewable stages, with tests green after each.
- Goal: no capability disappears silently. Each one is ported first, or recorded as a gap in
  `docs/spec/feature-catalogue.md` before its code goes.
- Non-goal: new product features beyond what is needed to close the "port first" gaps below.
- Non-goal: changing the plugin-compat surfaces: `/xenon/api/reservation`, `/xenon/api/v1/sdk` and
  `/xenon/api/sdk`, `/xenon/api/healing`, `/wd/hub`, `/xenon/mcp`, `pluginCompat.ts`.
- Anti-goal: deleting `packages/node` or a Hub file because it "looks unused" without the evidence in
  this document.
- Non-goal: retiring `XENON_NODE_TOKEN` (see calls below).

## Constraints

- AGENTS.md rules apply: route changes update `packages/cli/openapi/xenon-v1.yaml`; a new v1 route
  needs an isolation-matrix row and route-inventory coverage; Prisma changes need a migration and an
  empty drift check; lease, queue and gateway changes need the real-Postgres suites.
- Device I/O is not touched by this change; no real-device run is required.

## Audit result

### `packages/node` (legacy agent and Appium plugin)

Everything the running legacy agent did has a documented replacement (Rust Node, Hub v1,
`pluginCompat.ts`, Hub-side vision ADR-0041 and healing ADR-0031, dashboard inspector ADR-0042).
"Ported" means the replacement exists, not that behaviour was diffed function by function. Dead code
in the package, never wired: `AndroidAppProfiler`, `NetworkConditioningService`,
`ResourceIsolationService`, `ChromeDriverManager`, `IosTracker`, `WdaBackedIosManager`.

Gaps (not on the current path):

| Capability                                | Decision                                                               |
| ----------------------------------------- | ---------------------------------------------------------------------- |
| Healing tiers 3 to 5 and `healed_*` ids   | already recorded (ADR-0031, XEN-186); no action                        |
| Clipboard write (CTRL-014)                | already recorded; no action                                            |
| Remote lock / unlock                      | defer; add a catalogue line                                            |
| List installed apps                       | defer; add a catalogue line                                            |
| Remote shell                              | deliberate (constitution 15)                                           |
| Node HTTP health endpoint                 | defer; liveness is `nodeIsUp`; add a catalogue line                    |
| Resource isolation, ChromeDriver pre-sync | never wired; add a catalogue line under mobile-browser/noisy-neighbour |

### Hub

Nothing on the v1 or plugin-compat path imports the legacy classes; the coupling is wiring in
`server.ts` and `index.ts`. Gaps to close before deletion:

| Gap                                                                                                                                                    | Resolution                                                                                                                                             |
| ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Device block, unblock, quarantine, unquarantine and tags exist only at `/xenon/api/devices/:udid/*` (`device-mgmt.router.ts`); the dashboard uses them | Port to v1 routes (OpenAPI, isolation-matrix rows), then delete the legacy router and `legacyGuard` exemptions                                         |
| `cleanupZombieSessions` (startup) is the only recovery of `running` `Session` rows after a crash, and it also fails live v1 sessions                   | Replace with recovery in `SessionHistory` driven by leases; remove the old call                                                                        |
| Explicit builds API (`POST /xenon/api/builds`, `/:id/end`)                                                                                             | See open question 1                                                                                                                                    |
| Dashboard live events: node connect/disconnect and healing events exist only on Socket.io                                                              | Add a node event to `/v1/events`; healing events are deferred (Overview panel simply does not show them; catalogue line)                               |
| Socket.io `/dashboard` also carries credential revocation (`Revocation`, `SocketRecheck`, `socketAuth`) and the dashboard's "connected" state          | Confirm `/v1/events` re-checks and closes on revocation (it re-checks every 10 s); re-home revocation tests; connected state = the NDJSON stream state |
| Legacy app upload used local disk; v1 needs S3                                                                                                         | Accept: artifact storage is required for the app library; document it                                                                                  |
| `WebConfig` store, `video`/`control` stream-token targets, `/dashboard/*` sub-resources                                                                | No consumer; replaced by v1 (`/commands`, `device_log` artifacts, `/recording`, `/metrics`, `/screen`). Delete                                         |

Legacy-only Prisma models: `App`, `PendingSession`, `WebhookConfig`, `WebhookDelivery`, `WebConfig`,
`SessionLog`, `Log`, `Profiling`, `CLIArgs`, `LocatorEtalon`, plus `Session.videoRecording*` and
`isProfilingAvailable`, and `Device.busy|offline|userBlocked|nodeId`. `Build` is shared and stays;
`Device.tags` stays until the device-maintenance port lands.

### Dashboard (`packages/hub/web`)

Small: `realtime.ts` (Socket.io), `fetchSessions` and `fetchBuilds` and `useSidebarCounts` (legacy
`/xenon/api/dashboard/*`), the `LEGACY_ROUTES` gate in `App.tsx`, the `/socket.io` dev proxy, dead
`useDashboardEvent`, `fetchSessionCommandLog` and `src-legacy/`. Switch to `/v1/sessions`,
`/v1/builds`, `/v1/events`.

### `@xenon/core`

Keep: `device/DeviceStateMachine`, `protocol/`, `logger`, `db`, telemetry init/shutdown. Legacy-only
and removable once their users go: `events/` (Socket.io contracts, `EventBus`, `WebhookEventTypes`),
`constants/control-endpoints`, `enums`, `interfaces`, `types/control|stream`, `di`, `process`,
`device-managers`, `healing`, `ai/AiService` (and `hub/src/services/AIService.ts`), the legacy trace
helpers.

### Outside `src`

Docker (`node.Dockerfile`, `docker-compose.multi.yml`, `smoke-test.sh`), `.github/workflows/docker.yml`
and `release.yml` (`@xenon/node` publish), the lockfile, `socket.io`/`socket.io-client` in the Hub,
docs (README, AGENTS.md, `docs/legacy-path.md`, deployment guides, spec files, ADR notes), and the
tests listed below.

## Approaches (decided)

1. Audit first, then delete in stages: chosen by the user. 2. One big delete: rejected (silent
   loss, unreviewable). 3. Keep `packages/node`, remove only Hub wiring: rejected (dead package).

## Plan of stages (each one green before the next)

0. Record gaps in the catalogue; mark XEN-070 in progress.
1. Port first: v1 device-maintenance routes; session recovery in `SessionHistory`; node event on
   `/v1/events`; the builds decision.
2. Dashboard off the legacy path: v1 data for sessions, builds and counts; `realtime.ts` on
   `/v1/events` only; drop the `legacy:access` route gate, Socket.io dev proxy and dead code.
3. Hub: split the mixed wiring block in `server.ts` (keepers: reservation, device admin, health),
   then delete the legacy routers, services, dashboard Socket.io namespace, `/nodes` namespace,
   control proxy, legacy webhook dispatcher, and the `video`/`control` stream-token targets. Re-home
   revocation. Update route-inventory, isolation-matrix, legacy-access, credentials tests; delete the
   legacy-only specs (about 30). Remove `socket.io` dependencies.
4. Delete `packages/node` and its 16 specs; rewrite Docker (Rust Node image or drop the Node
   service), smoke test, workflows, release publish; regenerate the lockfile.
5. Delete the legacy parts of `@xenon/core`.
6. Prisma: one migration dropping the legacy tables and columns; drift check empty.
7. Docs: delete `docs/legacy-path.md`, edit AGENTS.md, README, deployment guides, spec and ADR notes;
   mark XEN-070 done.

## Calls I made (correct any of these)

- Keep `XENON_NODE_TOKEN` as the v1 shared enrollment into `org_default`; only reword its docs.
  Retiring it is a separate security change.
- Defer lock/unlock, installed-app list, Node health endpoint and healing live events as recorded gaps.
- Accept that app upload needs S3.
- Leave historical docs (`docs/design.md`, `docs/plans/*`) untouched.
- One pull request per stage, not one for everything.

## Decisions by the user (2026-11-29)

1. Explicit builds: drop `POST /xenon/api/builds` and `/:id/end`. v1 builds stay derived from
   `xenon:build`; fix the Builds page text.
2. Docker: replace the legacy Node image with a Rust Node image in `docker-compose.multi.yml`, the
   smoke test and `.github/workflows/docker.yml`.
3. The design, including the calls above, is approved.
