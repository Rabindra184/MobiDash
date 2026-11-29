# ADR-0044: Microsoft Entra sign-in, and HTTPS the Hub insists on

Status: accepted, 2026-11-29. Design: `docs/superpowers/specs/2026-11-28-entra-sso-and-https-design.md`.
Catalogue: IAM-006 (OIDC). Related: ADR-0011, ADR-0015, ADR-0043, `docs/spec/security.md` gaps 3 and 14.

Superseded in part by XEN-070 (2026-11-29): Socket.io is gone; the plain-HTTP WebSocket upgrade gap
now concerns the device screen socket only.

**Not exercised against a real Entra tenant.** The code is tested against a fake identity provider
(`packages/hub/test/support/FakeEntra.ts`) and real Postgres. The checks that need a real tenant are
listed in `docs/sso-manual-acceptance.md`; until a person has run them, Entra is "built, not proven".

## Context

Enterprise customers run Microsoft Entra ID and will not give each person a second password. They
also require the dashboard to be served over HTTPS. Until now people signed in with a local password
(ADR-0011), and TLS was entirely the proxy's job: the Hub neither required nor checked it (security
gap 3).

## Decision

### Sign-in: OpenID Connect in the Hub, per organisation

The Hub is a confidential Entra client (authorization code with PKCE). It does not trust a header or
a network position: a person is a principal only through a verified ID token.

- **Settings** (`sso_configs`, one row per organisation): tenant id, client id, client secret, the
  map from App Role value to Xenon role, "local passwords allowed", the session maximum (default 480
  minutes) and the API-key maximum (default 90 days). The secret is sealed like the AI key
  (ADR-0043: `XENON_SECRETS_KEY`, the organisation as associated data), never returned, audited or
  logged; a view carries its last four characters. The tenant must be a specific GUID: `common`,
  `organizations` and any non-GUID are refused, so only single-tenant registrations work. One tenant
  maps to at most one organisation (unique index). Saving fetches the tenant's discovery document
  once (no redirects; its issuer must be the tenant's).
- **Flow** (`packages/hub/src/sso/`, routes at `/xenon/api/v1/auth/sso/*`): `GET /sso/start?org=<slug>`
  writes an `sso_login_states` row (hash of a random `state`, nonce, PKCE verifier, hash of a binding
  secret, mode, expiry 10 minutes) and sends the browser to Entra; the binding secret travels in an
  `HttpOnly`, `SameSite=Lax` cookie (`xenon_sso_bind`, path `/xenon/api/v1/auth/sso`) so a state
  cannot be finished in another browser. `GET /sso/callback` spends the state in the same transaction
  as its outcome (single use), exchanges the code with the secret and verifier, and verifies the ID
  token with `jose` against the tenant's JWKS (signature, `iss`, `tid`, `aud`, `nonce`, `exp`, `iat`).
  The redirect URI is `XENON_PUBLIC_URL` + `/xenon/api/v1/auth/sso/callback`, never built from request
  headers. `GET /sso/options?org=<slug>` tells the sign-in page whether to show "Sign in with
  Microsoft"; an unknown slug and an organisation without SSO answer alike. The slug matches
  case-insensitively, so `?org=Acme` finds `acme`.
- **Same session as a password**: a `UserSessionService` session and the `xenon_session` cookie, so
  roles, scopes, CSRF rules, audit and team visibility are unchanged. Its lifetime is the
  organisation's session maximum from sign-in (absolute: no sliding renewal, no refresh token, no
  `offline_access`), never longer than the local 7 days.
- **Roles are App Roles.** `Xenon.Admin`, `Xenon.Engineer` and `Xenon.Viewer` (the defaults of the
  stored map, which the admin may rename) map to `org_admin`, `engineer` and `viewer`; several roles:
  the highest wins. Only the `roles` claim is read: group claims never grant anything, and
  `platform_admin` is never granted by SSO.
- **Deny by default.** No mapped role: no session, no user created, an audit record
  (`auth.sso.denied` with a reason code, never a token or claim value).
- **Identity is `(tenant, oid)`**, stored in `user_identities` (unique). A first sign-in creates an
  active user without a password, with the email from the `email` claim or an address-shaped
  `preferred_username`, and an `sso` membership. Entra does not verify either claim, so an email
  only names a new user and never finds one: an existing user with that email is `email_taken`,
  nothing is attached, and release 1 has no link step. The remedy is, on the local account,
  `xenon-hub admin set-email --email <current> --new-email <new>` (it refuses an address another
  account holds and a user with an identity row, and it drops that user's unused reset and invite
  tokens, which were emailed to the old address); the next Entra sign-in then creates its own
  user. A disabled user is refused whatever Entra says.
- **Role changes apply at the next sign-in.** An `sso` membership's role follows the claim. A user
  whose claim has no mapped role is denied, their sessions in that organisation are revoked and the
  membership SSO created is deleted, together with the person's device-pool and team rows in that
  organisation (as `DELETE /members/:userId` does, ADR-0020/0038), so a role given again later grants
  neither. Local memberships keep their role and other organisations are untouched. SSO never
  changes or deletes a membership flagged break-glass. Each change SSO makes is audited as the
  members page's are (`member.join`, `member.role_change`, `member.remove`, detail `source: sso`),
  recorded once its transaction committed.
- **Test sign-in.** `POST /sso/config/test` (an org admin's own browser session, not a key) runs the
  same flow with `mode=test`: it creates no session and shows the mapped role and the claim names,
  never values. It also says whether a first sign-in would find an address to name the account
  (`ok`, `missing`, or `taken` by a local account; someone already signing in with that identity is
  `ok`). A test counts, and records `tested_at`, only when it maps a role and the address is `ok`;
  enabling needs one. Changing the tenant,
  the client id, the secret or the role map clears the test and turns SSO off, so what was tested
  is what is enabled; local passwords, the session maximum and the API-key maximum change nothing
  a test shows and keep it. `GET /sso/config` returns the redirect URI to register (from
  `XENON_PUBLIC_URL`, also in its 404 before the first save), which the settings page shows.
- **Permission and routes.** `sso:manage` (org admins). `GET/PUT /sso/config`, `POST
/sso/config/enable|disable|test` sit behind the authentication and CSRF guards; `options`, `start`
  and `callback` are public (navigations, like `POST /login`).

### Local passwords and break-glass

With SSO enabled and "local passwords allowed" off, password sign-in, forgot-password and reset are
refused for everyone except members flagged `break_glass` in that organisation (`PUT
/xenon/api/v1/users/:userId/break-glass`, org admins only, never through SSO; each such sign-in is
audited as `auth.sso.break_glass_login`). A refusal looks like a wrong password. The setting cannot
be saved or enabled with local passwords off unless a usable break-glass admin exists (flagged, org
admin, active, with a local password), and the same rule is enforced under the organisation's lock
when the last one is demoted, disabled, deleted or unflagged. Turning the rule on revokes the
password sessions of people who are not break-glass. Invitations into such an organisation are
refused with 409 `sso_only` (access comes from an App Role), nothing is created; an invitation,
accept-invite or reset can never attach to or set a password on a user who has an identity row.
API keys, service accounts, stream tokens, the MCP endpoint and the bootstrap `XENON_API_KEY` are not
affected.

### Its own rate limiter

`start` and `callback` use a `LoginRateLimiter` of their own (20 per address, as the token routes do),
keyed `sso:<address>`, not `/login`'s: probing SSO must not lock people out of password sign-in.
It counts only what looks like probing: a start for an unknown or SSO-off organisation, a callback
whose state was never started, and a crash. People signing in (an office behind one egress
address), cancelling or lacking a role are never counted. Starts, which each write a state row, are
bounded separately: at most 60 a minute per address (`SlidingWindowLimiter`, at most 10 000
addresses tracked). A limited start or callback is a `302` to `#/sso-denied?reason=unavailable`
with `Retry-After`, never a raw 429 on a navigation. In-process, like the first limiter: one Hub
only.

### Session cap and API-key expiry

- Direct password sign-in keeps the local lifetime (7 days). `selectOrganization` into an
  organisation with SSO enabled cuts the session's expiry to that organisation's maximum, and, when
  local passwords are off there, admits only break-glass members and people who signed in there
  through SSO.
- A user-owned API key of a member whose membership is `sso` gets at most `apiKeyMaxDays` (default
  90, also when the organisation has no settings row) at creation, whether or not SSO is enabled at
  that moment (saving a new secret turns it off until the next test): no expiry asked means that
  expiry, a later one is refused with 400. A later change of the setting does not shorten existing
  keys. Service-account keys are not covered.
- The session maximum is 5 to 10 080 minutes (7 days, the local lifetime no session outlives).

### HTTPS behind a TLS proxy

TLS stays at the proxy; the Hub enforces it (`packages/hub/src/http/enforceHttps.ts`).

- SSO cannot be saved, enabled or started unless `XENON_PUBLIC_URL` is `https://` (or a local host
  for development, which Entra allows). The Hub itself always starts.
- With an `https://` `XENON_PUBLIC_URL` and `XENON_TRUST_PROXY` on, and once a request (outside
  the excluded paths) has carried `X-Forwarded-Proto` since the Hub started, a plain-HTTP
  `GET`/`HEAD` is redirected (308) to the public origin built from the public URL (never from
  request headers, and only a one-slash path is carried over); any other plain-HTTP method gets 403
  `https_required`, never handled. HTTPS requests get `Strict-Transport-Security` (except the excluded paths below); the Hub's header is the only one
  (helmet's is off) and is never sent on plain HTTP. Without trust-proxy the Hub cannot tell a
  proxied request from a plain one, so enforcement and HSTS stay off and it warns at start.
- The `xenon_session` and binding cookies are `Secure` whenever the public URL is `https://`, even
  if the proxy drops `X-Forwarded-Proto`. This holds for every installation, with SSO or without: a
  Hub whose `XENON_PUBLIC_URL` says `https://` but that people reach over plain HTTP loses its
  cookie on every request (a sign-in loop). Make the public URL the address people actually use.
- With trust-proxy on and no request yet carrying `X-Forwarded-Proto`, plain HTTP is not acted on
  (redirecting would send the browser back through the same proxy, forever): the Hub warns once in
  its log and `GET /xenon/api/v1/lab/health` reports it (`proxy.warning`, readable because nothing
  redirects). Enforcement starts with the first request that carries the header; what the Hub has
  seen is in memory and starts again at each restart. Recovery from a loop or a lockout: unset
  `XENON_TRUST_PROXY` (or make the proxy set `X-Forwarded-Proto` on every request) and restart.
- A boot warning names each organisation with SSO on and local passwords off while
  `XENON_PUBLIC_URL` is not `https://` (nor plain http on a local host): only its break-glass admins
  can sign in there until it is.
- **Excluded from enforcement**: `/xenon/health*`, `/wd/hub`, `/xenon/mcp` and `/ws/nodes*` (probes,
  and surfaces with their own credentials or TLS model). Port 4724 is unchanged and still must not
  pass through a TLS-terminating proxy.

### Audit

`auth.sso.login`, `auth.sso.denied`, `auth.sso.break_glass_login`, `sso.update`, `sso.enable`,
`sso.disable`, `member.break_glass`, the `member.*` changes SSO makes, and `user.email_change` (the
CLI, without the addresses). Never a token, code, secret, claim value or query string.

## Alternatives rejected

- **SSO at the proxy, the Hub trusts a header.** Anyone who reaches the Hub's port can forge the
  header, which breaks "no principal, 401" and makes a network position a credential.
- **SAML.** Entra supports OIDC fully and the catalogue ranks it first; SAML adds XML signature
  handling and attack surface for nothing here. Still open: IAM-007.
- **TLS inside the Hub.** Extra certificate handling in the Hub, rarely wanted by enterprises that
  already run a proxy. Gap 3 narrows (the Hub enforces HTTPS) but does not close.
- **Automatic account linking by email**, group claims for roles and a refresh-token session were
  also left out: an Entra email can be reassigned and is unverified, groups are omitted past about
  200, and a refresh token would outlive removal in Entra.

## Consequences

Limits that are accepted, not fixed (also gaps in `docs/spec/security.md`):

- **Removal in Entra takes effect at that user's next sign-in.** A leaver who never signs in again
  keeps their membership, their live session up to the session maximum, and their API keys until
  expiry. Compensations: the session maximum, the API-key expiry, removing the member, but only after unassigning their App Role (or disabling the person) in Entra, because
  the next sign-in of someone who still holds a role re-creates the membership
  (`DELETE /xenon/api/v1/members/:userId` ends their sessions and stops their keys; it is refused for
  the last org admin or last break-glass admin; there is no disable-user route yet), and reviewing
  the user list. SCIM (IAM-008) is the proper fix.
- **Service-account keys minted by an SSO admin never expire**: a leaver who was an admin can have
  left keys behind. Review service accounts when an admin leaves.
- **A break-glass password session keeps the 7-day local lifetime**, and password sessions are local
  sessions: the SSO cap applies at SSO sign-in and when a session switches organisation, not at
  direct password sign-in. A non-break-glass user in an SSO organisation that allows local passwords
  keeps up to 7 days.
- **A sign-in racing the local-password rule being switched on or off can keep one session** that
  the new rule would have refused.
- **Adding a break-glass admin who has no local password yet needs local passwords allowed again
  for a while** (setting a password needs the rule off); an admin who already has one can be
  flagged with the rule on. Keep two flagged from the start.
- **Entra can demote or remove the only org admin** whose membership is `sso`. While local passwords
  are off, break-glass admins remain (the rule guarantees one) and SSO never touches their
  membership; while local passwords are allowed nothing guarantees an admin is left, and the
  organisation needs a local org admin, a platform admin or an admin key to recover. Platform
  admins without a membership are not break-glass.
- **Plain-HTTP WebSocket upgrades** (`/socket.io`, stream sockets) do not pass through Express's
  middleware and are neither redirected nor refused. The TLS proxy is the real protection.
- **`/xenon/mcp` and `/wd/hub` are not covered by the HTTPS check** (above).
- **Email and `preferred_username` are unverified claims**; the key is `(tenant, oid)`. An existing
  account with the same email blocks first sign-in until its email is changed
  (`xenon-hub admin set-email`). When SSO is turned on for an organisation whose people already have
  local accounts, change those accounts' emails (or remove and let SSO recreate them) first, or each
  of them is denied `email_taken`. Users are global, so on a multi-organisation Hub another
  organisation's tenant admin can give an Entra account any address and, by signing in first,
  squat it Hub-wide: the real holder's first sign-in is then `email_taken` too.
- **Moving a tenant between organisations** (deleting one organisation's settings and saving the
  tenant in another) leaves the `user_identities` rows with the old `organizationId`. Sign-in still
  finds people by `(tenant, oid)`, but `selectOrganization`'s "signed in here through SSO" check
  and the revocation of password sessions when local passwords go off judge by that column and
  misjudge those people. Do not move a tenant; if you must, remove its users first.
- **Saving a tenant reserves it** through the unique index, before any test proves the admin owns
  it: on a multi-organisation Hub an admin who saves someone else's tenant GUID makes its real
  owner's save answer `tenant_taken` until a platform admin removes the row.
- **Concurrent callbacks on one state** (a double-submitted redirect) can end with nobody signed in:
  Entra redeems a code once, each callback exchanges it before spending the state, and a refused
  exchange may spend it first. The browser starts again; never two sessions.
- **No SCIM, no SAML, no MFA in the Hub** (Entra Conditional Access enforces MFA), no link flow, no
  `XENON_BASE_PATH` (a dedicated hostname is assumed; the redirect URI derives from one public URL).
  Only Entra is supported; nothing here has been run against a real tenant.
- **Live connections end at the next re-check** after a session is revoked (about 2 s), not at once.
- The rate limiters stay in-process: one Hub only.
