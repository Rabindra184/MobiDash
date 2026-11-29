# Changelog

All published packages (`@xenon/core`, `@xenon/hub`, `@xenon/cli`, `@xenon/tunnel`) share one
version, set from the release tag (`.github/workflows/release.yml`).

## Unreleased

### Added

- **Performance thresholds** (PERF-011, ADR-0035): `xenon:performanceThresholds` sets limits on
  `appCpu`, `appMemMb`, `deviceCpu` and `deviceMemMb` (`max`, `avg` or `p95` over the session). A
  session over its limits is flagged (`performance` on each session, `overLimit` counts and filter
  in session history and builds); its result is never changed. `xenon: assertPerformance` fails a
  test while it runs. App limits need `appium:appPackage` or `appium:bundleId`.
- **Performance trends** (PERF-012): `GET /xenon/api/v1/sessions/performance-trends`, per day or
  per build, for one app and platform, drawn on the Sessions page and each build's page.
- **iOS app CPU and memory**: a session that names `appium:bundleId` records that app's CPU and
  footprint beside the iPhone's CPU. The Node gets the optional `metrics.app_bundle_id`; an older
  Node ignores it.
- The sessions CSV export has a new last column, `performance`.
- **Autowait** (AUT-013, ADR-0027): the plugin's implicit wait at `/wd/hub`. `xenon:autowait`
  `{ enabled, timeoutMs, intervalMs, excludeEnabledCheck }` (off by default; 10 s, 500 ms; at most
  60 s) asks a root find again until it finds the element (`[]` for `/elements` after the
  timeout; self-healing after the wait) and waits for an element to be enabled before a click,
  value or clear. `xe: setAutowaitProperties` and `getAutowaitProperties`, and the
  appium-wait-plugin's `plugin: setWaitPluginProperties` and `getWaitPluginProperties`, are now
  answered by the Hub instead of reaching Appium; `xenon_execute_script` accepts the first two.
- **Healing tiers 3 to 5** (AUT-031, ADR-0047): after Fuzzy XML, a failed root find on `/wd/hub`
  is tried by OCR (the learnt words, or the text a locator names), then Visual AI, then an LLM.
  OCR and Visual AI answer the real element under what they found, else a virtual
  `omni_heal_*` element that click, rect, text and send keys act on. The LLM's XPath is used only
  when it selects exactly one element of the type the locator learnt or names. A heal takes 40 s
  at most, its own device requests included. `X-Xenon-Healed` and the heal's `tier` name the tier;
  `aiHeals` counts Visual AI and LLM heals.
- **`xenon:healingTiers`**: the plugin's `xe:options.healingTiers` is no longer ignored past tier
  2. A list of tier numbers runs exactly those; an unreadable value runs only `[1, 2, 3]`; none
  runs 1 to 4.
- **Self-healing per organisation** (ADR-0031): org admins turn self-healing on or off for their
  organisation's sessions on Selector Health (`GET|PUT /xenon/api/v1/healing/settings`, new
  permission `healing:manage`, audited `healing.settings_update`). A session's
  `xenon:selfHealing` still wins, and with nothing saved `XENON_SELF_HEALING` applies. Migration
  `20261130030000_healing_settings`.
- **Heal and recording metrics** (ADR-0040): OpenTelemetry `xenon.healing.attempts` and
  `xenon.healing.duration_ms` (by outcome and tier, for heals whose tiers ran), and
  `xenon.recordings.parts` and `xenon.recordings.bytes` (by outcome and exact or approximate start
  timing, for recording parts a Node completed). Prometheus `/xenon/api/v1/metrics` is unchanged.
- **"Send page source"** AI setting (`sendPageSource`, dashboard AI settings, or
  `XENON_AI_PAGE_SOURCE=send`): off by default. LLM healing runs only with it on and only for a
  session that lists tier 5. The page source sent never holds `value` or typed text.

### Changed

- A plugin `healingTiers` list that names only tiers 3 to 5 now turns self-healing on (it turned
  it off). A text locator that was never learnt may now be healed by OCR (ADR-0047).

## 0.2.0 (2026-11-29)

The legacy TypeScript path is retired (XEN-070). The Hub, the dashboard and the APIs now use the
v1 path only: the Rust Node, `/xenon/api/v1`, and the NDJSON live event stream.

### Breaking changes

**Legacy APIs removed**

- These legacy REST routes are gone: `/xenon/api/{devices,nodes,session,builds,dashboard,apps,control,webhooks}`
  and everything under them. A platform admin now gets 404; anyone else gets 403 (`legacy:access`).
  Use `/xenon/api/v1` instead. Device block, unblock, quarantine and tags moved to
  `POST /xenon/api/v1/devices/:id/block|unblock|quarantine|unquarantine` and
  `GET|PUT /xenon/api/v1/devices/:id/tags`, keyed by `Device.id`.
- `POST /xenon/api/builds` and `POST /xenon/api/builds/:id/end` are removed. A session joins a
  build through the `xenon:build` capability.
- Socket.io is gone: the `/nodes` and `/dashboard` namespaces and `/socket.io/` now answer 404.
  Realtime clients read `GET /xenon/api/v1/events` (NDJSON).
- The `control` and `video` stream-token targets are removed. Minting a token for either is 400,
  and a token that names one no longer verifies. `screen` is the only target.
- The plugin-compatible routes are unchanged: `/xenon/api/reservation`, `/xenon/api/v1/sdk` and
  `/xenon/api/sdk`, `/xenon/api/healing`, `/wd/hub`, `/xenon/mcp`.

**Packages**

- `@xenon/node` (the legacy TypeScript Node agent and its `xenon-orchestrator` Appium plugin) is
  removed and will not be published again. Use the Rust Node (`crates/xenon-node`, release assets
  `xenon-node-<platform>.tar.gz`, or `docker/node-rust.Dockerfile`).
- `@xenon/hub` no longer exports `createControlProxyRouter` or `mountControlProxy`.
- `@xenon/core` keeps only the device state machine, protocol v1 types, the logger, database
  access and telemetry start and stop. Its legacy modules and 89 exports are removed: device
  managers (`AndroidDeviceManager`, `IOSDeviceManager`, `DeviceLockManager`), healing
  (`HealingOrchestrator` and its providers, `HealEtalonService`), `AiService`, `EventBus` and the
  `HubEvents`/`NodeEvents`/`WebhookEventTypes` contracts, `SimpleContainer`, `ProcessRegistry`,
  the control endpoints and their request and response types, the stream types, the legacy
  interfaces (`IDevice`, `INode`, `ISession`, `IDeviceManager`), the legacy enums (`DeviceStatus`,
  `NodeStatus`, `SessionStatus`, `Platform`), `withDeviceTimeout`, and the trace-context helpers
  `injectTraceContext`, `extractTraceContext` and `createLinkedSpan`.
- The Docker Node image is now the Rust Node. It has no Appium: a `/wd/hub` session in a
  container needs Appium on `PATH` or at `XENON_APPIUM`.

**Database: data deleted on upgrade**

The `drop_legacy_tables` migration permanently deletes:

- the tables `App`, `PendingSession`, `WebhookConfig`, `WebhookDelivery`, `WebConfig`,
  `SessionLog`, `Log`, `Profiling`, `CLIArgs` and `LocatorEtalon`;
- the columns `Session.video_recording` and `Session.is_profiling_available`, and
  `Device.busy`, `Device.offline` and `Device.userBlocked`.

Before you upgrade:

- **Legacy webhooks stop firing.** Webhooks configured under `/xenon/api/webhooks` are deleted.
  Re-create them under `/xenon/api/v1/webhooks`.
- **Legacy app uploads are left on disk.** The files behind legacy `App` rows stay where they
  are, with nothing pointing at them; remove them by hand. The v1 app library
  (`/xenon/api/v1/apps`) is not affected.
- **Old session history loses its legacy logs and profiling data.** The `Session` rows
  themselves are kept.

**Behaviour**

- The v1 path (`/xenon/api/v1`, `/ws/nodes`, `/wd/hub`, `/xenon/mcp`) is always served. Before,
  it was served only when `XENON_NODE_TOKEN` or the Node TLS listener was set. Nodes enroll with
  an organisation's `xne_` token; `XENON_NODE_TOKEN` stays as the shared enrollment into
  `org_default`.
- A WebSocket upgrade that no channel claims is refused with 404 straight away. A claimed one
  that sends nothing within 10 s is closed.
- `XENON_APPS_PATH` is no longer read.

### Added

- `node.online` and `node.offline` events on `GET /xenon/api/v1/events`. The dashboard's live
  activity shows them.
- Revoking a key, disabling a user or service account, removing a membership, changing a role,
  changing a password, logging out, and the SSO membership and password-policy changes now end
  the affected live event streams at once. A change made by the CLI or another Hub is picked up
  at the stream's 10 s re-check, which also ends a stream whose access has changed.

### Fixed

- A Hub restart no longer fails live v1 sessions. Only sessions with no live lease are failed,
  with the reason `hub_restart` and their own failure category. A session whose lease runs out
  with no client polling it is now closed by the dispatch pass. An Appium (`/wd/hub`) session
  cannot survive a restart (its tunnel lived in the old process), but its lease can: it shows
  as running until that lease lapses (up to 10 minutes), then closes as `lease expired`.
- An open live event stream no longer keeps a sign-in session from reaching its idle limit.
- The dashboard backs off when the Hub keeps dropping its live stream, shows "Live updates off"
  when it is refused (403/404), and polls less: nothing while the tab is hidden, and the Overview
  summary every 30 s over 30 days.
