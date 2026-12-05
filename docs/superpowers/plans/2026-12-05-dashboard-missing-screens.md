# Dashboard screens for built features: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give seven built features a place in the dashboard, without changing the Hub.

**Architecture:** Each feature gets a pure model file (request building, validation, labels: no
React, no network) with a mocha spec in `packages/hub/test/dashboard`, typed API calls in
`web/src/api.ts`, and a panel in the page where its subject already lives. Permission checks use
`useMe().can(...)` as existing screens do.

**Tech Stack:** React + TypeScript + Tailwind tokens (Vite), mocha + chai for model specs.

**Spec:** `docs/superpowers/specs/2026-12-05-dashboard-missing-screens-design.md`

## Global Constraints

- Follow `docs/spec/design-system.md` and run its checklist: ink and grey chrome, colour only for
  data or state beside a word or shape, tokens only (no hard-coded colours), Geist Mono only for
  identifiers, borders before shadows, no gradients, glows, eyebrows or label pills.
- No route, schema, protocol or dependency change. Writes go through `apiFetch` (CSRF included).
- Buttons a role cannot use are hidden, or disabled with the reason, never shown as working.
- After any layout change compare `document.documentElement.scrollWidth` with the viewport at 375
  and 768 px (AGENTS.md gotcha on wide tables).
- One pull request per task, each checked in the browser against the running Hub, reviewed with
  `/code-review` first.
- Phones are touched only through the demo app; device settings are tried on the iPhone and must
  be back to normal after cleanup.

## Review Focus

1. **Device settings on a device that lists none of the capabilities** → the panel says the
   device has no settings to change, instead of offering controls that answer 501.
2. **A settings apply that the Hub refuses (`unsupported`, `lease_not_held`, `device_busy`)** →
   the error is shown in words beside the button and the form keeps what the person typed.
3. **Pool edits that clash (`device_in_another_pool`, `name_taken`)** → the clashing devices or
   name are named in the error; nothing is half-saved.
4. **Metadata over the limits (33rd key, 65-character key, 257-character value, empty key,
   duplicate key)** → refused in the form before sending, with the limit stated.
5. **Tunnel hosts typed loosely (spaces, commas, blank lines, a missing port)** → parsed to
   `host:port` entries the Hub accepts; an entry without a port is flagged before sending.

---

### Task 1: Device settings during a session

**Files:**

- Create: `packages/hub/web/src/deviceConfigModel.ts`
- Create: `packages/hub/web/src/screens/DeviceSettingsPanel.tsx`
- Modify: `packages/hub/web/src/api.ts` (add the call)
- Modify: `packages/hub/web/src/screens/RemoteControl.tsx` (Tools tab shows the panel while `control` is set)
- Test: `packages/hub/test/dashboard/web-device-config.spec.ts`

**Interfaces:**

- Produces: `type SettingKey = 'locale' | 'timeZone' | 'appearance' | 'fontScale' | 'displayDensity' | 'time' | 'location'`;
  `SETTING_CAPABILITY: Record<SettingKey, string>` (`locale`→`device.locale`, `timeZone`→`device.time_zone`,
  `appearance`→`device.appearance`, `fontScale`→`device.font_scale`, `displayDensity`→`device.display_density`,
  `time`→`device.time`, `location`→`device.location`);
  `availableSettings(capabilities: string[] | null): SettingKey[]` (null → none);
  `interface SettingsForm { locale: string; timeZone: string; appearance: '' | 'light' | 'dark'; fontScale: string; displayDensity: string; time: string; latitude: string; longitude: string; clearLocation: boolean }`;
  `buildDeviceConfig(form: SettingsForm, available: SettingKey[]): { body: Record<string, unknown> } | { error: string }`
  (only filled, available fields; `clearLocation` sends `location: null`; at least one field or an error);
  `configErrorText(code: string, unsupported?: string[]): string`.
- Produces in api.ts: `configureSessionDevice(sessionId: string, body: Record<string, unknown>): Promise<{ applied: string[] }>`.

- [ ] **Step 1: Write the failing spec** with these cases:
  - `availableSettings(['device.locale','device.location','stream.open'])` deep-equals `['locale','location']`; `availableSettings(null)` is `[]`.
  - `buildDeviceConfig({...empty, locale: 'de-DE'}, ['locale'])` → `{ body: { locale: 'de-DE' } }`.
  - a field filled but not available is left out; nothing filled → `{ error: 'Choose at least one setting to change.' }`.
  - `locale: 'german'` → error mentioning `de-DE`; `timeZone: '../etc'` → error; `fontScale: '4'` → error naming 0.5 to 3; `displayDensity: '50'` → error naming 72 to 1000.
  - `latitude: '52.5', longitude: '13.4'` → `location: { latitude: 52.5, longitude: 13.4 }`; latitude `'91'` → error; `clearLocation: true` → `location: null`.
  - `time: '2026-12-05T10:00'` → `time` an ISO string in UTC.
  - `configErrorText('unsupported', ['device.locale'])` mentions the setting; `configErrorText('lease_not_held')` says control has ended.
- [ ] **Step 2: Run it and see it fail:** `pnpm --filter @xenon/hub exec mocha --no-config -r ts-node/register test/dashboard/web-device-config.spec.ts` → fails, module missing.
- [ ] **Step 3: Implement the model and the API call.** Validation patterns are the OpenAPI `SessionDeviceConfig` ones.
- [ ] **Step 4: Run the spec:** passes.
- [ ] **Step 5: Build the panel.** In Tools under Capture, a "Device settings" section shown only while the viewer holds control (`control` in RemoteControl.tsx); fields only for `availableSettings(device.capabilities)`; Apply sends `buildDeviceConfig`; success lists what was applied and the line "Put back when control ends." A device with none says "This device has no settings Xenon can change."
- [ ] **Step 6: Check:** `pnpm --filter @xenon/hub exec tsc --noEmit -p web/tsconfig.json`, `pnpm --filter @xenon/hub build:web`, `pnpm lint`.
- [ ] **Step 7: Commit:** `git commit -m "feat(dashboard): change device settings during a session"`

### Task 2: Pools

**Files:**

- Create: `packages/hub/web/src/poolModel.ts`
- Create: `packages/hub/web/src/screens/PoolsPanel.tsx`
- Modify: `packages/hub/web/src/api.ts`, `packages/hub/web/src/screens/Organization.tsx` (a `pools` tab beside `teams`, visible with `devices:read`; editing with `devices:maintain`)
- Test: `packages/hub/test/dashboard/web-pools.spec.ts`

**Interfaces:**

- Produces in api.ts: `interface PoolMember { type: 'user' | 'service_account' | 'team'; id: string }`;
  `interface Pool { id: string; name: string; description: string | null; devices: string[]; members: PoolMember[]; createdAt: string; updatedAt: string }`;
  `fetchPools(): Promise<Pool[]>`; `createPool(body: PoolBody): Promise<Pool>`; `updatePool(id: string, body: Partial<PoolBody>): Promise<Pool>`; `deletePool(id: string): Promise<void>`.
- Produces in poolModel.ts: `interface PoolBody { name: string; description?: string; devices: string[]; members: PoolMember[] }`;
  `poolBody(form: { name: string; description: string; devices: string[]; members: PoolMember[] }): { body: PoolBody } | { error: string }`;
  `poolErrorText(err: { error?: string; devices?: string[]; members?: PoolMember[] }): string`.

- [ ] **Step 1: Write the failing spec:** blank name → error; name trimmed; duplicate devices and members dropped; empty description left out; `poolErrorText({ error: 'device_in_another_pool', devices: ['u1'] })` names `u1`; `name_taken` and `unknown_member` give their own words.
- [ ] **Step 2: Run it:** fails.
- [ ] **Step 3: Implement the model and API calls.**
- [ ] **Step 4: Run it:** passes.
- [ ] **Step 5: Build the panel** after `TeamsPanel`'s pattern: a table (name, devices, members), a side panel to create or edit with a device picker from `fetchFarmDevices()` and a member picker from `fetchMembers()`, `fetchServiceAccounts()`, `fetchTeams()`; delete asks to confirm. Read-only without `devices:maintain`. Also remove the TeamsPanel comment line "Pools are edited over the API."
- [ ] **Step 6: Check** as in Task 1. **Step 7: Commit:** `feat(dashboard): manage device pools`

### Task 3: Quarantine and device metadata

**Files:**

- Create: `packages/hub/web/src/metadataModel.ts`
- Modify: `packages/hub/web/src/api.ts`, `packages/hub/web/src/screens/Devices.tsx` (Quarantine or Unquarantine beside Block, with a required reason), `packages/hub/web/src/screens/DeviceDetail.tsx` (metadata section, editable with `devices:maintain`)
- Test: `packages/hub/test/dashboard/web-metadata.spec.ts`

**Interfaces:**

- Produces in api.ts: `quarantineDevice(id: string, reason: string): Promise<void>`; `unquarantineDevice(id: string): Promise<void>`; `replaceDeviceMetadata(id: string, metadata: Record<string, string>): Promise<Record<string, string>>`; `metadata: Record<string, string>` on `FarmDevice` (the device list already carries it).
- Produces in metadataModel.ts: `metadataFromRows(rows: { key: string; value: string }[]): { metadata: Record<string, string> } | { error: string }` (blank rows ignored; limits 32 keys, keys 1 to 64 characters, values up to 256, no duplicate keys); `rowsFromMetadata(m: Record<string, string>): { key: string; value: string }[]` (sorted by key).

- [ ] **Step 1: Write the failing spec:** the five limits each give an error naming the limit; blank rows are ignored; round trip `metadataFromRows(rowsFromMetadata(m))` equals `m`.
- [ ] **Step 2–4:** fail, implement, pass.
- [ ] **Step 5: UI.** Quarantine needs a reason (button disabled until typed); a 409 says the device is in use. Unquarantine shows only for `state === 'QUARANTINED'`. Metadata shows as a key and value list, edited inline.
- [ ] **Step 6: Check.** **Step 7: Commit:** `feat(dashboard): quarantine devices and edit their metadata`

### Task 4: Private-network tunnels

**Files:**

- Create: `packages/hub/web/src/tunnelModel.ts`, `packages/hub/web/src/screens/Tunnels.tsx`
- Modify: `packages/hub/web/src/api.ts`, `packages/hub/web/src/shell.tsx` (route `tunnels`, label "Tunnels", group `fleet`, visible with `network_tunnels:use`), `packages/hub/web/src/App.tsx` (title and screen)
- Test: `packages/hub/test/dashboard/web-tunnels.spec.ts`

**Interfaces:**

- Produces in api.ts: `interface NetworkTunnel` per the OpenAPI schema; `fetchTunnels(): Promise<NetworkTunnel[]>`; `createTunnel(body: { name?: string; hosts: string[]; expiresInMinutes?: number }): Promise<NetworkTunnel>`; `closeTunnel(id: string): Promise<NetworkTunnel>`.
- Produces in tunnelModel.ts: `parseHosts(text: string): { hosts: string[] } | { error: string }` (split on newlines, commas and spaces; each `host:port`, host exact, `*.suffix` or `*`, port a number or `*`; 1 to 64 entries; duplicates dropped); `tunnelCommand(hubUrl: string, tunnelId: string): string` (the `xenon-tunnel` command from `packages/tunnel`'s README, no key in it); `tunnelStateLabel(t: NetworkTunnel): string`.

- [ ] **Step 1: Write the failing spec:** `'api.local:8080, *.corp:443\n\n*:*'` → three hosts; `'api.local'` → error naming the missing port; 65 entries → error; duplicates dropped; the command contains the tunnel id and never `xk_`.
- [ ] **Step 2–4:** fail, implement, pass. Read `packages/tunnel/README.md` for the exact command before writing `tunnelCommand`.
- [ ] **Step 5: Page:** table (name, hosts, state with the client attached or not, expires), "New tunnel" (name, hosts textarea, lifetime in hours, default 24), after creating show the command and `xenon:networkTunnel: <id>`; Close for the creator or an admin.
- [ ] **Step 6: Check.** **Step 7: Commit:** `feat(dashboard): private-network tunnels page`

### Task 5: Agent leases and the capture CA

**Files:**

- Create: `packages/hub/web/src/screens/AgentLeases.tsx`
- Modify: `packages/hub/web/src/api.ts`, `packages/hub/web/src/screens/Reservations.tsx` (a second view, "Agent leases", beside list and calendar), `packages/hub/web/src/screens/NetworkPanel.tsx` (a "CA certificate" download link)
- Test: `packages/hub/test/dashboard/web-agent-leases.spec.ts`

**Interfaces:**

- Produces in api.ts: `interface SdkLeaseSummary` per the OpenAPI schema; `fetchSdkLeases(): Promise<SdkLeaseSummary[]>`; `CAPTURE_CA_URL = '/xenon/api/v1/network-capture/ca'`.
- Produces in AgentLeases.tsx: `leaseKindLabel(l: SdkLeaseSummary): 'Agent (MCP)' | 'SDK'` and `leaseStateText(l: SdkLeaseSummary, now: number): string`, exported for the spec.

- [ ] **Step 1: Write the failing spec:** `heartbeatFree: true` → `'Agent (MCP)'`; a waiting lease's text says waiting and until when; a granted one says how long is left; an expired `expiresAt` says ended.
- [ ] **Step 2–4:** fail, implement, pass.
- [ ] **Step 5: UI:** table (kind, holder, devices with names, state, reason), view only, with the line "A lease ends when its holder releases it or stops sending heartbeats." The CA link downloads through the browser with the session cookie (`<a href download>`).
- [ ] **Step 6: Check.** **Step 7: Commit:** `feat(dashboard): agent leases view and capture CA download`

### Task 6: Browser checks, review and pull requests (per task)

For each task in order, before its PR:

- [ ] Run `pnpm lint`, `pnpm --filter @xenon/hub test`, the web type check and `build:web`.
- [ ] Serve the branch's dashboard (`pnpm --filter @xenon/hub dev:web`, proxied to the running Hub) and check the feature signed in as an org admin: the happy path, one refusal from the Review Focus list, a read-only view, and the 375 and 768 px widths.
- [ ] Task 1 only: change locale and location on the iPhone under control, then end control and confirm cleanup put them back (`device_events` and the phone's state after cleanup).
- [ ] `/code-review`, fix findings, push, open the PR with what was checked and what was not, and ask before merging.
