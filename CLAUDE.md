# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Start with `AGENTS.md` (the short contract for every change) and `docs/spec/` (constitution, PRD,
**feature catalogue** — the master list of target features with status — architecture, data model, API
and protocol contracts, lifecycle, streaming, automation runtime, security, testing, tasks).
This file holds the detailed working notes.

## Monorepo layout

pnpm + Turborepo monorepo, three workspace packages under `packages/*`:

- `@xenon/core` — shared lib. Prisma client, DI (`SimpleContainer`), logger, OpenTelemetry, device managers (Android/iOS), AI healing providers, event contracts (`HubEvents`/`NodeEvents`), global `EventBus` for webhook dispatch, `ProcessRegistry` for subprocess PID tracking. No Express, no Socket.io server, no Appium dependency.
- `@xenon/hub` — control plane. Express + Socket.io. Mounts REST routers under `/xenon/api/*`, `/nodes` namespace for Hub↔Node, `/dashboard` namespace for browser. Owns `DeviceAllocator` (in-memory async-lock), `NodeRegistry` (5s heartbeat, 15s dead detection), `SessionRouter`, `BuildService`, `ReservationManager`, `WebhookDispatcher`, `DashboardBroadcaster`, control-proxy router. Also ships the browser dashboard under `packages/hub/web` (Vite + React + Tailwind).
- `@xenon/node` — device agent AND Appium plugin (dual entry-point). Connects to Hub via Socket.io-client (`HubClient` with reconnect + event queue). When invoked as a CLI it spawns an Appium 3.x subprocess with `--use-plugins xenon-orchestrator`; that subprocess re-imports the same package as a plugin. Owns local device discovery, FFmpeg video pipeline (`StreamManager` + `VideoPipelineService`), WDA client, OmniVision, inspector, healing orchestrator, AI command service. Standalone mode when `XENON_HUB_URL` unset.

Build order (turbo): `core` → `hub` + `node` in parallel. `dependsOn: ["^build"]`.

## Legacy reference

The original monolithic plugin lives at `/Users/rabindrabiswal/Workspace/XAenon/xenon` (package `@xenon-device-management/xenon`, currently v1.1.x). Treat it as **read-only reference material** — port features into the orchestrator, never edit that tree. The two projects are designed to coexist at runtime because the orchestrator plugin registers under the name `xenon-orchestrator` while the legacy one uses `xenon`.

## Commands

Run from repo root unless noted.

```bash
pnpm install
pnpm build                                # turbo run build across all packages
pnpm test                                 # turbo run test across all packages
pnpm lint                                 # ESLint 9 flat config
pnpm clean                                # turbo clean + rm -rf node_modules

pnpm --filter @xenon/hub build            # single package
pnpm --filter @xenon/node test
pnpm --filter @xenon/core lint

# Single test file (mocha + ts-node/register)
pnpm --filter @xenon/hub exec mocha test/allocation/DeviceAllocator.spec.ts
pnpm --filter @xenon/core exec mocha test/events.spec.ts --grep "HubEvents"

# Prisma (schema lives in packages/core/prisma/schema.prisma)
pnpm --filter @xenon/core exec prisma migrate dev
pnpm --filter @xenon/core exec prisma generate
```

Run services locally (after build):

```bash
node packages/hub/dist/index.js                                   # needs DATABASE_URL
XENON_HUB_URL=http://localhost:4723 XENON_NODE_TOKEN=... \
  node packages/node/dist/index.js                                # agent + Appium subprocess

# Register the orchestrator's Appium plugin globally (once per host) so
# sessions running inside the Appium subprocess can load it by name.
appium plugin install --source=local $(pwd)/packages/node
```

Docker: `docker/docker-compose.yml` (single-machine) and `docker-compose.multi.yml` (hub + multiple nodes). `bash docker/smoke-test.sh` for e2e. `docker/hub-entrypoint.sh` runs `prisma migrate deploy` before starting the Hub — required for fresh Postgres containers.

Dashboard UI dev loop: `pnpm --filter @xenon/hub dev:web` runs Vite on port 5173 with `/xenon/api` and `/socket.io` proxied to `:4723`.

## Commit/push hooks (husky)

- `pre-commit` → `pnpm exec lint-staged` (ESLint + Prettier on `packages/**/src/**/*.{ts,tsx}`, Prettier on JSON/MD/YAML).
- `pre-push` → `pnpm turbo run test`. Full test suite gates every push — expect hook to take real time.

## Architecture essentials

### Hub↔Node wire protocol

Single source of truth: `packages/core/src/events/index.ts`. All Hub↔Node messages use string constants from `NodeEvents` / `HubEvents` with typed payloads (`AllocatePayload`, `RegisterPayload`, `HeartbeatPayload`, `SessionEndedPayload`, `ReleasePayload`, `DeviceUpdatePayload`). `AllocatePayload.traceContext` carries W3C TraceContext headers for distributed tracing across the Hub→Node boundary. Never hard-code event strings — import constants.

### DeviceAllocator lock model

`DeviceAllocator` uses `async-lock` keyed on `'allocation'` — single Hub process = single serialized allocator, no distributed lock. Matching order: platform → version → least-recently-used. On miss, request goes to `PendingSession` (persisted — survives Hub restart). `NodeRegistry.declareNodeDead` fails all active sessions on that Node and re-evaluates the queue.

### Global EventBus for webhooks

`@xenon/core` exports an `EventBus` (`EventEmitter`, `maxListeners: 50`) and `WebhookEventTypes`. Any module can `EventBus.emit(WebhookEventTypes.X, payload)`. Hub wires `WebhookDispatcher` once at startup to subscribe to every `WebhookEventTypes` value — do not re-subscribe elsewhere.

### Control proxy

Browser/test-client control requests hit Hub at `CONTROL_BASE_PATH` (exported from `@xenon/core/constants/control-endpoints`). Hub's `createControlProxyRouter` resolves UDID → owning Node (via `NodeRegistry.findNodeByDeviceUdid` shim) and proxies HTTP to `http://{node.host}:{node.port}`. Same `CONTROL_BASE_PATH` is also served directly by `@xenon/node` for standalone mode — keep route definitions in sync across the two.

### AI healing stack

`HealingOrchestrator` (in `@xenon/core`) fans out to tiered providers in order: native retry → `FuzzyXmlHealingProvider` → `OcrHealingProvider` → `VisualAiHealingProvider` → `LlmHealingProvider`. After a non-native tier matches, `verifyCandidateStability` re-probes `result.element.candidateSelectors` against the live driver and promotes the first uniquely-resolving one to `recommendedSelector`. `maybeLearnFromSuccess` then calls `HealEtalonService.saveSignature` only when `confidence > 0.7` AND the result carries an XML `node` — so tier 1 passes never pollute the etalon. `AiService` (multi-provider: Anthropic / Google Gemini / OpenAI) is dynamically-required — hence the ESLint config disables `no-require-imports` / `no-var-requires`. Successful heals persist to `LocatorEtalon` via `PrismaHealEtalonStore` for warm-start on next run. `ResilioTreeHealingProvider` exists but is **not** wired into the default tier chain.

### Appium plugin (@xenon/node dual-use)

`packages/node/src/appium/XenonAppiumPlugin.ts` is the plugin class exported from the same package that ships the CLI. Registration via `packages/node/package.json` `{ "appium": { "pluginName": "xenon-orchestrator", "mainClass": "XenonAppiumPlugin" } }`. Key constraints:

- **CLI guard**: `packages/node/src/index.ts` runs `main()` only when `require.main?.filename === __filename`. Without this guard, Appium's `require('@xenon/node')` would recursively boot a second Node agent (and a third Appium subprocess).
- **Cross-process service wiring**: the CLI's `XenonAppiumPlugin.setAICommandService(svc)` only binds within the parent process; the Appium subprocess sees a fresh class instance. `buildLazyAICommandService()` at the top of the plugin file constructs a self-contained fallback from env vars (`XENON_AI_PROVIDER`, `ANTHROPIC_API_KEY`, …) so the AI endpoints work inside the subprocess too.
- **Custom REST endpoints** (`newMethodMap`) at `/session/:sessionId/xenon/analyze|assert|omni-scan|test-locator|omni-click|smart-tap|ui-scan-export|ui-inventory` plus two `/plugin/ai-appium-lens/*` compatibility aliases. Argument order Appium passes to plugin handlers: **`(next, driver, ...payloadFields, sessionId)`** — `sessionId` is LAST, not first. Any body fields listed under `payloadParams.required|optional` sit between `driver` and `sessionId`.
- **WDA-backed iOS manager**: `WdaBackedIosManager` wraps the core `IOSDeviceManager` with a `WDAClient` so ControlRouter consumers get working `tap`/`swipe`/`typeText`/`pressKey`/`clipboard`/`lock`/`unlock`/`getLogs`/`executeShell` on iOS. `WDAClient.executeShell` allow-lists: `listapps`, `get_app_container`, `list`, `getenv` (simctl scope) + `ls`, `ps`, `top`, `whoami`, `date`, `uptime`, `netstat`, `id`. Real-device log path uses `idevicesyslog` with a 2000-line ring buffer and 120-second idle cleanup.

### Video recording lifecycle

1. Hub `HubEvents.ALLOCATE` triggers `StreamManager.startStream` + `VideoPipelineService.startRecording` on Node.
2. Hub `HubEvents.RELEASE` awaits `videoPipeline.stopRecording` — finalising the mp4 — then Node emits `NodeEvents.VIDEO_RECORDED { sessionId, path, sizeBytes }`.
3. Hub persists `Session.videoRecording` (the absolute path on the Node host).
4. Dashboard `GET /xenon/api/dashboard/session/:id/video` streams the file directly (assumes single-host filesystem; for multi-node this needs control-proxying through the owning Node).

### Dashboard UI stack

- `packages/hub/web/` — Vite + React 18 + Tailwind 3.4 + Inter font. Bundle served statically by the Hub at `/xenon/`.
- Palette from a Magic Patterns reference (see last commit): `bg-base #0c0e14`, `bg-card #12141c`, `bg-elevated #181b25`, `bg-hover #1e2130`, emerald accents. Tokens duplicated as CSS vars in `tokens.css` so non-Tailwind legacy screens inherit.
- Tailwind config must resolve via **absolute path** in `postcss.config.js` (see `path.join(here, 'tailwind.config.js')`) because the build runs from the hub root and relative resolution silently produces an empty content manifest.
- Live data hooks: `useResource(fetcher)`, `useSidebarCounts()`, `useEventStream(max)`, `useRealtime()`, `useDashboardEvent(event, handler)`. All wire to the `/dashboard` Socket.io namespace gated by the Hub's api-key.
- `LoginGate` wraps `<App/>` — probes `/xenon/api/nodes` at mount, shows a key-entry form on 401, persists to `localStorage['xenon.apiKey']`. Listens for a `xenon:unauthorized` window event (dispatched on any subsequent 401) to return to the form.

### REST auth

`apiKeyMiddleware` accepts either the `X-Xenon-API-Key` header OR a `?apiKey=` query-string fallback. The query-param path exists specifically so `<img src>` MJPEG frames and `<video>` elements can authenticate (they can't set headers). Reverse proxies in front of the Hub should scrub query strings from access logs.

### Standalone vs multi-node mode

- `@xenon/hub` — `isMultiNode` is derived from `XENON_NODE_TOKEN` being set. In single-machine mode, Socket.io `/nodes` auth middleware is not installed.
- `@xenon/node` — `isStandalone` is derived from `XENON_HUB_URL` being unset. In standalone, `HubClient` is never constructed; device discovery still runs. Setting `XENON_HUB_URL` without `XENON_NODE_TOKEN` throws at config parse.

### Standalone device farm work (in progress)

Direction and decisions: `docs/superpowers/specs/2026-11-21-standalone-device-farm-design.md` and
`docs/adr/`. Two Hub↔Node paths exist side by side until the Rust Node replaces the TypeScript one:

- **Legacy**: Socket.io `/nodes` namespace, `NodeRegistry`, in-memory `DeviceAllocator`, `SessionRouter`.
- **v1**: plain WebSocket at `/ws/nodes` (`packages/hub/src/node-gateway/NodeGateway.ts`), started only
  when `XENON_NODE_TOKEN` is set (it doubles as the Node enrollment token). Devices are persisted by
  `DeviceRegistry`, owned through `LeaseService` (Postgres leases with fencing tokens), and allocated by
  `LeasedSessionService` behind `POST /xenon/api/v1/sessions`. Every request is stored in
  `session_requests` first (`SessionQueue`) and served in priority then arrival order, so a request
  that finds no device waits in the database and survives a Hub restart. Clients poll
  `GET /xenon/api/v1/sessions/:id` or pass `waitMs` to hold the POST open.

Reservations (`/xenon/api/reservation`, `ReservationManager`) are leases of kind `RESERVATION`, separate
from the `OWNERSHIP` lease a running session holds. A reserved device sits in state `RESERVED`; only a
session whose capabilities carry `xenon:reservedBy` matching the reservation owner can take it, and it
returns to `RESERVED` between that owner's sessions. The `Device.reservedBy` / `reservedUntil` columns
are no longer written.

Blocking a device (`POST /xenon/api/devices/:udid/block`) puts it in `MAINTENANCE` through
`DeviceAdminService` (`packages/hub/src/device/`); it is refused with 409 while the device is leased or
reserved. A device whose Node reports three failed grants in a row is moved to `QUARANTINED`
automatically; failures of the Node itself (offline, silent, timed out) are not counted against the
device. `userBlocked` is still mirrored for the legacy queries that read it.

The Rust Node agent lives in the Cargo workspace at the repo root (`crates/xenon-node`,
`crates/xenon-proto`); see `crates/xenon-node/README.md`. Run `cargo test` and `cargo clippy` for it:
turbo and the pre-push hook do not cover Rust. It is meant to replace `@xenon/node` as the device agent;
the TypeScript Node stays on the legacy Socket.io path until then.

The dashboard's **Remote control** screen streams v1 devices live: the Node opens an outbound media
WebSocket per stream (`/ws/nodes/media/:streamId`), and `StreamRelay` (`packages/hub/src/stream/`) fans it
out to viewers at `/xenon/api/v1/devices/:udid/screen`. "Take control" creates a v1 session for that device;
input is forwarded only for the session holding the lease. The device list comes from
`GET /xenon/api/v1/devices` (database), not the legacy in-memory registry.

iOS in the Rust Node (macOS only): discovery polls `idevice_id`, never `xcrun devicectl` (polling devicectl
makes macOS drop the iPhone's screen-capture device; see ADR-0006). Video comes from the
`native/ios-capture` helper app, launched per stream; input from the input runner (ADR-0007).

Appium tests run through the Hub at `/wd/hub` (`AutomationService`, `routers/webdriver.router.ts`): the Hub
leases a device, the Node starts Appium for it and opens an outbound tunnel (`/ws/nodes/tunnel/:id`), and
WebDriver traffic is forwarded over it (ADR-0008). `/wd/hub` parses its own bodies with a 64 MB limit; the
global JSON parser skips it.

Xenon's own automation engine (ADR-0009, ADR-0010) runs without Appium: on-device agents in
`native/android-agent` (Kotlin instrumentation) and `native/ios-agent` (Swift XCTest) answer JSON-line
commands, and `xenon-node run-test <test.yaml> --udid <udid>` runs a YAML test against them
(`crates/xenon-node/src/native`), writing `timeline.json` and screenshots. Agents never wait; waits,
retries and assertions live in the runtime. Not yet wired to the Hub.

v1 sessions are recorded in the dashboard's `Session` table by `SessionHistory`; a client ends a run as
failed with `DELETE /xenon/api/v1/sessions/:id?result=failed&reason=...`.

Protocol v1 source of truth is `proto/node-v1/protocol.schema.json`. After editing it run
`pnpm --filter @xenon/core proto:gen`; a core test fails if `v1.generated.ts` is stale. Never edit the
generated file. Device lifecycle changes go through `DeviceStateMachine` in `@xenon/core`.

Suites named `*.pg.spec.ts` need a real Postgres and are skipped unless `XENON_TEST_DATABASE_URL` is
set (command in the header of `packages/hub/test/integration/lease-service.pg.spec.ts`). Use
`packages/hub/test/support/FakeNode.ts` to exercise the Hub without a real agent.

## Gotchas

- **Prisma schema provider is hardcoded `postgresql`** (`packages/core/prisma/schema.prisma`), but `HubConfig` defaults `XENON_DB_PROVIDER=sqlite`. The schema does not currently switch via env. Design doc (`docs/design.md`) still describes the dual-provider intent. Treat postgres as the actual supported DB until schema is parameterized.
- **`Session` model stores devices inline** (`deviceUdid`, `devicePlatform`, `deviceVersion`, `deviceName`) rather than via a foreign key to `Device`. `Device` uses a composite primary key `@@id([udid, host])`. Queries must join on both columns, not just `udid`.
- **Lazy dynamic imports in `createHubServer`** — most router wiring is wrapped in `try { await import(...) } catch { log.warn(...) }` so a missing subsystem degrades to stub instead of crashing startup. Do not convert these to top-level imports without checking that every transitive dep is available in both standalone and multi-node builds.
- **Appium plugin method-map arg order**: `(next, driver, ...payloadFields, sessionId)`. A handler that expects `(next, driver, sessionId, payload)` will silently receive the session id in the `payload` slot and the payload fields will be missing — the easiest way to burn an hour debugging.
- **Plugin installs are machine-wide**. `appium plugin install …` writes to `~/.appium/node_modules` — independent of the repo. The legacy `xenon` plugin and this `xenon-orchestrator` plugin both live there simultaneously; the Appium subprocess picks them by `--use-plugins <name>`.
- **Static bindings don't cross processes**. `XenonAppiumPlugin.setAICommandService` / `setInterceptor` bind the CLI process only. The Appium subprocess sees a fresh class instance. Any service the plugin needs at runtime has to be constructible from env vars.
- **Tailwind content discovery** fails silently when the config isn't absolute-path-resolved from `postcss.config.js`. Symptom: only `@tailwind base` rules emit, utilities like `bg-card` are missing. Fix lives in `packages/hub/web/postcss.config.js`.
- **Hub dashboard caching** — `app.use('/xenon', …)` sets `Cache-Control: no-store` on `/`, `''`, and `/index.html` and disables ETag on the static middleware. Without that, browsers hold the old HTML referencing hashed JS bundle filenames that no longer exist after rebuild.
- **Turbo `test` task has `cache: false`** — tests always re-run. `lint` and `clean` also skip cache.
- **ESLint ignores `packages/**/test/**`** — test files aren't linted. Scripts pass `eslint src` only (not `src test`).
- **`@typescript-eslint/no-explicit-any` is off** at the root config — `any` is used intentionally at DI boundaries. Don't add it back without discussion.
- **Prettier: 100 col, single quotes, semis, trailing commas, LF line endings** (`.prettierrc.json`).

## Docs

`docs/design.md` is the authoritative architecture + decision log (status: Validated, 2026-04-10). Read before touching allocation, heartbeat timing, or auth model — the decision table captures why alternatives were rejected.
