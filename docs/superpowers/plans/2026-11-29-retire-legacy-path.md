# Retire the legacy path (XEN-070) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove the pre-v1 TypeScript path (Socket.io `/nodes` and `/dashboard`, legacy Hub routers and services, `packages/node`, legacy `@xenon/core` modules, legacy Prisma tables) so the dashboard and APIs use v1 only, without losing any capability.

**Architecture:** Port the few capabilities that exist only on the legacy path onto v1 first, move the dashboard to v1, then delete layer by layer (Hub, Node package, core, schema, docs). Each task ends with a green `pnpm lint && pnpm test` and its own commit; one pull request per stage group.

**Tech Stack:** TypeScript (pnpm + Turborepo, mocha), Express, Prisma/Postgres, React dashboard (Vite), Rust Node (untouched), Docker, GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-11-29-retire-legacy-path-design.md` (the audit tables there name every file and Prisma model to delete or keep).

## Global Constraints

- Plugin-compat surfaces stay untouched: `/xenon/api/reservation`, `/xenon/api/v1/sdk` and `/xenon/api/sdk`, `/xenon/api/healing`, `/wd/hub`, `/xenon/mcp`, `automation/pluginCompat.ts`.
- Keep `XENON_NODE_TOKEN` as the v1 shared enrollment into `org_default`; only reword docs.
- A `/xenon/api/v1` route added or removed changes `packages/cli/openapi/xenon-v1.yaml` in the same commit (`pnpm --filter @xenon/hub exec mocha test/openapi/openapi-routes.spec.ts`); a new v1 route also gets a row in `test/integration/isolation-matrix.pg.spec.ts` and stays covered by `test/auth/route-inventory.spec.ts`.
- Device state changes only through `DeviceStateMachine`; leases only through `LeaseService`; every v1 service takes the organisation as a required argument; another organisation's resource is 404.
- Schema changes: edit `packages/core/prisma/schema.prisma`, add a migration, run `prisma:drift-check` (empty).
- Run the Postgres suites (`XENON_TEST_DATABASE_URL`, see AGENTS.md Commands) for any task touching leases, queueing, the gateway, auth/revocation or sessions.
- Commit messages: `type(scope): summary`. Never delete a file listed as "keep" in the spec. Before every deletion, `grep -rn` the symbol across `packages/*/src`, `packages/*/test`, `scripts`, `docker`, `.github`.
- Do not change `crates/` Rust code.

## Review Focus

- A Hub restart with a live v1 session: the session must stay `running` (today's `cleanupZombieSessions` wrongly fails it). Pinned in Task 2.
- A revoked API key or user with an open `/v1/events` stream: the stream must close within the 10 s re-check once Socket.io revocation is gone. Pinned in Task 5.
- A Hub with no Node connected and no `XENON_NODE_TOKEN`: it must boot and serve `/xenon/api/v1/*` after `/nodes` is gone. Pinned in Task 6.
- Another organisation's device on the ported maintenance routes: 404, never 403/200. Pinned in Task 1.
- A viewer role calling block/quarantine: 403. Pinned in Task 1.

---

### Task 0: Record the gaps and start XEN-070

**Files:**

- Modify: `docs/spec/feature-catalogue.md`, `docs/spec/tasks.md:83`

- [ ] **Step 1:** In `feature-catalogue.md` add one ⬜ line each (in the matching area, next to CTRL-014's style) for: remote lock/unlock, list installed apps, Node HTTP health endpoint, healing events in the live activity panel, resource isolation (`nice`/`taskpolicy`) and ChromeDriver pre-sync (mobile-browser testing).
- [ ] **Step 2:** In `tasks.md` set XEN-070 to 🟡 with "(audit and design 2026-11-29)".
- [ ] **Step 3:** Run `pnpm exec prettier --check docs/spec/*.md`; expected: pass. Commit `docs(spec): record legacy-retirement gaps`.

### Task 1: v1 device maintenance routes

**Files:**

- Modify: `packages/hub/src/routers/v1-device.router.ts`, `packages/cli/openapi/xenon-v1.yaml`, `packages/hub/web/src/api.ts:~1377-1403`, `packages/hub/web/src/screens/Devices.tsx:439`, `packages/hub/web/src/screens/Other.tsx:119`
- Test: `packages/hub/test/routers/v1-device-maintenance.spec.ts` (new), `packages/hub/test/integration/isolation-matrix.pg.spec.ts`

**Interfaces:**

- Produces: `POST /xenon/api/v1/devices/:id/block|unblock|quarantine|unquarantine` (no body, returns the device) and `GET|PUT /xenon/api/v1/devices/:id/tags` (`{ tags: string[] }`), all organisation-scoped through the existing `DeviceAdminService` (same methods the legacy `device-mgmt.router.ts` calls). Same permission the legacy routes require today (read `device-mgmt.router.ts` and `auth/principal.ts`).
- Consumes: `DeviceAdminService`, `DeviceBlockManager.updateTags/getTags` (`reservation/`).

- [ ] **Step 1:** Write failing specs: `blocks an available device of the caller's organisation`, `returns 404 for another organisation's device`, `returns 403 for a viewer`, `returns 409 while the device is leased`, `round-trips tags`.
- [ ] **Step 2:** Run `pnpm --filter @xenon/hub exec mocha test/routers/v1-device-maintenance.spec.ts`; expected FAIL (routes missing).
- [ ] **Step 3:** Add the routes in `v1-device.router.ts` delegating to the same services, resolving `:id` to the organisation's `Device.id` (not udid).
- [ ] **Step 4:** Add the OpenAPI operations with `x-xenon-permissions`, add isolation-matrix rows, point the dashboard calls and Other.tsx at the v1 paths.
- [ ] **Step 5:** Run the new spec, `test/openapi/openapi-routes.spec.ts`, `test/auth/route-inventory.spec.ts` and the isolation matrix (Postgres); expected PASS. Commit `feat(hub): v1 device maintenance routes`.

### Task 2: Session recovery on startup

**Files:**

- Modify: `packages/hub/src/session/SessionHistory.ts`, `packages/hub/src/index.ts:39`
- Test: `packages/hub/test/session/SessionRecovery.pg.spec.ts` (new)

**Interfaces:**

- Produces: `SessionHistory.recoverOrphans(): Promise<number>`: marks a `Session` row `running` as failed (reason `hub_restart`) only when it has no active `OWNERSHIP` lease (use `LeaseService`'s read side); returns the count. Called once at startup before the Hub listens, replacing `cleanupZombieSessions`.

- [ ] **Step 1:** Write failing Postgres specs: `leaves a running session with an active ownership lease running`, `fails a running session whose lease has expired`, `fails legacy rows with no lease and no v1 request`.
- [ ] **Step 2:** Run it; expected FAIL. Implement with one SQL statement scoped by lease state; call it in `index.ts` and drop the `cleanupZombieSessions` import.
- [ ] **Step 3:** Run it plus `test/session/*`; expected PASS. Commit `fix(hub): recover orphaned sessions from leases, not by blanket failure`.

### Task 3: Node events on `/v1/events`

**Files:**

- Modify: `packages/hub/src/events/LiveEvents.ts`, `packages/cli/openapi/xenon-v1.yaml` (event schema), `packages/hub/web/src/realtime.ts`, `packages/hub/web/src/screens/Overview.tsx:~703-715`
- Test: `packages/hub/test/events/LiveEvents.pg.spec.ts`

**Interfaces:**

- Produces: NDJSON events `node.online` / `node.offline` (`{ type, at, node: { id, name } }`), derived per organisation from node status changes using the `nodeIsUp` rule, delivered with the existing 1 s poll; the Overview panel renders them where it rendered `NODE_CONNECTED/DISCONNECTED`.

- [ ] **Step 1:** Write a failing Postgres spec: `emits node.offline when a node's heartbeat goes stale` and `never emits another organisation's node`.
- [ ] **Step 2:** Run; FAIL. Implement; map the events in `realtime.ts`.
- [ ] **Step 3:** Run the spec and `pnpm --filter @xenon/hub test`; PASS. Commit `feat(hub): node events on the live event stream`.

### Task 4: Dashboard on v1 only

**Files:**

- Modify: `packages/hub/web/src/api.ts` (`fetchSessions`, `fetchBuilds`, `useSidebarCounts`, remove `fetchSessionCommandLog`), `App.tsx:80-92,200` (drop `LEGACY_ROUTES`), `screens/Overview.tsx`, `screens/Other.tsx:274,345`, `realtime.ts`, `shell.tsx:352,408`, `vite.config.ts:26`
- Delete: `packages/hub/web/src-legacy/`
- Test: `packages/hub/test/dashboard/web-*.spec.ts` (extend the model specs that exist)

**Interfaces:**

- Consumes: `GET /v1/sessions`, `/v1/sessions/summary`, `/v1/builds`, `/v1/events`.
- Produces: `useRealtime().connected` = state of the NDJSON stream; no `socket.io-client` import anywhere in `web/src`.

- [ ] **Step 1:** Add failing model specs for the v1 session/build mappers and for `connected` flipping on stream loss.
- [ ] **Step 2:** Implement; Builds empty state now says builds are created from the `xenon:build` capability (no POST call).
- [ ] **Step 3:** Run `pnpm --filter @xenon/hub test` and `pnpm --filter @xenon/hub exec vite build` (in `web`); PASS. Check at 375 and 768 px that `documentElement.scrollWidth` matches the viewport (AGENTS.md gotcha). Commit `refactor(web): dashboard reads v1 only`.

### Task 5: Revocation on `/v1/events`

**Files:**

- Modify: `packages/hub/src/auth/Revocation.ts`, delete `auth/SocketRecheck.ts`, `auth/socketAuth.ts` (after Task 6 if still imported), `packages/hub/src/events/LiveEvents.ts`
- Test: `packages/hub/test/integration/revocation.pg.spec.ts`

**Interfaces:**

- Produces: `Revocation.closeForActor(orgId, actorId)` also ends the actor's open `/v1/events` streams immediately; the 10 s re-check remains the backstop.

- [ ] **Step 1:** Rewrite the revocation spec's `/dashboard` socket case as `closes an open events stream when the key is revoked` and `when the user is disabled`.
- [ ] **Step 2:** Run; FAIL. Implement; PASS. Commit `refactor(hub): revocation closes event streams`.

### Task 6: Delete the legacy Hub path

**Files:**

- Delete (with their specs, listed in the spec's section 5): `allocation/`, `node-registry/`, `session/{SessionRouter,SessionHeartbeatMonitor,SessionRecovery,QueueProcessor}.ts`, `build/BuildService.ts` and `PrismaBuildServiceDeps.ts`, `apps/{AppInstaller,AppRepository}.ts`, `webhooks/{WebhookDispatcher,WebhookRegistry,WebhookDeliveryLog}.ts`, `dashboard/*` (all but any file imported by v1: check), `services/AIService.ts`, `routers/{device,node,session,build,app,app-install,webhook,dashboard,control-proxy}.router.ts`, `routers/device-mgmt.router.ts`, `routers/index.ts` (keep only the `/xenon/health` mount), `auth/socketAuth.ts`
- Modify: `server.ts` (split the mixed Plan-7 block first: keep `ReservationManager`, `/xenon/api/reservation`, `startSweep`; remove Socket.io server, `/nodes` and `/dashboard` namespaces, legacy monitors, control proxy mount), `index.ts` (drop `createControlProxyRouter`, `CONTROL_BASE_PATH` exports), `auth/credentials.ts:63-67` and `routers/stream-token.router.ts` (targets `control` and `video` removed), `auth/legacyGuard.ts` (drop the device-block exemptions; keep default-deny), `packages/hub/package.json` (remove `socket.io`, `socket.io-client`, `express-fileupload` if unused), `test/auth/route-inventory.spec.ts`, `test/integration/isolation-matrix.pg.spec.ts`, `test/auth/{legacy-access.pg,credentials,middleware,stream-tokens}.spec.ts`, `test/integration/*` named in the audit
- Test: new `packages/hub/test/integration/boot-without-nodes.pg.spec.ts`

- [ ] **Step 1:** Write the failing spec `boots and serves /xenon/api/v1/nodes with no XENON_NODE_TOKEN and no TLS listener` (and that `/nodes` and `/socket.io` now 404).
- [ ] **Step 2:** In one commit, split the `server.ts` block so keepers sit in their own `try` block; run the suites; PASS (pure refactor). Commit `refactor(hub): separate kept routes from legacy wiring`.
- [ ] **Step 3:** Delete files group by group (routers, then services, then Socket.io), running `pnpm --filter @xenon/hub build && test` after each group; re-point route-inventory probes (`/xenon/api/nodes`, dashboard video) at v1 routes; drop legacy mounts from the expected list.
- [ ] **Step 4:** Update OpenAPI where `control`/`video` stream-token targets and `legacy:access` text appear; run the openapi, route-inventory and isolation specs and the full Postgres suite; PASS. Commit per group, last `refactor(hub): remove the legacy Hub path`.

### Task 7: Delete `packages/node` and replace the Docker Node

**Files:**

- Delete: `packages/node/`, `docker/node.Dockerfile`
- Create: `docker/node-rust.Dockerfile` (builds `cargo build --release -p xenon-node`, runs it with `XENON_HUB_URL`, `XENON_ENROLLMENT_TOKEN`)
- Modify: `docker/docker-compose.multi.yml`, `docker/smoke-test.sh` (build the Rust image; check `GET /xenon/api/v1/nodes` instead of `/xenon/api/nodes`), `.github/workflows/docker.yml` (node image from the new Dockerfile; compose validation), `.github/workflows/release.yml:52,65,85-87` (drop `@xenon/node`), `pnpm-lock.yaml` (`pnpm install`), `docs/node-install.md:91`

- [ ] **Step 1:** Create the Dockerfile and compose changes; run `docker compose -f docker/docker-compose.multi.yml config`; expected valid.
- [ ] **Step 2:** `rm -rf packages/node`; `pnpm install`; run `pnpm build && pnpm lint && pnpm test`; PASS.
- [ ] **Step 3:** Run `bash docker/smoke-test.sh` if Docker is available (say so if not); the Node must enroll and `/v1/nodes` list it. Commit `chore: remove the legacy Node package; Rust Node image in compose`.

### Task 8: Delete the legacy `@xenon/core` modules

**Files:**

- Delete: `packages/core/src/{events,constants/control-endpoints*,enums,interfaces,di,process,device-managers,healing,ai}` and `types/control.ts`, `types/stream.ts`, the legacy trace helpers in `telemetry/`; fix `packages/core/src/index.ts` exports
- Modify: `packages/core/test/*` for the removed modules (delete their specs)

- [ ] **Step 1:** For each module run `grep -rn "<module symbol>" packages/*/src packages/*/test`; delete only those with no remaining importer (keep `device/`, `protocol/`, `logger`, `db`, `telemetry` init/shutdown).
- [ ] **Step 2:** Run `pnpm build && pnpm lint && pnpm test` (including `@xenon/core proto:gen` staleness test); PASS. Commit `refactor(core): remove legacy modules`.

### Task 9: Drop the legacy tables and columns

**Files:**

- Modify: `packages/core/prisma/schema.prisma`; create `packages/core/prisma/migrations/<timestamp>_drop_legacy_tables/migration.sql`

- [ ] **Step 1:** Remove models `App`, `PendingSession`, `WebhookConfig`, `WebhookDelivery`, `WebConfig`, `SessionLog`, `Log`, `Profiling`, `CLIArgs`, `LocatorEtalon`; columns `Session.videoRecording`, `videoRecordingEnabled`, `isProfilingAvailable`; `Device.busy`, `offline`, `userBlocked`, `nodeId` only after `grep` shows no reader (remove the `userBlocked` mirror in `DeviceAdminService`). Keep `Build`, `Device.tags`.
- [ ] **Step 2:** `pnpm --filter @xenon/core exec prisma migrate dev --name drop_legacy_tables`, `prisma generate`, then `SHADOW_DATABASE_URL=... pnpm --filter @xenon/core run prisma:drift-check`; expected empty.
- [ ] **Step 3:** Full `pnpm test` with Postgres and MinIO as in AGENTS.md; PASS. Commit `feat(core): drop legacy tables`.

### Task 10: Docs

**Files:**

- Delete: `docs/legacy-path.md`
- Modify: `AGENTS.md` (remove the `packages/node` row, the Socket.io lines, the "Legacy path" bullet, `docs/legacy-path.md` pointer; reword `XENON_NODE_TOKEN`), `README.md:133,240,259`, `docs/deployment-enterprise-mac-mini.md`, `docs/deployment-single-mac-mini.md:60,71`, `docs/node-install.md:11,14`, `docs/sso-manual-acceptance.md:82`, `docs/spec/{security,api-contracts,architecture,node-protocol,feature-catalogue,tasks}.md`, ADR notes (0001, 0003, 0008, 0011, 0016, 0038, 0040, 0044: add a "superseded by XEN-070" line, do not rewrite history)

- [ ] **Step 1:** Make the edits above; XEN-070 → ✅ in `tasks.md`; security gap 10 closed.
- [ ] **Step 2:** `grep -rniE "socket\.io|packages/node|legacy-path|SessionRouter|NodeRegistry" --include=*.md --include=*.ts --include=*.yml --include=*.yaml . --exclude-dir=node_modules --exclude-dir=docs/plans` returns only historical docs and ADR notes.
- [ ] **Step 3:** `pnpm lint && pnpm test && cargo test && cargo clippy --all-targets -- -D warnings`; PASS. Commit `docs: legacy path retired (XEN-070)`.

---

## Self-review

- Spec coverage: gaps (Tasks 0-3, 5), dashboard (4), Hub (6), `packages/node` and Docker/CI (7), core (8), Prisma (9), docs (10). Builds POST dropped (Task 4 text, Task 6 deletion); Docker uses a Rust image (Task 7).
- Interfaces named once per task and reused consistently (`recoverOrphans`, `node.online|offline`, `Revocation.closeForActor`).
- Hub order matters: Task 5 (revocation) precedes Task 6 (Socket.io removal); Task 8 follows 6 and 7 because core's legacy modules are imported until then.
