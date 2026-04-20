# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Monorepo layout

pnpm + Turborepo monorepo, three workspace packages under `packages/*`:

- `@xenon/core` — shared lib. Prisma client, DI (`SimpleContainer`), logger, OpenTelemetry, device managers (Android/iOS), AI healing providers, event contracts (`HubEvents`/`NodeEvents`), global `EventBus` for webhook dispatch, `ProcessRegistry` for subprocess PID tracking. No Express, no Socket.io server, no Appium dependency.
- `@xenon/hub` — control plane. Express + Socket.io. Mounts REST routers under `/xenon/api/*`, `/nodes` namespace for Hub↔Node, `/dashboard` namespace for browser. Owns `DeviceAllocator` (in-memory async-lock), `NodeRegistry` (5s heartbeat, 15s dead detection), `SessionRouter`, `BuildService`, `ReservationManager`, `WebhookDispatcher`, `DashboardBroadcaster`, control-proxy router.
- `@xenon/node` — device agent. Connects to Hub via Socket.io-client (`HubClient` with reconnect + event queue). Runs Appium 3.x, local device discovery, FFmpeg video pipeline (`StreamManager` + `VideoPipelineService`), WDA client, OmniVision, inspector, healing orchestrator. Standalone mode when `XENON_HUB_URL` unset.

Build order (turbo): `core` → `hub` + `node` in parallel. `dependsOn: ["^build"]`.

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
XENON_HUB_URL=http://localhost:4723 node packages/node/dist/index.js
```

Docker: `docker/docker-compose.yml` (single-machine) and `docker-compose.multi.yml` (hub + multiple nodes). `bash docker/smoke-test.sh` for e2e.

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

`HealingOrchestrator` runs on the Node and fans out to tiered providers: `FuzzyXmlHealingProvider` → `ResilioTreeHealingProvider` → `OcrHealingProvider` → `VisualAiHealingProvider` → `LlmHealingProvider`. `AiService` (multi-provider: Anthropic / Google Gemini / OpenAI) is dynamically-required — hence the ESLint config disables `no-require-imports` / `no-var-requires`. `HealEtalonService` persists successful heals to `LocatorEtalon` for warm-start on next run.

### Standalone vs multi-node mode

- `@xenon/hub` — `isMultiNode` is derived from `XENON_NODE_TOKEN` being set. In single-machine mode, Socket.io `/nodes` auth middleware is not installed.
- `@xenon/node` — `isStandalone` is derived from `XENON_HUB_URL` being unset. In standalone, `HubClient` is never constructed; device discovery still runs. Setting `XENON_HUB_URL` without `XENON_NODE_TOKEN` throws at config parse.

## Gotchas

- **Prisma schema provider is hardcoded `postgresql`** (`packages/core/prisma/schema.prisma`), but `HubConfig` defaults `XENON_DB_PROVIDER=sqlite`. The schema does not currently switch via env. Design doc (`docs/design.md`) still describes the dual-provider intent. Treat postgres as the actual supported DB until schema is parameterized.
- **`Session` model stores devices inline** (`deviceUdid`, `devicePlatform`, `deviceVersion`, `deviceName`) rather than via a foreign key to `Device`. `Device` uses a composite primary key `@@id([udid, host])`. Queries must join on both columns, not just `udid`.
- **Lazy dynamic imports in `createHubServer`** — most router wiring is wrapped in `try { await import(...) } catch { log.warn(...) }` so a missing subsystem degrades to stub instead of crashing startup. Do not convert these to top-level imports without checking that every transitive dep is available in both standalone and multi-node builds.
- **Turbo `test` task has `cache: false`** — tests always re-run. `lint` and `clean` also skip cache.
- **ESLint ignores `packages/**/test/**`** — test files aren't linted. Don't rely on lint for test-file hygiene.
- **`@typescript-eslint/no-explicit-any` is off** at the root config — `any` is used intentionally at DI boundaries. Don't add it back without discussion.
- **Prettier: 100 col, single quotes, semis, trailing commas, LF line endings** (`.prettierrc.json`).

## Docs

`docs/design.md` is the authoritative architecture + decision log (status: Validated, 2026-04-10). Read before touching allocation, heartbeat timing, or auth model — the decision table captures why alternatives were rejected.
