# Microsoft Entra SSO and Enforced HTTPS Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** People sign in to the Hub with Microsoft Entra (OIDC), and the Hub enforces HTTPS behind a TLS-terminating proxy.

**Architecture:** The Hub is a confidential OIDC client per organisation (authorization code + PKCE). A verified ID token's `roles` claim picks the membership role; a normal `UserSessionService` session is then issued. HTTPS is enforced by a small middleware and by refusing SSO configuration over a non-HTTPS public URL. New code lives in `packages/hub/src/sso/`; sign-in, session, audit and secrets reuse the existing services.

**Tech Stack:** TypeScript, Express, Prisma/Postgres, mocha, `jose` 5.9.6 (JWT and JWKS verification; the code exchange is plain `fetch`), React dashboard (`packages/hub/web`).

**Spec:** `docs/superpowers/specs/2026-11-28-entra-sso-and-https-design.md` (read it first; "Builder-check answers" are binding decisions).

## Global Constraints

- One Entra tenant maps to at most one organisation; identities are unique on `(tenant_id, oid)`. Tenant must be a specific GUID (`common`, `organizations` refused). Issuer is exactly `https://login.microsoftonline.com/<tenantId>/v2.0`.
- Roles come only from the `roles` claim: `Xenon.Admin`/`Xenon.Engineer`/`Xenon.Viewer` → `org_admin`/`engineer`/`viewer` (mapping stored per organisation, highest wins). `platform_admin` is never granted by SSO. No group claims, no refresh tokens, no `offline_access`.
- SSO session lifetime: absolute, default 8 hours (a setting), no sliding renewal. User-owned API keys of SSO users get a mandatory expiry, default 90 days (a setting).
- The client secret is encrypted with the existing `Secrets` bound to the organisation (as `AiSettingsService` does), never returned, logged or audited. Tokens, codes and query strings are never logged or audited.
- Redirect URI is `${XENON_PUBLIC_URL}/xenon/api/v1/auth/sso/callback`, never built from request headers. SSO settings save and `/start` refuse unless `XENON_PUBLIC_URL` is `https://` or a localhost host. The Hub always starts; it only warns at boot.
- Plain-HTTP side (only when `XENON_PUBLIC_URL` is HTTPS and `XENON_TRUST_PROXY` is on): GET/HEAD on the dashboard and `/xenon/api` get 308 to HTTPS; other methods get 403. `/xenon/health`, `/wd/hub`, the MCP endpoint and Node channels are excluded.
- No path prefix and no local-user link flow in this release. Existing local admins stay as break-glass accounts.
- A new `/xenon/api/v1` route needs an operation in `packages/cli/openapi/xenon-v1.yaml`, a row in `test/integration/isolation-matrix.pg.spec.ts`, and coverage in `test/auth/route-inventory.spec.ts`. Schema changes: a Prisma migration under `packages/core/prisma/migrations/` and an empty drift check.
- Prettier (100 cols, single quotes), ESLint clean, comments say why. Commit messages `type(scope): summary`.

## Review Focus

- An ID token with a valid signature but another tenant's `tid` (a multi-tenant app's token) is denied, and no user is created.
- A `state` value used twice, or after 10 minutes, or without its binding cookie, is refused (login CSRF and replay).
- Entra returns `?error=access_denied` (user cancelled) or `AADSTS` text: a friendly denied page, not a 500, no session.
- A user with several roles, an unknown role string only, or no `roles` claim: highest known wins; none known is denied.
- Email case differences: lookup and uniqueness use the case-folded form; an Entra email with different case than a local account still counts as a collision (denied), never a duplicate user.

---

## File Structure

| File                                                            | Responsibility                                                                          |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `packages/core/prisma/schema.prisma` + migration                | `sso_configs`, `sso_login_states`, `user_identities`, membership `source`/`break_glass` |
| `packages/hub/src/sso/oidc.ts`                                  | Authorize URL, PKCE, code exchange, ID-token verification (pure of Express/DB)          |
| `packages/hub/src/sso/roles.ts`                                 | `roles` claim to Xenon role                                                             |
| `packages/hub/src/sso/SsoConfigService.ts`                      | Per-organisation settings, validation, encrypted secret, test-before-enable             |
| `packages/hub/src/sso/SsoLoginService.ts`                       | `start`, `finish` (callback): user resolution, membership sync, session, denials        |
| `packages/hub/src/routers/v1-sso.router.ts`                     | Public `start`/`callback`/`options` and admin settings routes                           |
| `packages/hub/src/http/enforceHttps.ts`                         | HSTS, 308/403 on the plain side, boot warning                                           |
| `packages/hub/test/support/FakeEntra.ts`                        | Local OIDC provider (discovery, JWKS, token endpoint) for tests                         |
| `packages/hub/web/src/screens/SsoSettings.tsx`, `LoginGate.tsx` | Admin settings page; "Sign in with Microsoft"                                           |
| `docs/adr/0044-entra-sso.md` and doc updates                    | ADR, security gaps, catalogue, AGENTS.md, deployment guide                              |

---

### Task 1: Schema and migration

**Files:**

- Modify: `packages/core/prisma/schema.prisma` (models after `Membership`)
- Create: `packages/core/prisma/migrations/20261128200000_entra_sso/migration.sql`

**Interfaces:**

- Produces (Prisma models): `SsoConfig { organizationId @id, tenantId @unique, clientId, clientSecretEnc, clientSecretHint, roleMap Json, enabled Boolean, localPasswords Boolean @default(true), sessionMaxMinutes Int @default(480), apiKeyMaxDays Int @default(90), testedAt DateTime?, updatedBy, updatedAt }`; `SsoLoginState { id @id, organizationId, nonce, codeVerifier, bindingHash, mode ('login'|'test'), testUserSessionId?, expiresAt, usedAt? }`; `UserIdentity { id, userId, organizationId, tenantId, oid, createdAt; @@unique([tenantId, oid]) }`; `Membership.source String @default("local")` (`local`|`sso`); `Membership.breakGlass Boolean @default(false)`.

- [ ] **Step 1: Write the failing check** — `SHADOW_DATABASE_URL=... pnpm --filter @xenon/core run prisma:drift-check` reports drift after adding the models to `schema.prisma` before the migration exists. Expected: FAIL (drift).
- [ ] **Step 2: Write `migration.sql`** by `pnpm --filter @xenon/core exec prisma migrate dev --name entra_sso` and review the SQL by hand (cascade deletes to `organizations`/`users`, unique indexes, `membership` defaults).
- [ ] **Step 3: Run** `pnpm --filter @xenon/core exec prisma generate` then the drift check. Expected: no drift.
- [ ] **Step 4: Commit** `feat(core): schema for Entra SSO`.

### Task 2: OIDC core (`oidc.ts`, `roles.ts`) with a fake Entra

**Files:**

- Create: `packages/hub/src/sso/oidc.ts`, `packages/hub/src/sso/roles.ts`, `packages/hub/test/support/FakeEntra.ts`
- Test: `packages/hub/test/sso/oidc.spec.ts`, `packages/hub/test/sso/roles.spec.ts`
- Modify: `packages/hub/package.json` (add `jose` 5.9.6)

**Interfaces:**

- Produces:
  - `makePkce(): { verifier: string; challenge: string }` (S256)
  - `authorizeUrl(a: { tenantId: string; clientId: string; redirectUri: string; state: string; nonce: string; challenge: string; loginHint?: string }): string`
  - `exchangeCode(a: { tenantId: string; clientId: string; clientSecret: string; redirectUri: string; code: string; verifier: string; fetchFn?: typeof fetch }): Promise<{ idToken: string }>`
  - `verifyIdToken(a: { idToken: string; tenantId: string; clientId: string; nonce: string; jwks: JWTVerifyGetKey; now?: Date }): Promise<IdClaims>` where `IdClaims = { oid: string; tid: string; email?: string; name?: string; roles: string[] }`; throws `SsoError(code)` with `code` in `'bad_signature' | 'bad_issuer' | 'bad_tenant' | 'bad_audience' | 'bad_nonce' | 'expired' | 'missing_oid'`.
  - `mapRole(claimRoles: string[], roleMap: Record<string, 'org_admin'|'engineer'|'viewer'>): 'org_admin'|'engineer'|'viewer'|null`
  - `FakeEntra` (test support): `start(): Promise<{ baseUrl: string }>`, `issue(claims, opts?): Promise<string>`, `tenantId`, serves discovery, JWKS and a token endpoint.
- Consumes: nothing.

- [ ] **Step 1: Write failing tests** in `oidc.spec.ts`: `accepts a valid token`, `rejects another tenant's tid`, `rejects a wrong issuer`, `rejects a wrong audience`, `rejects a wrong nonce`, `rejects an expired token but allows 60s skew`, `rejects a token signed by another key`, `pkce challenge is the S256 of the verifier`, `authorize URL carries state, nonce, challenge and the tenant path`. In `roles.spec.ts`: `highest role wins`, `unknown roles are ignored`, `no roles gives null`, `never returns platform_admin`.
- [ ] **Step 2: Run** `pnpm --filter @xenon/hub exec mocha test/sso/oidc.spec.ts test/sso/roles.spec.ts`. Expected: FAIL (modules missing).
- [ ] **Step 3: Implement** the signatures above. Use `jose`'s `jwtVerify` with `issuer`, `audience`, `clockTolerance: '60s'`; check `tid` and `nonce` yourself; discovery is not needed for verification (issuer and JWKS URL are fixed from the tenant GUID: `https://login.microsoftonline.com/<tenantId>/discovery/v2.0/keys`), so a configurable `authorityBase` parameter (default that host) exists only for the fake.
- [ ] **Step 4: Run the same command.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(hub): OIDC core for Entra sign-in`.

### Task 3: `SsoConfigService`

**Files:**

- Create: `packages/hub/src/sso/SsoConfigService.ts`
- Modify: `packages/hub/src/auth/principal.ts` (add permission `'sso:manage'` to org_admin and platform admin)
- Test: `packages/hub/test/sso/SsoConfigService.pg.spec.ts`

**Interfaces:**

- Produces: `class SsoConfigService { constructor(db, secrets: Secrets, publicUrl: string | null, audit?: AuditSink, fetchFn?) ; get(orgId): Promise<SsoConfigView | null>; save(orgId, actor, input: { tenantId, clientId, clientSecret?, roleMap, localPasswords, sessionMaxMinutes, apiKeyMaxDays }): Promise<SsoConfigView>; enable(orgId, actor): Promise<void>; disable(orgId, actor): Promise<void>; findByOrgSlug(slug): Promise<{ orgId; config: SsoConfigRow } | null>; secretFor(orgId): Promise<string>; markTested(orgId): Promise<void> }`; `SsoConfigView` never has the secret (only `clientSecretHint`). Errors: `SsoConfigError(code)` with `'not_https' | 'bad_tenant' | 'tenant_taken' | 'not_tested' | 'no_break_glass' | 'discovery_failed'`.
- Consumes: `Secrets` from `auth/secrets.ts` (encrypt/decrypt bound to the organisation, same use as `ai/AiSettingsService.ts`).

- [ ] **Step 1: Write failing real-Postgres tests:** `refuses a tenant that is not a GUID`, `refuses common and organizations`, `refuses a tenant already used by another organisation`, `refuses to save when the public URL is not https but allows localhost`, `never returns the secret`, `stores the secret encrypted and bound to the organisation`, `enable requires a successful test`, `turning local passwords off requires a break-glass admin`, `every change is audited without the secret`.
- [ ] **Step 2: Run** `XENON_TEST_DATABASE_URL=... pnpm --filter @xenon/hub exec mocha test/sso/SsoConfigService.pg.spec.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `SsoConfigService`. Saving fetches `https://login.microsoftonline.com/<tenant>/v2.0/.well-known/openid-configuration` once and fails with `discovery_failed`. A changed tenant or secret clears `testedAt` and `enabled`.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(hub): per-organisation SSO settings`.

### Task 4: `SsoLoginService` (start, finish, denials)

**Files:**

- Create: `packages/hub/src/sso/SsoLoginService.ts`
- Modify: `packages/hub/src/auth/UserSessionService.ts` (`create` accepts `method: 'sso'` and `maxAgeMs?: number`, capping `expiresAt`)
- Test: `packages/hub/test/sso/SsoLoginService.pg.spec.ts`, `packages/hub/test/auth/session-sso-cap.pg.spec.ts`

**Interfaces:**

- Produces:
  - `start(a: { orgSlug: string; loginHint?: string }): Promise<{ redirectUrl: string; bindingCookie: { name: 'xenon_sso_bind'; value: string; maxAgeS: 600 } }>` (unknown slug or SSO-off org throw the same `SsoDenied('unavailable')`)
  - `startTest(a: { orgId; sessionId }): Promise<{ redirectUrl; bindingCookie }>`
  - `finish(a: { state?: string; code?: string; error?: string; bindingCookie?: string; ip?: string; userAgent?: string }): Promise<{ kind: 'session'; token: string; csrfToken: string; expiresAt: Date; orgId: string } | { kind: 'test'; role: string | null; claimNames: string[] } | { kind: 'denied'; reason: DeniedReason }>`
  - `type DeniedReason = 'unavailable' | 'cancelled' | 'bad_state' | 'bad_token' | 'wrong_tenant' | 'no_role' | 'no_email' | 'email_taken' | 'user_disabled' | 'local_only'`
- Consumes: Task 2 functions; `SsoConfigService.secretFor/findByOrgSlug/markTested`; `UserSessionService.create/revokeAllForUser`; `AuditSink`.

- [ ] **Step 1: Write failing tests** (real Postgres + `FakeEntra`): `a valid sign-in creates the user, identity, sso membership and a session capped at the SSO maximum`, `second sign-in finds the user by oid and updates the role from the claim`, `no mapped role is denied and creates nothing`, `role removed for an existing SSO user revokes their sessions in that org and deletes their sso membership but not local ones`, `email held by an unlinked local user is denied email_taken, nothing created (also with different case)`, `no email claim is denied no_email`, `disabled user is denied`, `state is single use`, `expired state is refused`, `missing or wrong binding cookie is refused`, `error=access_denied gives cancelled`, `another tenant's token gives wrong_tenant`, `test mode creates no session and returns the role and claim names only`, `audit has auth.sso.login and auth.sso.denied with a reason and no token`, `break-glass user signing in with a password is audited auth.sso.break_glass_login` (the latter lands in Task 6).
- [ ] **Step 2: Run** the two spec files. Expected: FAIL.
- [ ] **Step 3: Implement.** State is a random 32-byte token stored hashed in `sso_login_states` with `bindingHash`; a state row is marked `usedAt` in the same transaction as the outcome. Email source: `email` claim, else `preferred_username` containing `@`; stored case-folded.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(hub): Entra sign-in flow`.

### Task 5: Routes, guards, OpenAPI

**Files:**

- Create: `packages/hub/src/routers/v1-sso.router.ts`
- Modify: `packages/hub/src/server.ts` (mount public routes with the other pre-guard auth routers; mount admin routes behind the guard), `packages/cli/openapi/xenon-v1.yaml`, `packages/hub/test/integration/isolation-matrix.pg.spec.ts`, `packages/hub/test/auth/route-inventory.spec.ts`
- Test: `packages/hub/test/sso/sso-router.pg.spec.ts`

**Interfaces:**

- Produces routes under `/xenon/api/v1`:
  - Public: `GET /auth/sso/options?org=<slug>` (`{ enabled: boolean }`, identical for unknown and off), `GET /auth/sso/start?org=<slug>` (302), `GET /auth/sso/callback` (sets `xenon_session` and 302 to `/xenon/`, or 302 to `/xenon/#/sso-denied?reason=<DeniedReason>`)
  - Admin (`sso:manage`): `GET/PUT /auth/sso/config`, `POST /auth/sso/config/enable`, `POST /auth/sso/config/disable`, `POST /auth/sso/config/test` (returns `{ redirectUrl }`)
- Consumes: `SsoConfigService`, `SsoLoginService`, the sign-in limiter instance `/login` uses (`auth.router.ts`).

- [ ] **Step 1: Write failing tests:** `start and callback work without a principal and without CSRF header`, `start and callback are rate limited with the sign-in limiter`, `unknown slug and SSO-off org give the same response`, `callback sets the session cookie Secure when the public URL is https`, `config routes need sso:manage (viewer and engineer get 403)`, `another organisation's config is invisible (404)`, `GET config never contains the secret`, plus the new rows in the isolation matrix and route inventory (public routes listed as public).
- [ ] **Step 2: Run** `pnpm --filter @xenon/hub exec mocha test/sso/sso-router.pg.spec.ts test/auth/route-inventory.spec.ts test/openapi/openapi-routes.spec.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the router, mounted like `/login` (reuse its guard exemption and CSRF exemption; do not invent a new mechanism). Add each operation to `xenon-v1.yaml` with `x-xenon-permissions`.
- [ ] **Step 4: Run.** Expected: PASS, including the isolation-matrix guard.
- [ ] **Step 5: Commit** `feat(hub): SSO routes`.

### Task 6: Local-password policy and break-glass

**Files:**

- Modify: `packages/hub/src/routers/auth.router.ts` (login, forgot-password, reset-password, accept-invite), `packages/hub/src/auth/UserService.ts`, `packages/hub/src/sso/SsoConfigService.ts`, the users router (new `PUT /xenon/api/v1/users/:userId/break-glass { value: boolean }`, org admin only, with its OpenAPI operation, isolation-matrix row and route-inventory entry)
- Test: `packages/hub/test/sso/local-password-policy.pg.spec.ts`

**Interfaces:**

- Produces: `UserService.setBreakGlass(orgId, userId, value, actor): Promise<void>` (org admin only; refuses when it would leave SSO-only with none left); a shared check `localPasswordsAllowed(orgId, userId): Promise<boolean>` in `sso/SsoConfigService.ts`.
- Consumes: Task 3 service; `UserSessionService.revokeAllForUser`.

- [ ] **Step 1: Write failing tests:** `with local passwords off a non-break-glass user cannot sign in, reset or request a reset`, `a break-glass admin still can and it is audited auth.sso.break_glass_login`, `sign-in uses the existing rate limiter for break-glass`, `turning local passwords off revokes password sessions of non-break-glass users`, `the last break-glass user cannot be demoted, disabled or deleted while local passwords are off`, `invitations create passwordless users when local passwords are off`, `API keys, service accounts and the bootstrap key are unaffected`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** the checks next to the existing password routes; failures use the existing generic `LOGIN_FAILED` wording so nothing leaks.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(hub): local-password policy and break-glass admins`.

### Task 7: HTTPS enforcement

**Files:**

- Create: `packages/hub/src/http/enforceHttps.ts`
- Modify: `packages/hub/src/server.ts` (mount early), `packages/hub/src/auth/UserSessionService.ts` or the cookie writer in `auth.router.ts` (Secure when the public URL is https), `packages/hub/src/lab/` health (a `proxy` warning)
- Test: `packages/hub/test/http/enforce-https.spec.ts`

**Interfaces:**

- Produces: `enforceHttps(opts: { publicUrl: string | null; trustProxy: boolean; exclude: RegExp[] }): express.RequestHandler`; `hstsHeader(): string` (`max-age=31536000; includeSubDomains`).
- Consumes: `XENON_PUBLIC_URL`, `XENON_TRUST_PROXY` from config.

- [ ] **Step 1: Write failing tests:** `GET over http gets a 308 to the https URL`, `POST and PUT over http get 403 with an explicit message and are never handled`, `https requests get HSTS`, `health, /wd/hub, the MCP path and node channels are excluded`, `inactive when the public URL is not https`, `inactive and warns when trust proxy is off`, `the session cookie is Secure whenever the public URL is https even without X-Forwarded-Proto`, `trust proxy on and no X-Forwarded-Proto ever seen logs one warning and lab health reports it`.
- [ ] **Step 2: Run** `pnpm --filter @xenon/hub exec mocha test/http/enforce-https.spec.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the middleware and the cookie change.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(hub): enforce HTTPS behind a proxy`.

### Task 8: API-key expiry for SSO users

**Files:**

- Modify: `packages/hub/src/auth/ApiKeyService.ts` (read it first: use its existing expiry support; if none, add `expiresAt` with a migration in Task 1's file), `packages/hub/src/sso/SsoConfigService.ts` (`apiKeyMaxDays`)
- Test: `packages/hub/test/sso/api-key-expiry.pg.spec.ts`

**Interfaces:**

- Produces: `ApiKeyService.create` sets `expiresAt = now + apiKeyMaxDays` for users whose membership `source` is `sso` and refuses a longer one.
- Consumes: Task 3 config.

- [ ] **Step 1: Write failing tests:** `an SSO user's new key expires in at most the configured days`, `a longer requested expiry is refused`, `an expired key is 401`, `local users' keys are unchanged`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(hub): API keys of SSO users expire`.

### Task 9: Dashboard

**Files:**

- Create: `packages/hub/web/src/screens/SsoSettings.tsx`, `packages/hub/web/src/ssoModel.ts`
- Modify: `packages/hub/web/src/LoginGate.tsx` ("Sign in with Microsoft" when `options` is enabled; `#/sso-denied` page with a message per `DeniedReason`), `packages/hub/web/src/shell.tsx` (admin menu entry, `ROUTES` group `admin`), `packages/hub/web/src/api.ts`
- Test: `packages/hub/web/test/ssoModel.spec.ts` (or the folder the existing `webhookModel` test uses)

**Interfaces:**

- Produces: `ssoModel.ts`: `deniedMessage(reason: DeniedReason): string`, `validateSsoForm(f: SsoForm): string[]`, `buildSavePayload(f: SsoForm)` (never sends an unchanged secret).
- Consumes: Task 5 routes.

- [ ] **Step 1: Write failing tests:** `every DeniedReason has a message`, `a tenant that is not a GUID is flagged`, `an unchanged secret is omitted from the save payload`, `turning off local passwords with no break-glass admin is flagged`.
- [ ] **Step 2: Run** the web test command used by the existing model tests. Expected: FAIL.
- [ ] **Step 3: Implement** the model, the settings screen (tenant, client id, secret, role names, local-passwords switch, session and key limits, Test, Enable) and the login button. Follow `docs/spec/design-system.md` and its checklist; compare `document.documentElement.scrollWidth` at 375 and 768 px.
- [ ] **Step 4: Run** tests, then `pnpm --filter @xenon/hub dev:web` and check the screens with the preview tools (light and dark). Expected: PASS and no console errors.
- [ ] **Step 5: Commit** `feat(dashboard): Entra sign-in and SSO settings`.

### Task 10: Documents and manual acceptance

**Files:**

- Create: `docs/adr/0044-entra-sso.md`
- Modify: `docs/spec/security.md` (gaps 3 and 14), `docs/spec/feature-catalogue.md` (IAM-006), `docs/spec/tasks.md` (XEN-061), `AGENTS.md` (Auth section, Hub environment), `docs/deployment-enterprise-mac-mini.md` (SSO and proxy sections; the `XENON_NODE_TOKEN` text stays as is)

- [ ] **Step 1: Write the ADR** (context, decision, the rejected alternatives from the spec, consequences incl. the removal limitation) and update the other documents in the same change.
- [ ] **Step 2: Manual acceptance against a real Entra tenant** (record the result in the PR; an automated run is not possible): create the app registration (web redirect URI, one client secret, three App Roles, assign yourself), save settings, Test, Enable, sign in as an Admin and a Viewer, sign in a user with no role (denied), remove a role and confirm the next sign-in is denied and that user's sessions are revoked, confirm password sign-in is refused for a non-break-glass user, and confirm `http://` is redirected or refused behind the proxy.
- [ ] **Step 3: Run** `pnpm lint && pnpm test` and the Postgres suites with `XENON_TEST_DATABASE_URL`, plus `cargo test` (the pre-push hook). Expected: all pass.
- [ ] **Step 4: Commit** `docs: ADR-0044 and SSO documentation`.
