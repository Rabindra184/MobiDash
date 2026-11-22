# Identity, organisations, roles and scoped API keys — design

Status: draft for approval, 2026-11-21. Tasks XEN-060–063 (`docs/spec/tasks.md`). Catalogue
IAM-001/002/003/010/011, SEC-005. Target model: `docs/spec/security.md` (Identity, Roles,
Multi-tenancy); tables: `docs/spec/data-model.md`.

## Why

Today the Hub has one shared secret, `XENON_API_KEY`. Anyone holding it can see and control every
device and can claim to be any reservation owner. Every feature from here on (artifacts,
executions, recordings, the app library) must belong to an organisation and respect roles, and
adding that later means revisiting each one. This is the last cheap moment.

## Goals

- Every request, on every surface, resolves to a **principal**: organisation, actor, role, scopes.
  No principal → refused. One code path decides this.
- Organisations, users, memberships with a role, and API keys that belong to a user or a service
  account, are stored hashed, shown once, scoped, expire and can be revoked.
- Data is isolated per organisation: a key of organisation B cannot list, view, stream, control,
  lease or reserve anything of organisation A.
- Ownership is bound to the caller: reservations and `xenon:reservedBy` use the principal, never a
  name taken from the request.
- Roles from `security.md`: platform admin, org admin, engineer, viewer.
- People sign in to the dashboard with email and password (local accounts, `security.md`: "local
  accounts only for small self-hosted installs"); machines use API keys.
- Existing single-key installs keep working after upgrade with no configuration change.

## Non-goals (this change)

- OIDC/SAML sign-in, MFA, SCIM (IAM-006–009): later; the principal model leaves room for them,
  and OIDC users become the same `users` rows with a linked identity instead of a password.
- Sending email. Invitations and password resets produce one-time links that an admin passes on
  (or the CLI prints); an SMTP sender can be added later without changing the flow.
- Teams, projects, device-group permissions, fine-grained policies (IAM-004/005/015).
- Audit log (IAM-013) — next task; this change only leaves a single place to emit from.
- Signed short-lived stream tokens (XEN-065) and mTLS / per-org Node enrollment (XEN-066).
- Scoping the legacy path (Socket.io `/nodes`, `DeviceAllocator`, legacy routers) — restricted
  instead, see below.

## Anti-goals

- A route or WebSocket that is reachable without a principal, including by a failed lazy import
  (today the control proxy is protected only because an unrelated mount runs auth first).
- Authorisation only in the dashboard. It lives in the Hub: API, `LeaseService`, `StreamRelay`,
  `AutomationService`.
- Secrets in plaintext at rest or compared with `===`.

## What exists (survey, 2026-11-21)

- `makeApiKeyMiddleware` (`packages/hub/src/auth/apiKeyMiddleware.ts`): header or `?apiKey=`, `===`
  comparison, skipped entirely when no key is configured. Mounted per router in `server.ts` and
  `routers/index.ts`; `/wd/hub`, `StreamRelay` and `NodeGateway` have their own checks
  (constant-time). `/dashboard` Socket.io compares with `===` and puts every client in one room.
- `organization_id` (nullable, no FK, never written) on `Device`, `Node`, `DeviceLease`,
  `SessionRequest`. `LeaseService.acquire` already filters on it; callers never pass it.
- Reservation owner = `req.body.reservedBy`; `xenon:reservedBy` comes from client capabilities.
- Stream control is granted to whoever presents `?session=<id>` of a session holding the lease.
- The dashboard stores the key in `localStorage` and sends it as a header, as Socket.io `auth.key`,
  and in query strings for the stream WebSocket and MJPEG `<img>`.
- The legacy repo has users, teams, sessions, OAuth and API keys (SQLite, typedi). Only the key
  hashing/verification pattern and the role-guard idea are worth porting.

## Approaches considered

**A. Principal resolver + organisation-scoped services (chosen).** One `resolvePrincipal` used by
REST middleware, WebSocket upgrades and Socket.io; services take `orgId` as a required argument;
permissions in one role → permission table. _Trade-off:_ touches many call sites now, but the
compiler finds every one, and new code can't forget scoping.

**B. Postgres row-level security.** Set `app.org_id` per transaction and let RLS policies filter.
Strong backstop, but Prisma's connection pooling makes per-request settings awkward, raw SQL in
`LeaseService` would need care, and failures show up as empty results rather than errors. Worth
revisiting as defence in depth once A is in place.

**C. Separate schema or database per organisation.** Strongest isolation, but devices, Nodes and
the queue are shared infrastructure across one Hub; cross-org pools and platform admin views
become hard. Rejected for now; dedicated deployments cover customers who need it.

## Design

### Principal

```ts
type Principal = {
  orgId: string;
  actor: { type: 'user' | 'service_account' | 'bootstrap'; id: string };
  role: 'platform_admin' | 'org_admin' | 'engineer' | 'viewer';
  scopes: Scope[] | 'all'; // keys may narrow a role, never widen it
  keyId?: string;
};
```

`resolvePrincipal(credential)` is the only place credentials are checked. Credentials accepted:

- **Session cookie** (people, from the dashboard): `xenon_session`.
- **API key** (machines and personal automation): `X-Xenon-API-Key`, `Authorization: Bearer`, or
  the Basic password on `/wd/hub`; and, until XEN-065 replaces it, `?apiKey=` for media elements
  of non-browser clients.

All comparisons are constant-time. A user who belongs to several organisations picks one per
browser session (`POST /xenon/api/v1/session/organization`); a key belongs to exactly one.

**Reservation subject** = the actor (user or service account), not the key. A person who reserves
in the dashboard and runs CI with their own key is the same subject.

### Data model

New tables (all with `organization_id` except `organizations`):

| Table              | Columns (main)                                                                                                                         |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| `organizations`    | id, name, slug, created_at                                                                                                             |
| `users`            | id, email (unique, case-folded), name, password_hash, status, platform_admin, password_changed_at, last_login_at                       |
| `user_sessions`    | id, user_id, organization_id (selected), token_hash, created_at, last_seen_at, expires_at, revoked_at, user_agent, ip_hash             |
| `user_tokens`      | id, user_id, purpose (invite, password_reset), token_hash, organization_id + role (invites), expires_at, used_at                       |
| `memberships`      | user_id, organization_id, role; unique (user, org)                                                                                     |
| `service_accounts` | id, organization_id, name, role, created_by, disabled_at                                                                               |
| `api_keys`         | id, organization_id, owner (user or service account), prefix (indexed), hash, scopes, expires_at, revoked_at, last_used_at, created_at |

Key format: `xk_<prefix>_<secret>`; lookup by prefix, compare SHA-256 of the whole key in constant
time (random 32-byte secret, so a slow hash is unnecessary). Session and one-time tokens are
handled the same way. Platform admin is a flag on `users`, not a membership.

### Password sign-in

- **Passwords** are hashed with scrypt from `node:crypto` (no native dependency; parameters stored
  with the hash so they can be raised later). Minimum 12 characters, checked against a small
  built-in list of common passwords; no composition rules.
- **Sign-in** `POST /xenon/api/v1/auth/login` → sets `xenon_session`: random 32 bytes, stored
  hashed, cookie `HttpOnly`, `Secure` (unless the Hub is plain-HTTP localhost), `SameSite=Lax`,
  `Path=/xenon`. Idle timeout 12 h, absolute 7 days. `POST /auth/logout` revokes it. The same error
  for an unknown email and a wrong password.
- **Brute force:** per-email and per-IP attempt limits with growing delays (in the Hub process;
  one Hub today).
- **CSRF:** cookie-authenticated requests that change state must carry `X-Xenon-CSRF` matching a
  per-session token from `/me` (the dashboard's `apiFetch` adds it). API-key requests are exempt.
  WebSocket and Socket.io upgrades authenticated by cookie must come from an allowed `Origin`.
- **Revocation:** changing a password, role or membership, disabling a user, or removing them
  revokes their sessions and closes their open sockets; disabling also blocks their keys.
- **First user:** `xenon-hub admin create-user --email … --org default --role org_admin
[--platform-admin]` prompts for a password. Upgrades keep working through `XENON_API_KEY`
  meanwhile.
- **Invitations:** an org admin invites an email with a role → one-time link (7 days) where the
  person sets a password; an existing user just gains the membership.
- **Password reset:** "forgot password" without email is not possible, so an org admin (or the
  CLI) issues a one-time reset link (1 hour). Signed-in users change their own password with the
  current one.
- **Bonus:** with a same-origin cookie the dashboard's stream WebSocket and MJPEG `<img>` no longer
  put an API key in the URL, which closes most of security gap 2 for browsers.

Migration:

1. Create the tables and a **default organisation**.
2. Backfill `organization_id` on `devices`, `nodes`, `device_leases`, `session_requests` with it;
   then make those columns NOT NULL with a foreign key and an index.
3. Add `organization_id` (same treatment) to `sessions` (written by `SessionHistory`),
   `apps`, `builds`, `webhook_configs`. Child tables (`session_logs`, `webhook_deliveries`, …)
   inherit through their parent.

### Upgrade path and bootstrap

- `XENON_API_KEY` set → it resolves to the **bootstrap principal**: org admin of the default
  organisation (platform admin too, so existing Node and settings screens work). Existing scripts,
  CI and the dashboard keep working.
- `XENON_API_KEY` unset → today every check is skipped. New behaviour: in development
  (`NODE_ENV !== 'production'`) requests get the bootstrap principal and the Hub logs a warning; in
  production the Hub refuses to start without either a key or an existing org admin key.
- `xenon-hub admin create-key --org default --role org_admin` (CLI) mints the first real key, so
  operators can move off the shared secret and then unset it.

### Scoping

- Services take `orgId` as a **required** parameter: `LeaseService`, `SessionQueue`,
  `LeasedSessionService`, `DeviceRegistry`, `SessionHistory`, `ReservationManager`,
  `DeviceAdminService`, `AutomationService`, `StreamRelay`.
- Devices inherit the organisation of their Node. Nodes enrolled with the global
  `XENON_NODE_TOKEN` join the default organisation; per-org enrollment comes with XEN-066.
- Non-request paths: per-org Socket.io rooms (`org:<id>`) replace the single `dashboard` room;
  `EventBus` payloads carry `orgId` and `WebhookDispatcher` delivers only to that org's hooks.
- Legacy routes (`/xenon/api/devices|nodes|session|builds|dashboard|apps|control|webhooks`, the
  legacy Socket.io namespace): allowed only for the bootstrap/platform-admin principal until
  XEN-070 retires them. Simpler and safer than scoping code that is going away.

### Roles and permissions

One table in `packages/hub/src/auth/permissions.ts`; `requirePermission(p)` for routes and the
same check inside services.

| Permission       | Viewer | Engineer | Org admin | Platform admin |
| ---------------- | :----: | :------: | :-------: | :------------: |
| devices:read     |   ✓    |    ✓     |     ✓     |       ✓        |
| streams:view     |   ✓    |    ✓     |     ✓     |       ✓        |
| sessions:create  |        |    ✓     |     ✓     |       ✓        |
| devices:control  |        |    ✓     |     ✓     |       ✓        |
| reservations:own |        |    ✓     |     ✓     |       ✓        |
| devices:maintain |        |          |     ✓     |       ✓        |
| keys:manage      |        | own keys |     ✓     |       ✓        |
| members:manage   |        |          |     ✓     |       ✓        |
| nodes:manage     |        |          |           |       ✓        |

Ownership rules:

- Reservation owner = principal's actor. Releasing another actor's reservation needs
  `devices:maintain`.
- `xenon:reservedBy`, if present, must equal the caller's actor id, otherwise 403; absent, the
  session may use the caller's own reservations automatically.
- Stream control requires `devices:control`, the session's lease owned by the caller's
  organisation, and (for engineers) the caller being the session's creator.

### API

- `POST /xenon/api/v1/auth/login|logout`, `POST /auth/password` (change own),
  `POST /auth/accept-invite`, `POST /auth/reset-password`.
- `GET /xenon/api/v1/me` — principal, organisations, permissions, CSRF token.
- `POST|GET|DELETE /xenon/api/v1/api-keys` — create (secret returned once), list (prefix, owner,
  scopes, last used), revoke.
- `POST|GET|PATCH|DELETE /xenon/api/v1/members` (invite, list, change role, remove, issue reset
  link) and `/service-accounts` — org admin.
- `POST /xenon/api/v1/organizations` — platform admin.

### Dashboard

`LoginGate` becomes an email/password form (with an "use an API key instead" link while
`XENON_API_KEY` installs migrate), plus accept-invite and reset-password pages. Adds: who you are
and an organisation switcher (from `/me`), change password, an API keys screen, members and service
accounts screens for org admins, and hiding controls the role can't use (the Hub still enforces
them). The dashboard stops storing secrets in `localStorage` when signed in by cookie.

## Build order (each slice leaves the suite green)

1. **Principal resolver, no behaviour change.** `resolvePrincipal`, constant-time everywhere, auth
   mounted explicitly on every router including the control proxy, WebSocket upgrades and
   `/dashboard`. `XENON_API_KEY` → bootstrap principal.
2. **Schema and migration.** New tables, default org, backfill, NOT NULL + FK + index; key
   creation CLI.
3. **Scoping.** `orgId` required through the services; per-org Socket.io rooms; webhook filtering;
   legacy routes restricted to the bootstrap/platform admin.
4. **Caller-bound ownership and RBAC.** Permission table, reservation and `xenon:reservedBy`
   binding, stream control checks.
5. **Password sign-in.** Login/logout, session cookies, CSRF, Origin checks, rate limiting,
   revocation, invitations, reset links, `create-user` CLI.
6. **Management API and dashboard screens.**

## Verification

- A two-organisation `*.pg.spec.ts` matrix: org B's key against org A's resources on **every**
  REST route, `/wd/hub`, the stream WebSocket, `/dashboard` Socket.io and webhooks → 403/404, and
  org A's key succeeds. A route-inventory test fails when a new route is mounted without a
  permission requirement.
- Role tests: viewer can view a stream but not take control or create sessions; engineer cannot
  manage keys of others or put devices into maintenance.
- Ownership tests: claiming another actor's `xenon:reservedBy` → 403.
- Upgrade test: a database migrated from the current schema keeps working with only
  `XENON_API_KEY` set.
- Sign-in tests: wrong password and unknown email give the same response; the attempt limit
  kicks in; a cookie request without the CSRF header is refused; a cookie WebSocket from another
  Origin is refused; changing a password revokes other sessions and closes their sockets; invite
  and reset links work once and expire.
- Existing suites stay green; real-device check that the dashboard stream and control still work.

## Decisions taken

1. **Dashboard sign-in:** local email/password accounts now (user's choice, 2026-11-21), with
   cookie sessions; API keys for machines. OIDC comes later on the same `users` table.
2. **Role names:** `security.md`'s four roles as they are (default; say if you want others).
3. **No outgoing email** in this change: invitations and resets are one-time links (my call; keeps
   SMTP configuration out of the first release).

## Left to the builder

Key prefix length, CLI shape, error codes (403 vs 404 for other organisations' resources — default
404, so existence doesn't leak), dashboard layout of the new screens.
