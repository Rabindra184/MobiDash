# Identity, Organisations, Roles and Scoped API Keys Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every Hub request resolves to an organisation-scoped principal with a role; people sign in with email and password, machines with hashed scoped API keys; organisation B can never see or touch organisation A.

**Architecture:** One `PrincipalResolver` (`packages/hub/src/auth/`) turns a cookie or API key into a `Principal` and is the only credential check, used by Express middleware, WebSocket upgrades and Socket.io. Services take `orgId` as a required argument; a single role → permission table decides what a principal may do. The existing `XENON_API_KEY` becomes the bootstrap admin of a fixed default organisation so upgrades need no configuration.

**Tech Stack:** TypeScript, Express 4, `ws`, Socket.io 4, Prisma 5 on Postgres 16, `node:crypto` (scrypt, randomBytes, timingSafeEqual, sha256), mocha + chai + supertest, React 18 dashboard (Vite).

**Spec:** `docs/superpowers/specs/2026-11-21-identity-and-tenancy-design.md`

## Global Constraints

- Default organisation id is the fixed string `org_default`, name "Default".
- Roles, exactly: `platform_admin`, `org_admin`, `engineer`, `viewer`. Platform admin is `users.platform_admin`, not a membership role.
- API key format `xk_<prefix>_<secret>`: prefix 8 chars, secret = 32 random bytes base64url; stored as SHA-256 hex of the whole key; looked up by prefix; compared with `timingSafeEqual`.
- Session and one-time tokens: 32 random bytes base64url, stored as SHA-256 hex.
- Passwords: scrypt from `node:crypto`, parameters stored with the hash (`scrypt$N$r$p$saltB64$hashB64`, N=2^15, r=8, p=1, 64-byte key); minimum 12 characters; refused if in the built-in common-password list; no composition rules.
- Cookie `xenon_session`: `HttpOnly`, `SameSite=Lax`, `Path=/xenon`, `Secure` unless the request host is `localhost`/`127.0.0.1` over plain HTTP. Idle timeout 12 h, absolute 7 days.
- CSRF header `X-Xenon-CSRF` required on cookie-authenticated `POST|PUT|PATCH|DELETE`; API-key requests exempt. Cookie-authenticated WebSocket/Socket.io upgrades require an allowed `Origin` (the Hub's own origin or `XENON_ALLOWED_ORIGINS`).
- Invite links expire after 7 days, reset links after 1 hour; both single use.
- Another organisation's resource answers **404**, not 403. Missing permission inside your own organisation answers 403. No principal answers 401.
- Login failure message is identical for unknown email and wrong password: `Invalid email or password`.
- All secret comparisons constant-time. No secret in logs.
- Unset `XENON_API_KEY` + `NODE_ENV !== 'production'` → bootstrap principal with a startup warning; in production the Hub refuses to start unless `XENON_API_KEY` is set or an org-admin user or key exists.
- Real-Postgres suites are `*.pg.spec.ts` using `createTestDb` (`packages/hub/test/support/testDb.ts`); run with `XENON_TEST_DATABASE_URL` set (see `AGENTS.md`).
- Prettier 100 cols; commit messages `type(scope): summary`.

## Review Focus

1. **Upgrading an existing install** that only sets `XENON_API_KEY` and has rows in every table: after migrating, the dashboard, `/wd/hub`, reservations and v1 sessions all work and show the old data. → test in Task 4 and Task 18.
2. **Email case and whitespace:** `" Bob@Example.com"` and `"bob@example.com"` are the same account at sign-up, sign-in, invite and reset. → test in Task 12.
3. **Removing a person while they watch a stream or have the dashboard open:** their stream WebSocket and Socket.io connection close within a second. → test in Task 14.
4. **A key revoked mid-run:** the next `/wd/hub` command and the next stream frame request with that key get 401, not success from a cache. → test in Task 10.
5. **Orphaning an organisation:** the last org admin cannot demote or remove themselves, and the last platform admin cannot drop the flag. → test in Task 16.

---

## File map

| File                                                                                                             | Responsibility                                                                                          |
| ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ------------ |
| `packages/hub/src/auth/principal.ts`                                                                             | `Principal`, `Role`, `Permission`, `ROLE_PERMISSIONS`, `can()`, `DEFAULT_ORG_ID`, `BOOTSTRAP_PRINCIPAL` |
| `packages/hub/src/auth/secrets.ts`                                                                               | `safeEqual`, `randomToken`, `sha256Hex` (moved out of `NodeGateway.ts`)                                 |
| `packages/hub/src/auth/credentials.ts`                                                                           | extract a credential from an HTTP request (cookie, header, bearer, basic, query)                        |
| `packages/hub/src/auth/PrincipalResolver.ts`                                                                     | credential → `Principal \| null`                                                                        |
| `packages/hub/src/auth/middleware.ts`                                                                            | `requireAuth`, `requirePermission`, `csrfGuard`, `notFoundForOtherOrg` helper                           |
| `packages/hub/src/auth/ApiKeyService.ts`                                                                         | create, verify, list, revoke API keys                                                                   |
| `packages/hub/src/auth/passwords.ts`                                                                             | hash, verify, policy                                                                                    |
| `packages/hub/src/auth/common-passwords.ts`                                                                      | built-in list (top ~1,000)                                                                              |
| `packages/hub/src/auth/UserService.ts`                                                                           | users, memberships, service accounts                                                                    |
| `packages/hub/src/auth/UserSessionService.ts`                                                                    | browser sessions                                                                                        |
| `packages/hub/src/auth/UserTokenService.ts`                                                                      | invite and reset links                                                                                  |
| `packages/hub/src/auth/LoginRateLimiter.ts`                                                                      | per-email and per-IP attempt limits                                                                     |
| `packages/hub/src/auth/Revocation.ts`                                                                            | revoke sessions and close sockets for an actor                                                          |
| `packages/hub/src/routers/auth.router.ts`                                                                        | login, logout, password, invite, reset                                                                  |
| `packages/hub/src/routers/identity.router.ts`                                                                    | `/me`, api-keys, members, service accounts, organisations, org switch                                   |
| `packages/hub/src/cli/admin.ts`                                                                                  | `xenon-hub admin create-key                                                                             | create-user` |
| `packages/core/prisma/migrations/20261122000000_identity_and_tenancy/`                                           | tables, default org, backfill                                                                           |
| `packages/hub/web/src/LoginGate.tsx`, `api.ts`, `realtime.ts`, `screens/Account.tsx`, `screens/Organization.tsx` | dashboard                                                                                               |

---

## Slice 1 — one principal resolver, no behaviour change

### Task 1: Principal model and permission table

**Files:**

- Create: `packages/hub/src/auth/principal.ts`, `packages/hub/src/auth/secrets.ts`
- Modify: `packages/hub/src/node-gateway/NodeGateway.ts` (import `safeEqual`, `sha256Hex` from `auth/secrets`; delete local copies at :85-92)
- Test: `packages/hub/test/auth/principal.spec.ts`, `packages/hub/test/auth/secrets.spec.ts`

**Interfaces:**

- Produces:
  - `type Role = 'platform_admin' | 'org_admin' | 'engineer' | 'viewer'`
  - `type Permission = 'devices:read' | 'streams:view' | 'sessions:create' | 'devices:control' | 'reservations:own' | 'devices:maintain' | 'keys:manage_own' | 'keys:manage' | 'members:manage' | 'nodes:manage' | 'orgs:manage' | 'legacy:access'`
  - `interface Principal { orgId: string; actor: { type: 'user' | 'service_account' | 'bootstrap'; id: string }; role: Role; platformAdmin: boolean; scopes: Permission[] | 'all'; keyId?: string; sessionId?: string; via: 'cookie' | 'key' | 'bootstrap' }`
  - `const DEFAULT_ORG_ID = 'org_default'`
  - `const BOOTSTRAP_PRINCIPAL: Principal` (orgId `org_default`, actor `{type:'bootstrap', id:'bootstrap'}`, role `org_admin`, platformAdmin `true`, scopes `'all'`, via `'bootstrap'`)
  - `can(p: Principal, perm: Permission): boolean` — true when the role grants it (or `platformAdmin` grants it) **and** scopes is `'all'` or includes it
  - `safeEqual(a: string, b: string): boolean`, `randomToken(bytes = 32): string` (base64url), `sha256Hex(s: string): string`

- [ ] **Step 1: Write the failing tests.** `principal.spec.ts`: one `it` per row of the spec's permission table, e.g. `expect(can(asRole('viewer'), 'streams:view')).to.equal(true)`, `expect(can(asRole('viewer'), 'devices:control')).to.equal(false)`, `expect(can(asRole('engineer'), 'devices:maintain')).to.equal(false)`, `expect(can(asRole('org_admin'), 'nodes:manage')).to.equal(false)`, platformAdmin grants `nodes:manage`, `orgs:manage`, `legacy:access`; a key scoped to `['devices:read']` on an org_admin cannot `sessions:create`; scopes can't widen (viewer with scope `devices:control` still false). `secrets.spec.ts`: `safeEqual('a','a')` true, different lengths false, `randomToken()` 43 chars base64url, `sha256Hex('x')` known vector `2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881`.
- [ ] **Step 2:** `pnpm --filter @xenon/hub exec mocha test/auth/principal.spec.ts test/auth/secrets.spec.ts` → FAIL (modules missing).
- [ ] **Step 3:** Implement the two modules; `ROLE_PERMISSIONS: Record<Role, Permission[]>` mirrors the spec table (engineer gets `keys:manage_own`, org_admin gets `keys:manage`, `members:manage`; `nodes:manage`, `orgs:manage`, `legacy:access` only via `platformAdmin`).
- [ ] **Step 4:** Same command → PASS; `pnpm --filter @xenon/hub test` → existing suites still pass (NodeGateway import moved).
- [ ] **Step 5:** Commit `feat(hub): principal model and permission table`.

### Task 2: Credential extraction and the resolver (bootstrap only)

**Files:**

- Create: `packages/hub/src/auth/credentials.ts`, `packages/hub/src/auth/PrincipalResolver.ts`, `packages/hub/src/auth/middleware.ts`
- Test: `packages/hub/test/auth/credentials.spec.ts`, `packages/hub/test/auth/resolver.spec.ts`, `packages/hub/test/auth/middleware.spec.ts`

**Interfaces:**

- Consumes: Task 1.
- Produces:
  - `type Credential = { kind: 'cookie'; token: string } | { kind: 'key'; key: string; source: 'header' | 'bearer' | 'basic' | 'query' }`
  - `extractCredential(req: http.IncomingMessage, opts?: { allowQuery?: boolean }): Credential | null` — order: cookie `xenon_session`, `X-Xenon-API-Key`, `Authorization: Bearer`, Basic password, `?apiKey=` (only when `allowQuery`)
  - `class PrincipalResolver { constructor(opts: { bootstrapKey: string | null; devMode: boolean; keys?: KeyVerifier; sessions?: SessionVerifier }); resolve(c: Credential | null): Promise<Principal | null>; resolveRequest(req, opts?): Promise<Principal | null> }`
  - `interface KeyVerifier { verify(key: string): Promise<Principal | null> }`; `interface SessionVerifier { verify(token: string): Promise<Principal | null> }` (implemented in Tasks 5 and 13)
  - `requireAuth(resolver, opts?: { allowQuery?: boolean }): RequestHandler` — sets `req.principal`, 401 JSON `{ error: 'Unauthorized' }` otherwise
  - `requirePermission(perm: Permission): RequestHandler` — 403 `{ error: 'Forbidden', permission }`
  - Express type augmentation `declare global { namespace Express { interface Request { principal?: Principal } } }` in `middleware.ts`

- [ ] **Step 1: Failing tests.** Resolver: bootstrap key matches → `BOOTSTRAP_PRINCIPAL`; wrong key → null; no bootstrap key and `devMode` → `BOOTSTRAP_PRINCIPAL` for a null credential; no key and not devMode → null; key verifier consulted for non-bootstrap keys. Credentials: each source parsed; query ignored unless `allowQuery`. Middleware: 401 without credential, sets `req.principal`, `requirePermission('nodes:manage')` 403 for an engineer principal.
- [ ] **Step 2:** Run the three specs → FAIL.
- [ ] **Step 3:** Implement. Bootstrap comparison via `safeEqual`.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(hub): principal resolver and auth middleware`.

### Task 3: Mount auth on every surface

**Files:**

- Modify: `packages/hub/src/server.ts` (build one `PrincipalResolver` near :210; replace every `makeApiKeyMiddleware`/`apiAuth`; mount `requireAuth` explicitly on the control proxy at :636; `/dashboard` Socket.io middleware at :200-207 uses `resolver.resolve` on `handshake.auth.key` or the cookie and stores `socket.data.principal`), `packages/hub/src/routers/index.ts:16-22`, `packages/hub/src/routers/webdriver.router.ts:12-26`, `packages/hub/src/stream/StreamRelay.ts` (option `resolver: PrincipalResolver` replaces `apiKey`; `acceptViewer` resolves with `allowQuery: true`, keeps `principal` on the viewer), `packages/hub/src/config.ts` (`devMode: boolean` from `NODE_ENV !== 'production'`), `packages/hub/src/index.ts` (production refusal rule from Global Constraints; warning in dev)
- Delete: `packages/hub/src/auth/apiKeyMiddleware.ts` and `packages/hub/test/auth/apiKeyMiddleware.spec.ts` once nothing imports them (replaced by Task 2)
- Test: `packages/hub/test/auth/route-inventory.spec.ts`, update `packages/hub/test/dashboard/dashboard-namespace-auth.spec.ts` to exercise the real server middleware, existing integration suites

**Interfaces:**

- Consumes: Task 2.
- Produces: `createHubServer(config)` exposes nothing new; every handler under `/xenon/api` (except `/xenon/health`) and `/wd/hub` sees `req.principal`; StreamRelay viewers carry `principal`; Socket.io sockets carry `socket.data.principal`. `HubConfig` gains `devMode: boolean`.

- [ ] **Step 1: Failing test `route-inventory.spec.ts`:** build the app with `createHubServer({...apiKey:'k', devMode:false})`, walk the Express router stack, and for every route path under `/xenon/api` other than `/xenon/health` send a request without credentials → expect 401 (not 200/404/500). Include `GET /xenon/api/control/<udid>/info` explicitly, and a case where the app-install import is stubbed to throw: the control proxy still answers 401.
- [ ] **Step 2:** Run → FAIL (control proxy case and Socket.io case).
- [ ] **Step 3:** Wire as listed. No behaviour change for valid callers: the bootstrap key keeps working everywhere it worked.
- [ ] **Step 4:** `pnpm --filter @xenon/hub test` and the Postgres suites (`XENON_TEST_DATABASE_URL=… pnpm --filter @xenon/hub test`) → PASS.
- [ ] **Step 5:** Commit `fix(hub): one auth path on every route, socket and stream`.

---

## Slice 2 — schema and keys

### Task 4: Identity tables, default organisation, backfill

**Files:**

- Modify: `packages/core/prisma/schema.prisma`
- Create: `packages/core/prisma/migrations/20261122000000_identity_and_tenancy/migration.sql`
- Test: `packages/hub/test/integration/identity-migration.pg.spec.ts`; `packages/hub/test/schema-completeness.spec.ts` (add new models)

**Interfaces:**

- Produces Prisma models (table names in `@@map`): `Organization` (`organizations`: id, name, slug unique, createdAt), `User` (`users`: id, email unique, name, passwordHash?, status `active|disabled`, platformAdmin bool default false, passwordChangedAt?, lastLoginAt?, createdAt), `Membership` (`memberships`: userId, organizationId, role; `@@id([userId, organizationId])`), `ServiceAccount` (`service_accounts`: id, organizationId, name, role, createdBy, disabledAt?), `ApiKey` (`api_keys`: id, organizationId, ownerType `user|service_account`, ownerId, prefix unique, hash, scopes `String[]`, name, expiresAt?, revokedAt?, lastUsedAt?, createdAt), `UserSession` (`user_sessions`: id, userId, organizationId, tokenHash unique, csrfToken, createdAt, lastSeenAt, expiresAt, revokedAt?, userAgent?, ipHash?), `UserToken` (`user_tokens`: id, userId, purpose `invite|password_reset`, tokenHash unique, organizationId?, role?, expiresAt, usedAt?).
- `organization_id` NOT NULL, FK to `organizations`, indexed, on `devices`, `nodes`, `device_leases`, `session_requests`, `Session`, `App`, `Build`, `WebhookConfig` tables. On the legacy-written tables (`devices`, `nodes`, `Session`, `App`, `Build`, `WebhookConfig`) the column has DB default `'org_default'` so legacy writers keep working; `device_leases` and `session_requests` have **no** default (v1 code must pass it).
- `session_requests` gains `created_by_type` and `created_by_id` (nullable text) for Task 10.

- [ ] **Step 1: Failing pg test:** migrate a schema to the **previous** migration (`20261121030000_device_admin_state`) with `prisma migrate deploy` on a copy of the migrations folder, insert one row in each affected table, then apply the new migration: every row has `organization_id = 'org_default'`; `organizations` has `org_default`; inserting a `device_leases` row without an organisation fails; inserting a `Session` row without one gets `org_default`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Write the schema and the SQL (create tables → insert default org → `UPDATE … SET organization_id = 'org_default' WHERE organization_id IS NULL` → `ALTER … SET NOT NULL` → FKs and indexes).
- [ ] **Step 4:** Test → PASS; `SHADOW_DATABASE_URL=… pnpm --filter @xenon/core run prisma:drift-check` → exit 0; `pnpm --filter @xenon/core exec prisma generate`; full hub tests still pass.
- [ ] **Step 5:** Commit `feat(core): identity tables and organisation columns`.

### Task 5: API keys and the admin CLI

**Files:**

- Create: `packages/hub/src/auth/ApiKeyService.ts`, `packages/hub/src/cli/admin.ts`
- Modify: `packages/hub/src/index.ts` (if `process.argv[2] === 'admin'` run `cli/admin.ts` and exit before starting the server), `packages/hub/src/server.ts` (pass `keys: apiKeyService` to the resolver)
- Test: `packages/hub/test/integration/api-keys.pg.spec.ts`, `packages/hub/test/cli/admin.spec.ts`

**Interfaces:**

- Consumes: Tasks 1, 2, 4.
- Produces:
  - `class ApiKeyService implements KeyVerifier { constructor(db); create(input: { orgId: string; owner: { type: 'user' | 'service_account'; id: string }; name: string; scopes: Permission[] | 'all'; expiresAt?: Date }): Promise<{ key: string; record: ApiKeyRecord }>; verify(key: string): Promise<Principal | null>; list(orgId: string, owner?: Owner): Promise<ApiKeyRecord[]>; revoke(orgId: string, id: string): Promise<boolean> }`
  - `ApiKeyRecord = { id, orgId, owner, name, prefix, scopes, expiresAt, revokedAt, lastUsedAt, createdAt }` (never the hash)
  - `verify` returns null for unknown prefix, wrong secret, revoked, expired, disabled owner (user `status='disabled'` or service account `disabledAt`), or an owner without membership; the principal's role is the owner's membership role (users) or `service_accounts.role`; `lastUsedAt` updated at most once a minute per key.
  - CLI: `xenon-hub admin create-key --org <id> --role <role> --name <name> [--scopes a,b]` creates a service account and prints the key once.

- [ ] **Step 1: Failing tests:** create → key matches `/^xk_[A-Za-z0-9_-]{8}_[A-Za-z0-9_-]{43}$/`; verify returns the owner's role and org; wrong secret with a valid prefix → null; revoked → null; `expiresAt` in the past → null; disabled service account → null; `list` never contains a `hash` field; **Review Focus 4:** revoke then verify immediately → null (no cache). CLI spec: parses arguments and prints exactly one line starting `xk_`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement per Global Constraints.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(hub): scoped API keys and admin CLI`.

---

## Slice 3 — organisation scoping

### Task 6: Leases, queue, sessions and history take an organisation

**Files:**

- Modify: `packages/hub/src/lease/LeaseService.ts` (`AcquireRequest.organizationId: string` required; `ReserveRequest.organizationId: string` required; `listActive(orgId, kind, udid?)`; `findActiveByOwner(orgId, owner)`; insert `organization_id`), `packages/hub/src/session/SessionQueue.ts` (`EnqueueRequest.organizationId: string`, `createdBy?: {type,id}`; `get(id, orgId?)`), `packages/hub/src/session/LeasedSessionService.ts` (`create(principal: Principal, capabilities, options)` enqueues with `organizationId: principal.orgId` and `createdBy: principal.actor`; `get(sessionId, orgId)`; `renew(sessionId, orgId, ttlMs?)`; `end(sessionId, orgId, …)`; `serve()` passes the request's org to `acquire`), `packages/hub/src/session/SessionHistory.ts` (write `organizationId`), callers in `routers/v1-session.router.ts`, `automation/AutomationService.ts`, `reservation/ReservationManager.ts`, `stream/StreamRelay.ts`
- Test: extend `lease-service.pg.spec.ts`, `session-queue.pg.spec.ts`, `session-history.pg.spec.ts`; new `packages/hub/test/integration/org-scoping.pg.spec.ts`

**Interfaces:**

- Consumes: Tasks 1, 4.
- Produces: the signatures above. `get` with a different org returns `null` (routers turn that into 404).

- [ ] **Step 1: Failing tests (`org-scoping.pg.spec.ts`):** two orgs, each with one Node and one device (via `FakeNode` and direct `organization_id`); a session created by org B never receives org A's device and stays QUEUED; `get(sessionIdOfA, 'org_b')` → null; history row carries the creating org; `listActive('org_b', 'RESERVATION')` excludes org A's reservations.
- [ ] **Step 2:** Run → FAIL (compile errors first; fix signatures in tests).
- [ ] **Step 3:** Implement; the TypeScript compiler lists every caller to update. Legacy callers that have no principal pass `DEFAULT_ORG_ID`.
- [ ] **Step 4:** Postgres suites → PASS.
- [ ] **Step 5:** Commit `feat(hub): scope leases, queue and sessions by organisation`.

### Task 7: Devices and Nodes belong to an organisation

**Files:**

- Modify: `packages/hub/src/node-gateway/NodeGateway.ts` (enrolled Nodes get `organizationId = DEFAULT_ORG_ID`), `packages/hub/src/node-gateway/DeviceRegistry.ts` (`reconcile` sets each device's `organizationId` to its Node's), `packages/hub/src/routers/v1-device.router.ts` (filter by `req.principal.orgId`), `packages/hub/src/device/DeviceAdminService.ts` (`enterMaintenance(orgId, udid, reason?)` etc.; unknown-in-org → `DeviceNotFoundError`), `packages/hub/src/reservation/ReservationManager.ts` (`reserve(orgId, udid, owner, duration, reason?)`, `release(orgId, udid, actor)`, `listReservations(orgId)`), `packages/hub/src/routers/reservation.router.ts`, `packages/hub/src/routers/device-mgmt.router.ts`
- Test: extend `node-gateway.pg.spec.ts`, `device-admin.pg.spec.ts`, `reservations.pg.spec.ts`, `org-scoping.pg.spec.ts`

**Interfaces:**

- Consumes: Task 6.
- Produces: device lists, maintenance and reservations visible only within the principal's organisation; other org's udid → 404.

- [ ] **Step 1: Failing tests:** enrolled Node and its devices land in `org_default`; moving a Node to org B (direct update) moves its devices on next reconcile; `GET /xenon/api/v1/devices` with org B's key lists only org B's devices; blocking org A's udid with org B's key → 404; reserving org A's udid with org B's key → 404.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(hub): devices and Nodes scoped by organisation`.

### Task 8: Per-organisation realtime rooms and webhooks

**Files:**

- Modify: `packages/hub/src/server.ts:322-324` (join `org:<principal.orgId>` instead of `dashboard`), `packages/hub/src/dashboard/DashboardBroadcaster.ts` (`emit(orgId: string, event, data)`; legacy callers pass `DEFAULT_ORG_ID`), webhook event payloads in `@xenon/core` `EventBus` (add optional `orgId`), `packages/hub/src/webhooks/WebhookDispatcher.ts` (deliver only to hooks whose `organizationId` equals `payload.orgId ?? DEFAULT_ORG_ID`)
- Test: `packages/hub/test/dashboard/broadcaster.spec.ts`, `packages/hub/test/webhooks/dispatcher-org.spec.ts`

**Interfaces:**

- Produces: `DashboardBroadcaster.emit(orgId, event, data)`; sockets live in room `org:<id>`.

- [ ] **Step 1: Failing tests:** two Socket.io clients in different orgs; an event emitted for org A reaches only client A; a webhook event with `orgId: 'org_b'` is delivered only to org B's hook.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(hub): per-organisation dashboard rooms and webhooks`.

### Task 9: Restrict legacy routes

**Files:**

- Modify: `packages/hub/src/routers/index.ts`, `packages/hub/src/server.ts` (mount `requirePermission('legacy:access')` on `/xenon/api/devices|nodes|session|builds|dashboard|apps|control|webhooks` and the legacy `/nodes` namespace stays on `XENON_NODE_TOKEN`)
- Test: `packages/hub/test/auth/legacy-access.spec.ts`

- [ ] **Step 1: Failing test:** an org_admin key (non-platform) → 403 on each legacy prefix; the bootstrap key → not 401/403.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(hub): legacy routes limited to platform admins`.

---

## Slice 4 — caller-bound ownership and RBAC

### Task 10: Permissions on v1 routes, WebDriver and streams

**Files:**

- Modify: `packages/hub/src/routers/v1-session.router.ts` (`sessions:create` on POST; GET/DELETE scoped by org), `routers/v1-device.router.ts` (`devices:read`), `routers/reservation.router.ts` (`reservations:own`), `routers/device-mgmt.router.ts` (`devices:maintain`), `routers/webdriver.router.ts` (`sessions:create` on new session; every command re-resolves the principal and checks it owns the session's org), `stream/StreamRelay.ts` (view needs `streams:view`; input needs `devices:control`, the session in the viewer's org, and for `engineer` the session's `created_by_id` equal to the actor id; the viewer's principal is re-resolved with the lease re-check every `leaseCheckTtlMs`, so a revoked key or session stops control and closes the socket)
- Test: `packages/hub/test/integration/rbac.pg.spec.ts`

**Interfaces:**

- Consumes: Tasks 3, 5, 6.
- Produces: `StreamRelayOptions.resolver: PrincipalResolver` (replacing `apiKey`); `AutomationOptions.resolver`.

- [ ] **Step 1: Failing tests:** viewer key: can open the stream, input is ignored with the read-only notice, POST session → 403; engineer A cannot send input on engineer B's session in the same org; org_admin can; **Review Focus 4:** revoke a key during a `/wd/hub` session → next command 401; revoke during a stream → socket closed within `leaseCheckTtlMs + 1 s`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(hub): role checks on sessions, WebDriver and streams`.

### Task 11: Reservations and `xenon:reservedBy` bound to the caller

**Files:**

- Modify: `packages/hub/src/routers/reservation.router.ts` (ignore `body.reservedBy`; owner = `req.principal.actor.id`; releasing someone else's needs `devices:maintain`), `packages/hub/src/session/LeasedSessionService.ts:275` (`reservedBy` = caller's actor id; a capability `xenon:reservedBy` that differs → reject with 403 `reservation belongs to another user`)
- Test: extend `reservations.pg.spec.ts`

- [ ] **Step 1: Failing tests:** user A reserves; a session from user A's key (no capability) gets that device; user B sending `xenon:reservedBy: <A's id>` → 403; user B releasing A's reservation → 403; org admin releasing it → 204; the dashboard (cookie, Task 13) and a key of the same user share the reservation.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `fix(hub): reservations belong to the authenticated caller`.

---

## Slice 5 — password sign-in

### Task 12: Passwords, users and the create-user CLI

**Files:**

- Create: `packages/hub/src/auth/passwords.ts`, `packages/hub/src/auth/common-passwords.ts`, `packages/hub/src/auth/UserService.ts`
- Modify: `packages/hub/src/cli/admin.ts` (`create-user --email --org --role [--platform-admin]`, password read from a TTY prompt without echo, or `XENON_ADMIN_PASSWORD` for scripts)
- Test: `packages/hub/test/auth/passwords.spec.ts`, `packages/hub/test/integration/users.pg.spec.ts`

**Interfaces:**

- Produces:
  - `hashPassword(pw: string): Promise<string>`; `verifyPassword(pw: string, stored: string): Promise<boolean>`; `checkPasswordPolicy(pw: string): string | null` (null = ok, else the reason)
  - `normalizeEmail(email: string): string` (trim + lowercase)
  - `class UserService { createUser({ email, name?, password? }); findByEmail(email); setPassword(userId, password); addMembership(userId, orgId, role); changeRole(orgId, userId, role); removeMembership(orgId, userId); setStatus(userId, 'active' | 'disabled'); createServiceAccount(orgId, name, role, createdBy) }`

- [ ] **Step 1: Failing tests:** hash format `scrypt$32768$8$1$…$…`; verify true/false; 11 characters → reason; `password1234` (in list) → reason; **Review Focus 2:** `createUser({email:' Bob@Example.com'})` then `findByEmail('bob@example.com')` finds it, and a second `createUser('BOB@example.com')` fails as duplicate.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(hub): password hashing and user accounts`.

### Task 13: Sign-in, cookie sessions, CSRF, Origin checks, rate limiting

**Files:**

- Create: `packages/hub/src/auth/UserSessionService.ts`, `packages/hub/src/auth/LoginRateLimiter.ts`, `packages/hub/src/routers/auth.router.ts`
- Modify: `packages/hub/src/auth/middleware.ts` (`csrfGuard`), `packages/hub/src/server.ts` (mount `/xenon/api/v1/auth`; `csrfGuard` after `requireAuth` on all routes; resolver gets `sessions: userSessionService`; Socket.io and StreamRelay/automation upgrades check `Origin` when `principal.via === 'cookie'`)
- Test: `packages/hub/test/integration/sign-in.pg.spec.ts`, `packages/hub/test/auth/rate-limiter.spec.ts`

**Interfaces:**

- Produces:
  - `class UserSessionService implements SessionVerifier { create(userId, orgId, meta: { userAgent?: string; ip?: string }): Promise<{ token: string; csrfToken: string; expiresAt: Date }>; verify(token): Promise<Principal | null>; revoke(sessionId); revokeAllForUser(userId, exceptSessionId?); selectOrganization(sessionId, orgId) }`
  - `verify` slides `lastSeenAt` and refuses past idle (12 h) or absolute (7 d) limits; returns `sessionId` on the principal.
  - `class LoginRateLimiter { check(email, ip): { allowed: boolean; retryAfterMs: number }; recordFailure(email, ip); recordSuccess(email, ip) }` — after 5 failures per email or 20 per IP within 15 minutes, delay doubles from 1 s up to 15 min.
  - Routes: `POST /auth/login {email,password}` → 200 `{ user, organizations, csrfToken }` + cookie, 401 `Invalid email or password`, 429 with `Retry-After`; `POST /auth/logout` → 204 and expired cookie; `POST /auth/password {current,next}` → 204, revokes the user's other sessions.

- [ ] **Step 1: Failing tests:** login sets a cookie with `HttpOnly`, `SameSite=Lax`, `Path=/xenon`; no `Secure` on `127.0.0.1`, `Secure` when `X-Forwarded-Proto: https` with a non-local host; unknown email and wrong password give identical status and body; the 6th wrong attempt → 429; cookie POST without `X-Xenon-CSRF` → 403, with it → passes; API-key POST without it → passes; a cookie WebSocket upgrade to the stream with `Origin: https://evil.example` → refused; session past 12 h idle (clock injected) → 401; logout then reuse cookie → 401; changing password revokes other sessions but keeps the current one.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(hub): email and password sign-in with cookie sessions`.

### Task 14: Revocation closes live connections

**Files:**

- Create: `packages/hub/src/auth/Revocation.ts`
- Modify: `UserService` (call `Revocation.forUser` on role change, membership removal, disable, password change), `StreamRelay` (`closeForActor(actorId)`), `AutomationService` (sessions of a revoked actor end on next command — covered by Task 10), Socket.io (`io.of('/dashboard').fetchSockets()` filtered by `socket.data.principal.actor.id`)
- Test: `packages/hub/test/integration/revocation.pg.spec.ts`

**Interfaces:**

- Produces: `class Revocation { constructor({ sessions: UserSessionService; streams: Pick<StreamRelay, 'closeForActor'>; io: Server }); forUser(userId: string, opts?: { exceptSessionId?: string }): Promise<void> }`

- [ ] **Step 1: Failing test (Review Focus 3):** user signed in with an open stream WebSocket and a `/dashboard` socket; an org admin removes their membership → both close within 1 s and the cookie is refused.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(hub): revoking a user closes their sessions and sockets`.

### Task 15: Invitation and password-reset links

**Files:**

- Create: `packages/hub/src/auth/UserTokenService.ts`
- Modify: `packages/hub/src/routers/auth.router.ts` (`POST /auth/accept-invite {token, password, name?}`, `POST /auth/reset-password {token, password}`, `GET /auth/token/:token` → `{ purpose, email, organization }` for the page to show), `packages/hub/src/cli/admin.ts` (`reset-link --email`)
- Test: `packages/hub/test/integration/user-tokens.pg.spec.ts`

**Interfaces:**

- Produces: `class UserTokenService { createInvite(orgId, email, role, invitedBy): Promise<{ url: string; expiresAt: Date }>; createReset(userId): Promise<{ url: string; expiresAt: Date }>; consume(token, purpose): Promise<UserTokenRecord | null> }`. URLs are `<public base>/xenon/#/invite/<token>` and `/xenon/#/reset/<token>`; public base from `XENON_PUBLIC_URL`, else the request origin.

- [ ] **Step 1: Failing tests:** invite for a new email → accept creates the user with that role and signs them in; invite for an existing user adds the membership without changing the password; a token works once; an invite at 7 days + 1 s → refused; a reset at 1 h + 1 s → refused; a reset revokes all the user's sessions; a weak password on accept → 400 with the policy reason.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(hub): invitation and password reset links`.

---

## Slice 6 — management API, dashboard, isolation suite

### Task 16: Identity management API

**Files:**

- Create: `packages/hub/src/routers/identity.router.ts`
- Modify: `packages/hub/src/server.ts` (mount under `/xenon/api/v1`)
- Test: `packages/hub/test/integration/identity-api.pg.spec.ts`

**Interfaces:**

- Produces routes (all under `/xenon/api/v1`):
  - `GET /me` → `{ actor, email?, organization, organizations, role, permissions: Permission[], csrfToken? }`
  - `POST /session/organization {orgId}` (cookie only; membership required)
  - `GET|POST /api-keys`, `DELETE /api-keys/:id` — `keys:manage_own` sees and manages own keys; `keys:manage` all in the org; created key returned once as `{ key, record }`
  - `GET /members`, `POST /members/invite {email, role}` → `{ url, expiresAt }`, `PATCH /members/:userId {role}`, `DELETE /members/:userId`, `POST /members/:userId/reset-link` — `members:manage`
  - `GET|POST /service-accounts`, `PATCH /service-accounts/:id {role?, disabled?}` — `members:manage`
  - `GET|POST /organizations` — `orgs:manage`

- [ ] **Step 1: Failing tests:** engineer lists only own keys and cannot revoke another's (404); org admin sees all; invite returns a URL; **Review Focus 5:** the last org admin demoting or removing themselves → 409 `organization needs at least one org admin`; the last platform admin cannot be disabled → 409; switching to an org without membership → 404.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(hub): identity management API`.

### Task 17: Dashboard sign-in and identity screens

**Files:**

- Modify: `packages/hub/web/src/LoginGate.tsx` (email/password form, "Use an API key instead" link, invite and reset pages for `#/invite/:token` and `#/reset/:token`), `packages/hub/web/src/api.ts` (`credentials: 'same-origin'`; send `X-Xenon-CSRF` from `/me` on mutating requests; only send `X-Xenon-API-Key` and `?apiKey=` when signed in with a key; `streamUrl()` drops `apiKey` for cookie sessions), `packages/hub/web/src/realtime.ts` (no `auth.key` for cookie sessions), `packages/hub/web/src/App.tsx` and `shell.tsx` (account menu with organisation switcher and sign out; routes `account`, `organization`), hide controls by `permissions` from `/me`
- Create: `packages/hub/web/src/screens/Account.tsx` (change password, own API keys), `packages/hub/web/src/screens/Organization.tsx` (members with invite and reset-link, service accounts, all keys — org admins only)

- [ ] **Step 1:** Build: `pnpm --filter @xenon/hub build` → no type errors.
- [ ] **Step 2:** Manual check in the browser pane against a local Hub with a created user: sign in; Remote control stream works with no `apiKey` in the WebSocket URL (check network requests); a viewer account sees no "Take control"; invite link sets a password and signs in; sign out returns to the form; API-key sign-in still works.
- [ ] **Step 3:** Commit `feat(dashboard): password sign-in, account and organisation screens`.

### Task 18: Isolation matrix, upgrade test and docs

**Files:**

- Create: `packages/hub/test/integration/isolation-matrix.pg.spec.ts`
- Modify: `docs/spec/security.md` (current state, gaps 1, 2, 5, 9 updated), `docs/spec/feature-catalogue.md` (IAM-001/002/003/010/011, SEC-005 statuses; recount totals from the Status column), `docs/spec/tasks.md` (XEN-060–063 ✅), `docs/spec/api-contracts.md` (new routes), `docs/spec/data-model.md` (tables), `AGENTS.md` (auth model, CLI)

- [ ] **Step 1: Failing test:** for every v1 REST route, `/wd/hub` new session and command, the stream WebSocket, `/dashboard` Socket.io and webhooks: org B's key against org A's resources → 404 (or refused upgrade); org A's key → success. Table-driven so a new route must be added. **Review Focus 1:** a database at the previous migration with data, upgraded, served with only `XENON_API_KEY` → devices, reservations and sessions visible and usable.
- [ ] **Step 2:** Run → FAIL on any gap; fix the owning code.
- [ ] **Step 3:** Run all checks: `pnpm lint`, `pnpm test`, Postgres suites, `cargo test`; real-device check that remote control still streams and accepts input from a signed-in engineer.
- [ ] **Step 4:** Update the docs listed above.
- [ ] **Step 5:** Commit `test(hub): cross-organisation isolation matrix; docs for identity`.
