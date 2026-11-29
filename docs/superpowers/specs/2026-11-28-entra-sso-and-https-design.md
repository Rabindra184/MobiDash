# Microsoft Entra SSO and enforced HTTPS — design

Status: implemented (2026-11-29, ADR-0044). Corrected after implementation: passages marked
**[As built]** replace what this design first said where the code differs; the code is the truth.
Nothing has been run against a real Entra tenant (`docs/sso-manual-acceptance.md`).
Catalogue: IAM-006 (OIDC), part of XEN-061. Related: ADR-0011, ADR-0015, `docs/spec/security.md`
gaps 3 and 14, `docs/deployment-enterprise-mac-mini.md`.

## Intent and why

Enterprise customers run Microsoft Entra ID and will not give each person a second password. They
also require the dashboard to be served over HTTPS. Today people sign in with a local password, and
TLS is entirely the proxy's job: the Hub neither requires nor checks it (security gap 3), and the
dashboard is fixed at `/xenon/`.

## Goals

1. People sign in with Entra (OpenID Connect, authorization code with PKCE) and get the same
   `xenon_session` cookie and `Principal` as password users, so roles, scopes, audit and team
   visibility are unchanged.
2. Access and role are decided in Entra through App Roles; the Hub deny-by-default.
3. With SSO on, the Hub refuses to run insecurely: HTTPS public URL, `Secure` cookie, HSTS.
4. The Hub works correctly behind a TLS-terminating reverse proxy, including a different hostname
   and, if needed, a path prefix.
5. Operators can configure and test SSO from the dashboard, and use a break-glass local admin.

## Non-goals

SAML; SCIM provisioning (deprovisioning waits for session expiry meanwhile); the Hub's own MFA
(Entra Conditional Access enforces it); TLS inside the Hub; other identity providers (the provider
code is written generically against OIDC discovery but only Entra is tested and supported); the
Node channels (they keep mutual TLS and enrollment tokens, unchanged).

## Anti-goals

Any design where a header or network position, not a verified token, makes someone a principal;
default access for users with no Xenon role; a client secret that is ever returned by the API, logged
or audited; SSO breaking API keys, stream tokens or the MCP endpoint (they stay as they are).

## Constraints

- Auth is load-bearing: one `PrincipalResolver`, organisation as a required argument everywhere,
  new `/xenon/api/v1` routes need `packages/cli/openapi/xenon-v1.yaml` entries, an isolation-matrix
  row and route-inventory coverage (AGENTS.md).
- Secrets use the existing encrypted store (`XENON_SECRETS_KEY`, bound to the organisation), as the
  AI provider key does (ADR-0043).
- Postgres is the only database; schema changes are a Prisma migration with an empty drift check.
- Rate limiting and revocation are in-process; one Hub only (unchanged).

## Approaches considered

1. **OIDC in the Hub (chosen).** The Hub is a confidential Entra client. Verified ID token, one
   session mechanism, full audit.
2. **SSO at the proxy, Hub trusts a header.** Rejected: anyone reaching the Hub port directly can
   forge the header, which breaks "no principal, 401" and the anti-goal above.
3. **SAML.** Deferred: Entra supports OIDC fully, the catalogue ranks OIDC first, and SAML adds XML
   signature handling and a larger attack surface for no gain here.

For HTTPS: **TLS at the proxy with the Hub enforcing it (chosen)** versus **TLS inside the Hub**
(rejected for now: extra certificate handling in the Hub, rarely wanted by enterprises).

## Design

### Sign-in flow

1. `GET /xenon/api/v1/auth/sso/start?org=<slug>` **[As built: the path is `/auth/sso/*`, not
   `/auth/oidc/*`]** creates `state`, `nonce` and a PKCE verifier, stores them in a server row
   (`sso_login_states`, keyed by the hash of `state`, 10-minute expiry, bound to the starting browser
   by an `HttpOnly` `SameSite=Lax` `xenon_sso_bind` cookie whose hash the row holds) and redirects to Entra's authorization endpoint for the organisation's tenant.
2. `GET /xenon/api/v1/auth/sso/callback` checks `state`, exchanges the code with the client secret
   and verifier, and verifies the ID token: signature against the tenant's JWKS (cached, rotated),
   `iss` equal to `https://login.microsoftonline.com/<tenantId>/v2.0`, `tid` equal to the
   configured tenant, `aud` equal to the client id, `nonce`, `exp`, `iat`.
3. The `roles` claim is mapped to a Xenon role (below). No mapped role: access-denied page, an audit
   event, no session, no user created.
4. The user is found by Entra `oid` (stored on a new identity row), else created on first sign-in
   (`status` active, no password). The new user's email comes from the `email` claim, else a
   `preferred_username` that looks like an address; with neither, sign-in is denied with a clear
   "no email from Entra" page (audited). If that email already belongs to a user who is not tied
   to this `oid`, sign-in is denied with a "contact your admin" page: nothing
   is created or attached (never a 500, never an automatic match). The membership role is set from the claim at every sign-in, so
   a change in Entra applies at the next login. A `disabled` Xenon user is refused whatever Entra
   says.
5. A normal `UserSessionService` session is issued, lifetime capped by a configurable SSO maximum
   (default 8 hours, shorter than the local 7 days), and the browser is redirected to the dashboard.
   The existing CSRF and origin rules apply.

Email is never the key for matching an existing account (Entra emails can be reassigned): the `oid`
is. An existing local user with the same email is never matched automatically; release 1 has no link
step (call 4 below).

### Roles

App Roles in the Entra app registration: `Xenon.Admin`, `Xenon.Engineer`, `Xenon.Viewer`, mapped
to `org_admin`, `engineer`, `viewer`. Group claims are not used (Entra omits them past about 200
groups). The mapping from role value to Xenon role is stored per organisation so names can differ.
Several roles: the highest wins. `platform_admin` is never granted by SSO.

### Per-organisation settings

A new organisation SSO configuration (tenant id, client id, client secret encrypted and bound to the
organisation, role mapping, "local passwords allowed for people" flag, session maximum). Admin
routes under `/xenon/api/v1/auth/sso` with a new permission (for example `sso:manage`, org admin
only), a "Test sign-in" action that runs the flow without creating a session **[As built: `POST /sso/config/test`, needs the
admin's own browser session, not a key]**, audit on every
change, the secret never returned. The sign-in page shows "Sign in with Microsoft" when an
organisation has SSO enabled **[As built: organisation chosen by `?org=<slug>` on the dashboard
URL, `default` when absent; no domain hint]**.

### Local passwords and break-glass

When SSO is on and "local passwords allowed" is off, password sign-in is refused for people except
for users flagged `break_glass` (an org admin sets this on a small number of accounts; each use is
audited as such). The setting cannot be turned off until at least one break-glass admin exists.
API keys, service accounts, stream tokens and the MCP endpoint are not affected.

### HTTPS enforcement and proxy behaviour

- The settings route refuses to save or enable SSO, and `/start` refuses to run, unless
  `XENON_PUBLIC_URL` is `https://` (or localhost). The Hub itself always starts. **[As built: a
  boot warning names each organisation with SSO enabled and local passwords off while the public
  URL is neither `https://` nor plain http on a local host (only its break-glass admins can sign
  in); saving, enabling, `/start` and `/options` refuse as well.]** Redirect URIs are built from
  `XENON_PUBLIC_URL`, never from request headers **[As built: `GET /sso/config` returns it as
  `redirectUri`, also in its 404 before the first save, and the settings page shows that, not the
  page's own origin]**.
- `Strict-Transport-Security` is sent when the request is HTTPS (directly or via
  `XENON_TRUST_PROXY`); the cookie is `Secure` whenever the public URL is HTTPS, even if a
  misconfigured proxy drops `X-Forwarded-Proto` **[As built: for every installation, with or
  without SSO, so a Hub whose public URL says `https://` but is reached over plain HTTP cannot keep
  anyone signed in]**.
- A plain-HTTP request when `XENON_PUBLIC_URL` is HTTPS is refused or redirected **[As built: every
  path except health, `/wd/hub`, `/xenon/mcp` and `/ws/nodes*`, not only dashboard and API; and
  WebSocket upgrades bypass the middleware entirely]**.
- Forwarded host: the Hub's own origin check continues to honour `X-Forwarded-Host` only with
  `XENON_TRUST_PROXY`. Path prefix support (`XENON_BASE_PATH`): the dashboard build and the Hub
  honour a configured prefix for assets, API calls and cookie `Path`, defaulting to `/xenon/`
  today. The builder decides whether this ships in the first release or follows it (see below).
- Node port 4724 is unchanged and still must not pass through a TLS-terminating proxy.

### Audit

New events: `auth.sso.login`, `auth.sso.denied` (reason code, no token content),
`auth.sso.break_glass_login` **[As built: configuration changes are `sso.update`, `sso.enable` and
`sso.disable`, and `member.break_glass` records a flag change, not `auth.sso.config_changed`]**. Never record tokens, codes, the secret or a
query string.

### Routes and guards

`/auth/sso/start` and `/callback` (and `/auth/sso/options`, which tells the sign-in page whether to
show the button) are unauthenticated by nature: they take the same exemption from the auth guard and
from the cookie CSRF check that `POST /auth/login` has today. **[As built: they are rate limited per
client address by a limiter instance of their own (`emailLimit` 20, as the token routes do), never
`/login`'s, so SSO probing cannot lock out password sign-in. It counts probes only: a start for an
unknown or SSO-off organisation, a callback for a state nobody started, and a crash; people signing
in are never counted. Starts are bounded separately at 60 a minute per address. A limited start or
callback is a 302 to `#/sso-denied?reason=unavailable` with `Retry-After`. There is no separate cap
on outbound discovery and JWKS fetches: `jose` caches keys, discovery is fetched at save only, and
the code exchange times out after 10 s.]** Each
new `/xenon/api/v1` route (options, start, callback, SSO settings, test) gets an operation in
`packages/cli/openapi/xenon-v1.yaml`, a row in `isolation-matrix.pg.spec.ts` and coverage in
`route-inventory.spec.ts`; the unauthenticated two are listed there as public.

## Left to the builder

Storage of `state`/`nonce`/verifier; the identity table shape (provider, `oid`, tenant) and
migration; the JWKS cache and clock-skew tolerance; the OIDC library choice versus a small
verified implementation (prefer a maintained library such as `openid-client`, pinned) **[As built:
`jose` for token verification and JWKS, the rest written in `sso/oidc.ts`]**;
organisation selection on the sign-in page; the exact break-glass UX; whether `XENON_BASE_PATH`
is a first-release item or a second; test approach (a fake OIDC provider plus real-Postgres
suites for the new routes, the isolation matrix, and a manual run against a real Entra tenant).

## Documents to update in the same change

New ADR (next number after 0043); `docs/spec/security.md` (gaps 3 and 14); `feature-catalogue.md`
(IAM-006 status); `tasks.md` (XEN-061); `AGENTS.md` Auth section and Hub environment list;
`docs/deployment-enterprise-mac-mini.md` (SSO and proxy sections); `packages/cli/openapi/xenon-v1.yaml`.

## Builder-check answers (calls made by the author; review these)

1. **Organisation resolution.** The slug is public. An unknown slug and an organisation without SSO
   give the same generic response. One Entra tenant maps to at most one organisation (unique
   tenant id). The organisation is bound server-side in the `state` record at `/start`; the
   callback requires the token's `tid` to equal that organisation's tenant. Identity rows are
   unique on `(tenant, oid)`.
2. **Role removed in Entra.** At that user's next sign-in the sign-in is denied, their sessions in
   that organisation are revoked, and a membership that SSO created (marked with a `source` of
   `sso`) is deleted. Memberships made by other means, and other organisations, are untouched.
   Existing sessions otherwise last to the 8-hour cap **[As built: the deletion also takes the
   person off the organisation's device pools and teams, as removing a member does; SSO's joins,
   role changes and removals are audited as `member.join`, `member.role_change` and
   `member.remove` with `source: sso`. The session maximum is 5 to 10 080 minutes]**.
3. **Break-glass.** A flag on the membership (per organisation), set by org admins only, never by
   SSO. The account needs a local password set through the existing reset-link flow. It uses the
   existing sign-in rate limiting. The "at least one must exist" rule is also enforced when the
   last one is demoted, disabled or deleted **[As built: "usable" means flagged, `org_admin`, active
   and with a local password; enforced under the organisation's row lock at save, enable and every
   change to a member; flag route `PUT /xenon/api/v1/users/:userId/break-glass`; SSO never changes
   or deletes a break-glass membership; a platform admin with no membership is not break-glass.
   A break-glass password session keeps the 7-day local lifetime. Adding a new break-glass admin
   while the rule is on needs local passwords allowed again for a while]**.
4. **Linking local users: deferred (architect decision).** Not in release 1. Existing local
   admins stay as break-glass accounts; everyone else starts fresh in Entra. A collision between an
   Entra email and an existing local account is resolved by an admin changing the local account's
   email **[As built: first sign-in is denied `email_taken`; on the local account the admin runs
   `xenon-hub admin set-email --email <current> --new-email <new>`, which refuses an address
   another account holds and an SSO-managed user. Users are global, so on a multi-organisation Hub
   another organisation's tenant admin can squat an address Hub-wide by signing in first]**. When linking is added (with SCIM), it uses a one-time link token bound to the admin's
   request and the user's own signed-in session; no claim string (`preferred_username`, email) may
   complete a link, and there is no automatic email matching.
5. **Local passwords off.** Password sign-in, forgot-password and reset are refused for people who
   are not break-glass; **[As built, corrected: invitations are refused with 409 `sso_only` when SSO
   is enabled and local passwords are off, and nothing is created. The first design had them create
   passwordless users; that is a dead end, because the user row would hold the address against the
   person's own Entra sign-in (`email_taken`). An invitation, accept-invite or reset also never
   attaches to or sets a password on a user who has an identity row (SSO-managed).]** The bootstrap
   `XENON_API_KEY`, API keys, service accounts and the CLI are unaffected. Existing password
   sessions of non-break-glass users are revoked when the setting is turned off **[As built:
   revoked when the rule turns on, by save or enable; "password session" means a session of a user
   with no identity row in that organisation]**.
6. **HTTPS check timing.** Per-organisation SSO is validated when the settings are saved and at
   `/start`, not by scanning at boot; the Hub only warns at boot if an enabled SSO organisation
   exists while `XENON_PUBLIC_URL` is not `https://` **[As built: the boot warning names enabled
   organisations with local passwords off (those that depend on Entra sign-in), and is not given
   for plain http on a local host, where sign-in works; enabling, saving and `/start` refuse as
   well]**. `http://localhost` is allowed for development
   (Entra permits it).
7. **Plain-HTTP refusal.** A 308 redirect of GET/HEAD requests **[As built: of every path not excluded below]**; any
   other method on the plain-HTTP side is refused with 403 and an explicit message (never
   redirected or served, so credentials are not accepted over HTTP). Active only when
   `XENON_PUBLIC_URL` is HTTPS and `XENON_TRUST_PROXY` is on (otherwise every request behind a
   TLS-terminating proxy looks plain and would loop; the Hub warns instead). With trust-proxy on
   and no `X-Forwarded-Proto` ever seen, the Hub logs a start-up warning and `lab/health` reports
   it, rather than looping **[As built: enforcement waits until a request outside the excluded
   paths has carried `X-Forwarded-Proto` since the Hub started; until then nothing is redirected or
   refused, so `lab/health` stays readable. Recovery from a loop: unset `XENON_TRUST_PROXY` or
   make the proxy set the header, then restart]**. Health,
   `/wd/hub`, the MCP endpoint and Node channels are excluded in this release and documented
   **[As built: `/xenon/health*`, `/wd/hub`, `/xenon/mcp`, `/ws/nodes*`; the redirect target is built
   from the public URL and a one-slash path only; helmet's HSTS is off so the Hub's is the only one]**.
8. **Base path: deferred (architect decision).** Enterprises give an internal tool its own hostname.
   Redirect URIs and cookie `Path` derive from one configured base so a prefix can be added later.
9. **Test sign-in.** Same redirect URI; `state` records `mode=test` bound to the admin's session;
   it shows the mapped role and the claim names (never token values) and creates no session. Allowed
   before SSO is enabled; enabling requires one successful test **[As built: a test counts only when
   it maps a role and a first sign-in would find an address that is free (the page shows Found,
   Missing or Taken); org slugs match case-insensitively; changing the tenant, the client id, the secret or the role map clears the test
   and turns SSO off (local passwords and the two maxima do not); enable rechecks the break-glass
   rule and the https public URL]**.
10. **Config validity.** Tenant must be a specific GUID (`common` and `organizations` are refused;
    multi-tenant registrations are unsupported). Saving fetches OIDC discovery for the tenant.
11. **Session lifetime.** Absolute, no sliding renewal, no refresh tokens, no `offline_access`; the
    user signs in again. API keys the user created are unaffected by the session cap. **[As built, corrected: password
    sessions keep the local 7 days at direct sign-in; only SSO sign-in applies the cap, and
    `selectOrganization` into an SSO-enabled organisation cuts the session's expiry to that
    organisation's maximum (and, with local passwords off, admits only break-glass members and
    people who signed in there through SSO). This closes a cross-organisation path: an SSO-created
    user is global, so without these rules an admin of another organisation could invite that
    address, set a password and switch into the SSO organisation.]**
    **Stated limitation:** removal in Entra only takes effect at that user's next sign-in, so a
    leaver who never signs in again keeps their membership, live session and API keys. Compensating
    controls: user-owned API keys of SSO users get a mandatory expiry (default 90 days, a setting) **[As built:
    applied at creation to a user-owned key whose owner's membership in that organisation has source
    `sso`, whether or not SSO is enabled at that moment (default 90 days without a settings row):
    no expiry asked gives the maximum, a later one is refused
    (400), a later change of the setting does not shorten existing keys; service-account keys
    minted by an SSO admin never expire]**; org admins can remove a member at once **[As built:
    there is no disable-user route; `DELETE /members/:userId` ends their sessions and stops their
    keys]**; admins review the user list periodically; SCIM
    (IAM-008) is the proper fix and should follow soon after.
12. **Roles claim.** App Roles in `roles` are sufficient (group-assigned app roles still arrive
    there); no group-overage fallback.

Decided by the architect (owner unsure): one organisation per first deployment, tied to the
company's Entra tenant; no path prefix and no link flow in release 1 (calls 4 and 8).
