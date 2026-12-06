# Library App in Session Capabilities Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An Appium session that sets `appium:app: xenon://<app id>` gets that exact library build installed by Appium from a file the Node fetched and checked.

**Architecture:** The Hub resolves the reference before any lease (refusing what could never work and narrowing the device choice), stores a Hub-owned `xenon:libraryApp` with the request, and after the grant sends the Node an `app` block with `automation.start`. The Node downloads the build with the library's existing checked download, answers a local path, and the Hub puts that path in the capabilities Appium receives, scrubbing it from everything that comes back.

**Tech Stack:** TypeScript (Hub, mocha, Postgres suites with `FakeNode`), JSON Schema protocol v1, Rust (Node, `xenon-proto`).

**Spec:** `docs/superpowers/specs/2026-12-05-library-app-capability-design.md`. Read it first; this plan argues from it.

## Global Constraints

- Branch `rb/library-app-capability` (worktree `../xenon-orchestrator-wt-libapp`), based on `origin/main`.
- The reference is `xenon://<uuid>` (scheme case-insensitive) or a bare UUID. Nothing else is a reference.
- Node capability and `supported_commands` name: `automation.app`.
- Hub-owned capability: `xenon:libraryApp: { id, packageId, devices? }`. Never trusted from a client, never forwarded to Appium.
- No signed URL anywhere but the command to the Node. No Node path in: the stored request, `Session.sessionCapabilities`, the timeline, an end reason, the audit trail, a Hub log line, a reply to the client. Exempt: Appium's own log on the Node, and its masked upload under `xenon:debugLog`, which names the local file as it would any `appium:app` path.
- Permission: `artifacts:read` (with `sessions:create`); not `devices:control`.
- Protocol additions are optional fields; `packages/core/src/**/v1.generated.ts` is generated, never edited.
- Hub single-file test command: `pnpm --filter @xenon/hub exec mocha --no-config -r ts-node/register --exit <file>`. `*.pg.spec.ts` need `XENON_TEST_DATABASE_URL` (AGENTS.md, "Commands"); remove the test container afterwards.
- Comments say why. Commit messages `type(scope): summary`, no attribution lines.
- Two decisions made while planning, already written into the spec:
  1. The device restriction uses `LeaseRequest.deviceIds` (`Device.id`, already uncapped) rather than udid spellings.
  2. The Node fetches inside `start_with`, after the start is reserved, so a stop can cancel it; the Hub signs this one URL for 600 s instead of the default 60 s, since a simulator's settle wait comes first.

## Review Focus

1. Appium answers `session not created` with the local path in its message: the client, the timeline and `Session.sessionCapabilities` must show `xenon://<id>`, not the path (Task 7).
2. The test names its app as `appPackage` bare or inside `appium:options`, and also a library app with another package: the test's own wins everywhere (Task 2).
3. A client of `POST /xenon/api/v1/sessions` or `/session-groups` sends its own `xenon:libraryApp` with `devices`: it is dropped, and restricts nothing (Task 4).
4. `XENON://<UUID IN CAPITALS>` and a bare id in `app` inside `appium:options`: both resolve (Task 1, Task 7).
5. The app is deleted while the request waits in the queue: the session ends failed with "unknown app", the device goes back through cleanup, and no `automation.start` is sent (Task 7).

---

### Task 0: Check the premise on the phones (no code)

Approach B rests on Appium installing a local file itself on a leased lab phone. The acceptance suite has only ever installed through the library, so this has not been seen. Needs the person: it uses their phones and the deployed Hub.

- [ ] **Step 1:** Put the demo APK and the re-signed demo IPA in a directory on the Node's Mac.
- [ ] **Step 2:** Through the deployed Hub's `/wd/hub`, run one session per phone with `appium:app` set to that absolute path: once plain, once with `appium:fullReset: true`.
- [ ] **Step 3:** Expected: all four sessions start with the app in front, and on the iPhone the Node logs no capture re-enumeration warning and the session's first commands succeed. If the iPhone install fails or cuts the session, stop and return to the design (approach C for iOS) before Task 1.
- [ ] **Step 4:** Note the result in the spec under Tests.

### Task 1: Read the reference from capabilities

**Files:**

- Create: `packages/hub/src/automation/libraryAppRef.ts`
- Test: `packages/hub/test/library-app-ref.spec.ts`

**Interfaces:**

- Produces:

  ```ts
  export interface LibraryAppRef {
    appId: string;
    written: string;
  } // appId lower-case
  export function readLibraryAppRef(
    caps: Record<string, unknown>,
  ): LibraryAppRef | null | { refusal: string };
  /** A copy of caps with every spelling that held the app set to `value`. */
  export function withApp(caps: Record<string, unknown>, value: string): Record<string, unknown>;
  /** `text` with every occurrence of `path` (also JSON-escaped) replaced by `written`. */
  export function scrubAppPath(text: string, path: string, written: string): string;
  ```

- [ ] **Step 1: Write the failing tests**

Spellings are `app` and `appium:app`, at the top level and inside `appium:options` and `options`. Cases, each one `it`:

- `xenon://<uuid>`, `XENON://<UUID>` and the bare uuid each return `{ appId: <lower-case uuid>, written: <as sent> }`, for each of the four places.
- `https://x/app.apk`, `/tmp/a.apk`, `com.acme.shop`, `""`, `undefined`, a number → `null`.
- `xenon://not-a-uuid` and `xenon://` → `{ refusal }` whose text contains `xenon://`.
- `appium:app` a reference and `app` inside `appium:options` a different value → `{ refusal }`; the same reference twice → the ref.
- A reference as a string in `appium:otherApps`, in a JSON-array string there, or in an array there → `{ refusal }` containing `otherApps`.
- `withApp` replaces all four spellings, leaves other keys and the input object untouched.
- `scrubAppPath('{"app":"/t/a b\\"c.apk"}', '/t/a b"c.apk', 'xenon://1')` → `{"app":"xenon://1"}`; a text without the path is returned unchanged.

- [ ] **Step 2: Run** `... test/library-app-ref.spec.ts` → FAIL, module not found.
- [ ] **Step 3: Implement the three functions.** UUID test: `/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i`.
- [ ] **Step 4: Run** → PASS. `pnpm --filter @xenon/hub lint`.
- [ ] **Step 5: Commit** `feat(hub): read a library app reference from session capabilities`

### Task 2: One answer to "which app is this session's"

**Files:**

- Create: `packages/hub/src/session/sessionApp.ts`
- Modify: `packages/hub/src/session/SessionMetricsService.ts` (`sessionAppPackage`, `metricsFor`), `packages/hub/src/session/SessionPerformance.ts` (`namesItsApp`)
- Test: `packages/hub/test/session-app.spec.ts`

**Interfaces:**

- Produces:

  ```ts
  export const LIBRARY_APP_CAPABILITY = 'xenon:libraryApp';
  export interface LibraryAppBinding {
    id: string;
    packageId: string;
    devices?: string[];
  } // devices: Device.id
  export function libraryAppOf(caps: Record<string, unknown>): LibraryAppBinding | null; // null unless well formed
  /** The test's own appPackage / bundleId in any spelling, else the library app's; a valid id or undefined. */
  export function sessionApp(caps: Record<string, unknown>, platform: string): string | undefined;
  ```

  `sessionAppPackage` stays exported with its signature and delegates to `sessionApp`.

- [ ] **Step 1: Write the failing tests**
  - Android: `appium:appPackage`, bare `appPackage`, and either inside `appium:options` / `options` are each returned; iOS likewise for `bundleId`.
  - Only `xenon:libraryApp: { id, packageId: 'com.acme.shop' }` → `'com.acme.shop'`.
  - Test's own `appPackage: 'com.other'` inside `appium:options` plus the library app → `'com.other'`.
  - A library `packageId` of `'a; rm -rf /'` → `undefined` (same check as today: `JAVA_PACKAGE` and length ≤ 255 on Android, `validPackageId('ios', …)` on iOS).
  - `metricsFor(caps, 'android')` with only the library app → `{ app_package: 'com.acme.shop' }`; with `'ios'` → `{ app_bundle_id: … }`.
  - `requestedThresholds` (SessionPerformance) with `appCpu` and only a library app no longer returns the "need the session's app" refusal.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement `sessionApp`, and make the three readers use it.** `namesItsApp` reads the platform as it does today.
- [ ] **Step 4: Run** this spec and `test/session-metrics*.spec.ts`, `test/session-performance*.spec.ts` (whatever exists under those names) → PASS.
- [ ] **Step 5: Commit** `refactor(hub): one reader for a session's app, library app as fallback`

### Task 3: Resolve a library app for a session

**Files:**

- Modify: `packages/hub/src/apps/AppLibraryService.ts`, `packages/hub/src/artifacts/ArtifactService.ts` (`presignDownloadFor`), `packages/hub/src/artifacts/ArtifactStore.ts` (`presignDownload`)
- Test: `packages/hub/test/integration/app-library.pg.spec.ts` (new `describe('for a session')`)

**Interfaces:**

- Consumes: `installRefusal`, `isFarmApp`, `find`, `teamWhere`, `TeamVisibility` as `AppLibraryService` uses them today.
- Produces, on `AppLibraryService`:

  ```ts
  export interface SessionAppWanted { platform?: string; deviceType?: string; udid?: string; udids?: string[] }
  export interface ResolvedSessionApp {
    id: string; packageId: string; platform: 'android' | 'ios';
    deviceType?: 'real' | 'simulator';       // what to pin, iOS only
    deviceIds: string[] | null;              // null: any device
  }
  resolveForSession(p: Principal, appId: string, wanted: SessionAppWanted): Promise<ResolvedSessionApp>;
  /** After the grant: the Node's `app` params, re-checked for that device. */
  startParams(p: Principal, appId: string, device: { id: string; udid: string }): Promise<{
    app_id: string; platform: string; package_id: string; size_bytes: number; sha256: string;
    download: { url: string; expires_at: string };
  }>;
  ```

  Both throw `AppLibraryError`. `presignDownloadFor(row, ttlSeconds?)` and `presignDownload(object, ttlSeconds?)` take an optional lifetime; absent, behaviour is unchanged.

- [ ] **Step 1: Write the failing tests** (seed apps the way this spec file already does)
  - Unknown id, another organisation's app, and another team's app (viewer not in it) all throw `404 not_found` with the same message.
  - A caller without `artifacts:read` → `403 forbidden`.
  - `dev.xenon.*` app → `403 protected_app`. Artifact not `AVAILABLE` → `409 app_unavailable`.
  - `wanted.platform: 'ios'` for an APK → `422 platform_mismatch`.
  - Simulator build → `deviceType: 'simulator'`; IPA → `'real'`; APK → `undefined`. `wanted.deviceType: 'real'` with a simulator build → `409 wrong_target`.
  - Expired profile → `422 profile_expired`.
  - Profile listing `['AAA', 'bbb']` with organisation devices `aaa`, `BBB`, `ccc` (the caller may see all) → `deviceIds` is exactly the ids of `aaa` and `BBB`. A device hidden from the caller by a team pool is left out. None in the lab → `422 device_not_provisioned`.
  - `wanted.udid: 'ccc'` (or `udids: ['ccc']`) → `422 device_not_provisioned`; `wanted.udids: ['aaa','ccc']` → only `aaa`'s id.
  - Profile `devices: 'all'` and Android → `deviceIds: null`.
  - `startParams` for a device not in the profile → `422 device_not_provisioned`; for a device whose reported capabilities lack `app.install` → `501 unsupported`; after the app is deleted → `404 not_found`; success → the six fields, `expires_at` about 600 s ahead.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.** `startParams` signs with `ttlSeconds: 600` (constant `SESSION_APP_URL_TTL_S`), capped by nothing else. Device visibility comes from the same `visibility` option the service already holds.
- [ ] **Step 4: Run** the whole file → PASS.
- [ ] **Step 5: Commit** `feat(hub): resolve a library app for an Appium session`

### Task 4: Carry the app with the request and restrict the device choice

**Files:**

- Modify: `packages/hub/src/session/LeasedSessionService.ts` (`CreateSessionOptions`, `createSession`, `createSessionGroup`, `checkRequest`, `criteriaFor`)
- Test: `packages/hub/test/integration/session-library-app.pg.spec.ts` (new)

**Interfaces:**

- Consumes: `LIBRARY_APP_CAPABILITY`, `LibraryAppBinding`, `libraryAppOf` (Task 2).
- Produces: `CreateSessionOptions.libraryApp?: LibraryAppBinding`.

- [ ] **Step 1: Write the failing tests**
  - `create(p, { platformName: 'Android', 'xenon:libraryApp': { id: 'x', packageId: 'p', devices: [idOfB] } })` with no `libraryApp` option, devices A and B free → the stored request has no `xenon:libraryApp`, and either device may be granted (assert the stored capabilities, not which device).
  - `createGroup` with the same forged capability in a member → not stored.
  - `create(p, caps, { libraryApp: { id, packageId, devices: [idOfB] } })` with A and B free → B is granted; the stored request holds exactly that binding.
  - The same with B leased → `QUEUED`, then granted B once it is free; A is never granted.
  - On an SDK lease whose member is A, with `devices: [idOfB]` → refused before queueing (`SdkLeaseError`, 409) rather than waiting.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.** Both intakes delete the client's capability, then set it from the option. `checkRequest` already binds an SDK lease (`bindLease`): there, a lease member's device outside the binding's `devices` throws `SdkLeaseError` 409, so it never queues. `criteriaFor` passes `deviceIds` from the binding; on an SDK lease the member's device stays the only one. (`LeaseService.candidatesTx` applies `deviceIds` as a plain `d.id = ANY(...)` filter.)
- [ ] **Step 4: Run** this file, `session-queue.pg.spec.ts`, `session-groups.pg.spec.ts`, `lease-service.pg.spec.ts` → PASS.
- [ ] **Step 5: Commit** `feat(hub): a session request carries its library app and the devices it may run on`

### Task 5: Protocol

**Files:**

- Modify: `proto/node-v1/protocol.schema.json`, `proto/node-v1/fixtures/valid.json`, `crates/xenon-proto/src/lib.rs` (or the file holding `AutomationStartResult`), `packages/core` generated types via the generator, `docs/spec/node-protocol.md` (one paragraph on `app`, where `network_profile` at start is described)

**Interfaces:**

- Produces: `AutomationStartResult.app?: { path: string }` (schema title `StartAppAnswer`; Rust `Option<StartAppAnswer>` with `#[serde(default, skip_serializing_if = "Option::is_none")]`); TypeScript `nodeProtocol.AutomationStartResult['app']`.

- [ ] **Step 1:** Add `app` to `AutomationStartResult` in the schema (`path`: string, 1 to 4096 characters). Append to the `Command.params` description: "automation.start may also carry app {app_id, platform, package_id, size_bytes, sha256, download {url, expires_at}} (docs/adr/0060), as app.install's params: the Node fetches the build, checks its size and SHA-256, keeps it until the session stops and answers its local path in AutomationStartResult.app; a fetch or check that fails fails the start with app.install's codes and starts no Appium. Sent only to Nodes that list automation.app in supported_commands; an older Node ignores it."
- [ ] **Step 2:** Add a `command.result` fixture to `valid.json` whose result has `app: { path: "/var/xenon/session-apps/0a1b2c.apk" }`.
- [ ] **Step 3:** `pnpm --filter @xenon/core proto:gen`; add the Rust field and struct.
- [ ] **Step 4: Run** `pnpm --filter @xenon/core test` and `cargo test -p xenon-proto` → PASS (the stale-generated-file test and the fixture round trip).
- [ ] **Step 5: Commit** `feat(proto): automation.start may carry a library app`

### Task 6: The Node fetches the app for the session

**Files:**

- Modify: `crates/xenon-node/src/apps.rs`, `crates/xenon-node/src/automation.rs`, `crates/xenon-node/src/capabilities.rs`, `crates/xenon-node/src/hub.rs` (hello list, wiring), `crates/xenon-node/src/main.rs` (wiring), `crates/xenon-node/README.md`

**Interfaces:**

- Consumes: `apps.rs`: `install_spec`, `download`, `TempFile`, `is_kept`, the simulator baseline and `sim_install`.
- Produces:

  ```rust
  // apps.rs
  pub const SESSION_APP: &str = "automation.app";
  /// A build fetched for one Appium session; its files go when this is dropped.
  pub struct SessionApp { /* file, unpacked dir */ }
  impl SessionApp { pub fn path(&self) -> &Path }   // the .apk/.ipa, or the unpacked .app on a simulator
  impl Apps {
      /// None when the start carries no `app`.
      pub async fn fetch_for_session(&self, command: &Command, platform: Platform, deadline: Duration)
          -> Result<Option<SessionApp>, Failure>;
      pub fn clear_session_apps(&self);              // at Node start
  }
  // automation.rs: `Automation` is already an `Arc` when `Apps` is built (hub.rs), so apps are
  // passed per call, as `profiles` is.
  pub async fn start_with(self: Arc<Self>, command: &Command,
      profiles: Option<Arc<NetworkProfiles>>, apps: Option<Arc<Apps>>) -> CommandResult
  ```

  `Running` and `Unserved` each gain `app: Option<SessionApp>`.

- [ ] **Step 1: Write the failing tests** (`apps.rs` tests serve bytes from a local `TcpListener`, as its download tests do)
  - Right bytes → a file under `<dir>/session-apps/`, mode 0600 in a 0700 directory, named 24 hex characters plus `.apk`; dropping the `SessionApp` removes it.
  - Wrong SHA-256, larger than `size_bytes`, a 302 answer → `download_failed`, nothing left on disk, no path in the message.
  - `package_id` `dev.xenon.agent` → `protected_app`; `platform: ios` for an Android device → `platform_mismatch`.
  - A simulator udid without the opt-in → `unsupported`; with it and the package in the baseline → `baseline_app`.
  - A `deadline` shorter than the server's delay → `download_failed`, file removed.
  - No `app` param → `Ok(None)`.
  - `capabilities.rs`: `of_device` lists `automation.app` for Android and a real iPhone, and for a simulator only with the install opt-in.
  - `automation.rs`: a start whose `app` fetch fails answers the fetch's code and starts no Appium (the existing fake-Appium start tests show how to assert that); a cancelled ticket during the fetch ends it and removes the file; a successful start's result carries `app.path`.
- [ ] **Step 2: Run** `cargo test -p xenon-node apps:: automation:: capabilities::` → FAIL.
- [ ] **Step 3: Implement.** In `start_with`, after `reserve` and the lease check, before the network profile: `tokio::select!` between `ticket.cancelled()` and `apps.fetch_for_session`; a start that carries `app` with `apps` None answers `unsupported` with deadline 270 s; check the lease again after it. The error code of a failed fetch is the `Failure`'s own code. Move the `SessionApp` into `Running` on success and into `Unserved` or drop it on every failure path. Add `SESSION_APP` to `supported_commands` in `hub.rs` and to the device capabilities beside `APP_INSTALL`. Call `clear_session_apps` once at start-up.
- [ ] **Step 4: Run** `cargo test -p xenon-node && cargo clippy --all-targets -- -D warnings && cargo fmt --all --check` → clean.
- [ ] **Step 5: Commit** `feat(node): fetch a library app for an Appium session`

### Task 7: Wire it through `/wd/hub`

**Files:**

- Modify: `packages/hub/src/automation/AutomationService.ts` (`AutomationOptions`, `createSession`, `capabilitiesForDevice`), `packages/hub/src/server.ts` (pass `apps: appLibrary`), `packages/hub/test/support/FakeNode.ts`
- Test: `packages/hub/test/integration/automation-library-app.pg.spec.ts` (new)

**Interfaces:**

- Consumes: Task 1 (`readLibraryAppRef`, `withApp`, `scrubAppPath`), Task 2 (`LIBRARY_APP_CAPABILITY`), Task 3 (`resolveForSession`, `startParams`), Task 4 (`libraryApp` option), Task 5 (`AutomationStartResult.app`).
- Produces: `AutomationOptions.apps?: Pick<AppLibraryService, 'resolveForSession' | 'startParams'>`; constants `AUTOMATION_APP = 'automation.app'`, `APP_START_ALLOWANCE_MS = 300_000`, `START_RENEW_INTERVAL_MS = 60_000`. `FakeNode` gains `startApps: Record<string, any>[]` (each start's `app` param) and answers `app: { path: '/fake/session-apps/<app_id>.apk' }` when a start carries one; `stops: string[]` if it does not already record `automation.stop`.

- [ ] **Step 1: Write the failing tests.** Each creates the session through the service's WebDriver entry the way `automation.pg.spec.ts` does, with a `FakeNode` listing `automation.app` in `supportedCommands` and its devices reporting `automation.app` and `app.install`.
  - **Happy path:** `appium:app: 'xenon://<id>'` → 200. The fake Appium's `POST /session` body has `appium:app` equal to the fake path and no `xenon:libraryApp`. `FakeNode.startApps[0]` has the app's `sha256` and a `download.url`. The reply's capabilities, the stored `session_requests.capabilities`, `Session.sessionCapabilities` and every `session_commands` row contain `xenon://<id>` and neither `/fake/session-apps` nor the URL. An `app.install` audit event with `via: 'capability'`, outcome success.
  - **Spellings:** `app` inside `appium:options` with a bare upper-case id → the same, path substituted inside `appium:options`.
  - **Before the lease**, each answering without any device leaving `AVAILABLE` and with a failure audit event: no `apps` option → 400 "no app library"; unknown id → 400 "unknown app"; another team's app → the same body; APK with `platformName: 'iOS'` → 400; a key without `artifacts:read` → 403; `xenon://nope` → 400.
  - **Platform filled in:** no `platformName`, an APK → granted an Android device.
  - **Selection:** two Android devices, only the second reports `automation.app` → the second is granted; with none reporting it the request waits and ends `no_device`.
  - **Client's own capability:** a client-sent `xenon:libraryApp` with no `appium:app` reference → not stored, not forwarded.
  - **Deleted while queued:** device busy, app deleted, device freed → 500 `session not created` "unknown app", no `automation.start` sent, device ends `AVAILABLE` after cleanup.
  - **Old Node at the grant:** device reports the capability but the Node's `supportedCommands` lacks `automation.app` → 500 naming the upgrade, no start sent.
  - **Appium refuses, quoting the path:** `fakeNode.appium` answers `POST /session` with 500 and a message containing the fake path → the client's message and the timeline entry contain `xenon://<id>` instead; `automation.stop` was sent; audit failure.
  - **Node refuses the fetch:** start fails with `download_failed` → 500 whose message names the download, `automation.stop` sent, session failed, end reason `appium_start_failed`.
  - **Renewal:** `leaseTtlMs: 2000`, `START_RENEW_INTERVAL_MS` overridable through a new option `startRenewIntervalMs: 500`, `appiumDelayMs` 4000 on `POST /session` → the session starts, and the lease's `expires_at` read during the delay is later than the grant's (call `leases.expireDue()` at 3000 ms to prove nothing was due). With renewal made to fail (end the session from the test during the delay) → the create answers 500 and the Appium session is deleted.
  - **Later replies:** `fakeNode.appium` answers `GET /session/:id` (get capabilities) with the fake path in `appium:app` → the client sees `xenon://<id>`.
  - **Crash filing:** a `session.crash` for the app's package on such a session (no `appPackage`) is stored with `app: true` (follow `session-crashes.pg.spec.ts`).
  - **Unchanged:** `appium:app: 'https://x/a.apk'` is forwarded as written and no `app` goes to the Node.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement in `createSession`, in this order.**
  1. Right after `translatePluginCapabilities`: delete a client `xenon:libraryApp`; `readLibraryAppRef`; on a ref, check `this.apps` and `can(principal, 'artifacts:read')`, call `resolveForSession` with the request's `platformName`, `xenon:deviceType`, `appium:udid`, `xenon:udids` and the SDK lease member's device; then set `platformName` when absent, `xenon:deviceType` when the app pins one, and add `AUTOMATION_APP` to `xenon:capabilities` the way capture adds its own. `AppLibraryError` → `webdriverError(status ≥ 500 ? 500 : status === 403 ? 403 : 400, …)`.
  2. Pass `libraryApp: { id, packageId, devices }` to `this.sessions.create`.
  3. After the grant, before `appInstallsAllowed`: `gateway.supports(nodeId, AUTOMATION_APP)`, then `startParams`; a refusal ends the session as failed (`library_app_unavailable`) like the neighbouring checks.
  4. For every `/wd/hub` create, with or without an app (a slow WebDriverAgent start has the same exposure), start a renewal timer at the grant (`this.sessions.renew(sessionId, orgId, this.leaseTtlMs)` every interval); a `null` renewal sets a flag checked after `automation.start` and after `POST /session`; clear the timer in a `finally`.
  5. Send `app` with `automation.start`; add `APP_START_ALLOWANCE_MS` to its timeout. Read `startAnswer.app.path`; absent → failure.
  6. `capabilitiesForDevice(withApp(requested, path), device)`; `capabilitiesForDevice` also deletes `xenon:libraryApp` (top level and inside `appium:options`).
  7. Pass every Appium reply body and error message of the create through `scrubAppPath` before `started(...)`, before `sessionCapabilities` is stored and before it is returned. Keep `{ path, written }` on the active session and scrub replies of later commands the same way in `forward`'s caller. Replies can be 64 MB: test the raw `Buffer` with `includes(path)` first and decode only on a hit.
  8. On every failure after a start that carried an app, call `stopOnNode` (today it runs only with a network channel).
  9. Audit `app.install` (`via: 'capability'`) on success after `POST /session`, on failure with the refusal's code; never the URL or path. A fetch the Node refuses ends the session with `appium_start_failed`, as any failed start does.
- [ ] **Step 4: Run** this file, then `automation.pg.spec.ts`, `network-capture.pg.spec.ts`, `network-profiles.pg.spec.ts`, `session-crashes.pg.spec.ts`, `isolation-matrix.pg.spec.ts` → PASS. `pnpm lint`.
- [ ] **Step 5: Commit** `feat(hub): install a library app named in appium:app (xenon://<id>)`

### Task 8: Documents, full checks, device runs

**Files:**

- Create: `docs/adr/0060-library-app-in-session-capabilities.md`
- Modify: `docs/spec/feature-catalogue.md` (row `APP-019`, P1; INT-019 note; Summary counts for area 7 and the total; delete the three repeated Summary tables), `docs/cli.md` ("A CI job": upload, then tests with `xenon://$APP`), `AGENTS.md` (App library paragraph), `docs/adr/0058-crash-and-anr-detection.md` (the `appium:app`-only limit no longer holds for library apps), `CHANGELOG.md` (Unreleased → Added)

- [ ] **Step 1:** Write the ADR (context, the three approaches, decision, the reference rules, permission exception, what is not built: `otherApps`, lease-only sessions, a Node cache, "latest"). Update the other documents.
- [ ] **Step 2: Run** `pnpm lint && pnpm build && pnpm test`, the Postgres suites (`XENON_TEST_DATABASE_URL`, MinIO for the artifact and app-library suites), and `cargo test && cargo clippy --all-targets -- -D warnings`. All green three times for the new Postgres files. Remove the test containers.
- [ ] **Step 3: Real devices** (needs the person: redeploys the local Hub and Node; keep the deployment's compose file). Upload the demo APK and the re-signed demo IPA; run one WebdriverIO session per phone with `appium:app: xenon://<id>`, once plain, once `appium:noReset: true`, once `appium:fullReset: true`; confirm the app launches, the session's `sessionCapabilities` and Appium debug log (`xenon:debugLog`) show no storage URL, and the file is gone from the Node's `session-apps` directory after the session. Record what ran and what did not (simulator, a large build) in the ADR and the catalogue row's status (🟡 until both phones pass).
- [ ] **Step 4: Commit** `docs: library apps in session capabilities (ADR-0060)`
- [ ] **Step 5:** `/code-review`, then push and open the PR.
