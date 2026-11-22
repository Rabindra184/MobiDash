# Legacy path: working notes

The TypeScript path that predates the v1 protocol and the Rust Node. It stays working until
`docs/spec/tasks.md` retires it, and is not extended. `AGENTS.md` describes the current system;
`docs/design.md` is the original design and decision log for this path (2026-04-10).

## Packages

- `@xenon/core`: also holds the legacy pieces: DI (`SimpleContainer`), logger, OpenTelemetry,
  Android/iOS device managers, AI healing providers, Socket.io event contracts
  (`HubEvents`/`NodeEvents`), the webhook `EventBus`, `ProcessRegistry` for subprocess PIDs.
- `@xenon/hub`: Socket.io `/nodes` namespace for the TypeScript Node, `/dashboard` namespace for the
  browser, `DeviceAllocator`, `NodeRegistry` (5 s heartbeat, 15 s dead detection), `SessionRouter`,
  `BuildService`, `WebhookDispatcher`, `DashboardBroadcaster`, control-proxy router.
- `@xenon/node`: device agent and Appium plugin in one package. As a CLI it connects to the Hub with
  `HubClient` (Socket.io client, reconnect, event queue) and spawns Appium 3 with
  `--use-plugins xenon-orchestrator`; that subprocess imports the same package as a plugin. Owns
  local discovery, the FFmpeg video pipeline (`StreamManager`, `VideoPipelineService`), the WDA
  client, OmniVision, the inspector, healing and the AI command service. Standalone when
  `XENON_HUB_URL` is unset; setting it without `XENON_NODE_TOKEN` throws.

Running it:

```bash
XENON_HUB_URL=http://localhost:4723 XENON_NODE_TOKEN=... node packages/node/dist/index.js
appium plugin install --source=local $(pwd)/packages/node   # once per host
```

## Socket.io protocol

Source of truth: `packages/core/src/events/index.ts`. Use the `NodeEvents` / `HubEvents` constants,
never string literals. `AllocatePayload.traceContext` carries W3C trace context across Hub → Node.

## DeviceAllocator

`async-lock` keyed on `'allocation'`: one Hub process, one serialised allocator. Matching order:
platform → version → least recently used. Misses go to `PendingSession`.
`NodeRegistry.declareNodeDead` fails that Node's sessions and re-evaluates the queue.

## Webhook EventBus

Any module can `EventBus.emit(WebhookEventTypes.X, payload)`. The Hub wires `WebhookDispatcher` once
at startup for every event type; don't subscribe it elsewhere.

## Control proxy

Control requests hit the Hub at `CONTROL_BASE_PATH` (`@xenon/core/constants/control-endpoints`);
`createControlProxyRouter` finds the owning Node and proxies HTTP to it. `@xenon/node` serves the same
path in standalone mode, so keep the route definitions in sync.

## AI healing

`HealingOrchestrator` tries tiers in order: native retry → `FuzzyXmlHealingProvider` →
`OcrHealingProvider` → `VisualAiHealingProvider` → `LlmHealingProvider`. After a non-native match,
`verifyCandidateStability` re-probes candidate selectors and promotes the first unique one.
`maybeLearnFromSuccess` saves a signature only when confidence > 0.7 and the result has an XML node.
`AiService` (Anthropic, Gemini, OpenAI) is loaded with `require`, hence the ESLint exemptions. Heals
persist to `LocatorEtalon`. `ResilioTreeHealingProvider` exists but is not in the default chain.

## Appium plugin

`packages/node/src/appium/XenonAppiumPlugin.ts`, registered in `packages/node/package.json`
(`pluginName: xenon-orchestrator`).

- **CLI guard**: `packages/node/src/index.ts` runs `main()` only when
  `require.main?.filename === __filename`; without it, Appium loading the plugin would boot another
  agent.
- **Handler arguments** are `(next, driver, ...payloadFields, sessionId)`. A handler written as
  `(next, driver, sessionId, payload)` silently gets the session id as the payload.
- **Static bindings don't cross processes**: `setAICommandService` / `setInterceptor` bind only in the
  CLI process. `buildLazyAICommandService()` builds the service from env vars inside the Appium
  subprocess.
- **Custom endpoints**: `/session/:sessionId/xenon/analyze|assert|omni-scan|test-locator|omni-click|smart-tap|ui-scan-export|ui-inventory`
  plus two `/plugin/ai-appium-lens/*` aliases.
- **Plugin installs are machine-wide** (`~/.appium/node_modules`); the legacy `xenon` plugin and this
  one coexist and are picked by `--use-plugins`.
- **`WdaBackedIosManager`** gives iOS tap/swipe/type/keys/clipboard/lock/logs/shell through
  `WDAClient`. Shell is allow-listed (`listapps`, `get_app_container`, `list`, `getenv`, `ls`, `ps`,
  `top`, `whoami`, `date`, `uptime`, `netstat`, `id`). Real-device logs use `idevicesyslog` with a
  2000-line ring buffer and 120 s idle cleanup.

## Video recording

1. `HubEvents.ALLOCATE` starts `StreamManager.startStream` and `VideoPipelineService.startRecording`.
2. `HubEvents.RELEASE` awaits `stopRecording`; the Node emits
   `NodeEvents.VIDEO_RECORDED { sessionId, path, sizeBytes }`.
3. The Hub stores `Session.videoRecording`, an absolute path on the Node host.
4. `GET /xenon/api/dashboard/session/:id/video` streams the file directly, which only works when Hub
   and Node share a filesystem.

## Dashboard

- `packages/hub/web/`: Vite, React 18, Tailwind 3.4, served by the Hub at `/xenon/`. Palette tokens
  (`bg-base #0c0e14`, `bg-card #12141c`, `bg-elevated #181b25`, `bg-hover #1e2130`, emerald accents)
  are duplicated as CSS variables in `tokens.css`.
- Data hooks: `useResource`, `useSidebarCounts`, `useEventStream`, `useRealtime`,
  `useDashboardEvent`, all on the `/dashboard` Socket.io namespace.
- `LoginGate` now signs people in with email and password (cookie session) and offers API-key
  sign-in as a fallback (key kept in `localStorage['xenon.apiKey']`); it returns to the form on a
  `xenon:unauthorized` event. Legacy screens need `legacy:access` (platform admins).
