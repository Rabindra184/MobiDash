# Security

Xenon gives people control of real devices holding application data inside enterprise networks.
This document states what protects that today, what does not yet, and the target model.

## Current controls (Built)

| Area               | Control                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Principal          | one `PrincipalResolver` (`packages/hub/src/auth/`) turns every request into a principal (organisation, actor, role, scopes) on every surface: REST (mounted once on `/xenon/api`, before any lazily imported router), `/wd/hub`, stream viewers and `/dashboard` Socket.io. No principal → 401. One credential per request, one precedence everywhere: an explicit credential (Socket.io `auth.key`, `X-Xenon-API-Key`, Bearer, Basic password, `?apiKey=` where allowed) wins over the `xenon_session` cookie, and when it fails the cookie is not tried (401). `?apiKey=` counts only on `GET`/`HEAD` of an anchored list of media paths (`QUERY_KEY_PATHS` in `auth/credentials.ts`). Exception: the legacy Socket.io `/nodes` namespace (gap 10) |
| People             | local email/password accounts (`users`); scrypt hashes with parameters stored; ≥ 12 characters, common passwords refused; one failure message for unknown email and wrong password, after the same scrypt work                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Browser sessions   | `xenon_session` cookie: random 32 bytes, SHA-256 stored, `HttpOnly`, `SameSite=Lax`, `Path=/`, `Secure` whenever the request is HTTPS (TLS, or `X-Forwarded-Proto` with `XENON_TRUST_PROXY`); idle 12 h, absolute 7 days; checked against the database on every request                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| CSRF and Origin    | cookie-authenticated `POST/PUT/PATCH/DELETE` (REST and `/wd/hub`) need `X-Xenon-CSRF` (the session's token from `/me`); cookie WebSocket and Socket.io upgrades need the Hub's own `Origin` or one in `XENON_ALLOWED_ORIGINS`. A request authenticated by an API key is exempt from both, a cookie beside it or not (the key is then its only credential)                                                                                                                                                                                                                                                                                                                                                                                            |
| API keys           | `xk_<prefix>_<secret>` (32 random bytes), owned by a user or a service account of one organisation; stored as SHA-256 of the whole key, looked up by prefix, compared in constant time; shown once; scopes narrow the owner's role and never widen it; optional expiry; revocable; last-used time                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Roles              | `viewer`, `engineer`, `org_admin` per membership; `platform_admin` flag on the user. One permission table (`auth/principal.ts`), enforced in the Hub at the route and in `LeaseService`, `ReservationManager`, `StreamRelay` and `AutomationService`. A grant (invite, role change, service account, key) never exceeds the grantor's own permissions, and acting on a target (removing, re-roling or resetting a member, re-roling or disabling a service account, revoking someone else's key) is refused (403) when the target holds a permission the caller does not; a key's target is what its owner holds in the key's organisation. Revoking your own keys always works                                                                      |
| Tenant isolation   | every v1 query takes the caller's organisation; another organisation's resource answers 404 exactly like a missing one, on REST, `/wd/hub`, the stream WebSocket, `/dashboard` rooms (`org:<id>`) and webhook delivery. `test/integration/isolation-matrix.pg.spec.ts` checks every route and fails when a new `/xenon/api/v1` route has no row                                                                                                                                                                                                                                                                                                                                                                                                      |
| Legacy routes      | instance-wide legacy routes under `/xenon/api` need `legacy:access` (platform admins and the bootstrap key only); unknown future routes are restricted by default (`auth/legacyGuard.ts`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Ownership          | reservations and `xenon:reservedBy` are bound to the caller's actor, never to a name in the request (except the bootstrap key, the single subject of a pre-identity install, which may name any reservation owner). Sessions are bound to their creator (`session_requests.created_by_*`, one rule in `auth/sessionOwnership.ts`): v1 renew and end, `/wd/hub` commands and stream input refuse (403 `session belongs to another user`) a caller who did not create the session unless its role is on the allow-list (`org_admin`; platform admins and the bootstrap principal always). Reading a session stays open to its organisation. Postgres leases with fencing tokens; Nodes re-check tokens for lease commands, input and automation        |
| Input              | stream input is forwarded only for a caller with `devices:control` whose organisation's session holds the device's lease and who created that session (org admins and platform admins: any session of the organisation). WebDriver commands follow the same creator rule, checked before the lease is renewed                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Revocation         | a password, role, membership or status change revokes the user's sessions and closes their open sockets and streams (a session older than the last password change is refused even if revoking it failed); key revocation and expiry apply on the next request; stream viewers and /dashboard sockets re-resolve their credential every 2 s and close when it no longer resolves                                                                                                                                                                                                                                                                                                                                                                     |
| Brute force        | per-email (5) and per-address (20) failure limits with a delay doubling from 1 s to 15 min, in the Hub process; one-time-link inspection and redemption limited per address; accept-invite's password check shares the sign-in limiter                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| One-time links     | invite (7 days) and password reset (1 hour), single use, token stored hashed, inspected by `POST` (never in a URL path or log); accepting an invite always needs the account's password                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Bootstrap          | `XENON_API_KEY` resolves to the bootstrap principal (platform admin of the default organisation), so upgrades keep working; without it, dev mode (`NODE_ENV` not `production`) admits everyone as that principal with a warning only until a usable admin key or admin user exists, and production refuses to start unless one exists                                                                                                                                                                                                                                                                                                                                                                                                                |
| Node identity      | one-time enrollment token → per-Node random 256-bit credential; Hub stores SHA-256 only; Node stores it in a 0600 file                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Node takeover      | re-enrolling a name replaces its credential; the old credential stops working                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Channel scoping    | media and tunnel channels are accepted only for ids the Hub issued, from the Node it issued them to                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Automation surface | the tunnel forwards only `/session…` and `/status` to Appium; no shell, no plugin admin                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Local helpers      | capture helper connects to the Node with a per-launch token; input runner and Appium bind to localhost                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Process hygiene    | children killed on drop; port forwards removed on stop and SIGTERM                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Secrets in logs    | the logger redacts secrets; credentials, passwords and one-time tokens are never logged (auth routes log route patterns only)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

## Known gaps (to fix before hosted use)

1. ~~Single shared API key~~ — closed: users, memberships, roles, per-organisation scoped keys and
   service accounts (XEN-060–063, ADR-0011). `XENON_API_KEY` remains as the bootstrap credential
   until an operator unsets it; set `NODE_ENV=production` when doing so (the Hub image does).
   Without it the Hub is in dev mode, which is open to anonymous callers until an admin key or
   admin user exists (checked at start and every 5 s, then closed for the life of the process).
2. **API key in query strings** — narrowed: a browser signed in with a cookie never puts a key in a
   URL, and `?apiKey=` is accepted only on `GET`/`HEAD` of the three media paths that cannot send
   headers (the stream viewer WebSocket, `/xenon/api/control/:udid/stream`,
   `/xenon/api/dashboard/session/:id/video`); it is ignored on every other route, identity and
   mutating ones included. Still used there when the dashboard runs in key mode and by non-browser
   media clients. → short-lived signed stream tokens (XEN-065).
3. **No TLS termination built in.** Deploy behind a TLS proxy; Nodes should use `wss://`/`https://`.
   The Hub warns once when a sign-in succeeds over plain HTTP from another machine.
4. **No audit log** (IAM-013, XEN-064).
5. ~~No tenant isolation~~ — closed for the v1 path: every v1 surface is organisation-scoped and
   covered by the isolation matrix; legacy routes are restricted to platform admins (XEN-070
   retires them).
6. **Enrollment token is shared and long-lived**, and every Node it enrols joins the default
   organisation; moving a Node to another organisation is a database update. → per-Node,
   single-use, per-organisation enrollment tokens (XEN-066).
7. **No mTLS** between Node and Hub (planned per ADR-0003).
8. **Ad-hoc signed iOS helpers** and a personal-team input runner. → properly signed builds.
9. ~~REST API-key check is not constant-time~~ — closed: every key and token check is constant-time.
10. **Legacy Socket.io `/nodes` namespace is open when `XENON_NODE_TOKEN` is unset** (single-machine
    mode): any client can register as a Node there. With the token set it is checked in constant
    time. → retired with the legacy path (XEN-070).
11. **Sign-in rate limiting lives in one Hub process** (in memory). Restarting the Hub resets it,
    and a second Hub would not share it. → a shared store when Hub HA (XEN-072) arrives.
12. **Changes made with the admin CLI do not close live connections at once.** The CLI writes the
    database but cannot reach the running Hub's sockets; REST requests are refused from the next
    one, and open stream viewers and /dashboard sockets close at their next periodic re-check (every
    2 s). A re-check that cannot reach the database keeps the connection (a stream viewer loses
    control meanwhile) and tries again.
13. **Disabling a service account, revoking a key from the CLI, signing out or a session expiring
    close open connections within one re-check (2 s), not at once.** Revoking a key through the Hub
    closes its /dashboard sockets at once; its stream viewers follow at the next re-check. A
    /dashboard socket's re-check does not count as use, so an idle dashboard tab still reaches the
    12-hour idle limit; a stream viewer's re-check does count, so a session with a viewer open does
    not idle out while it stays open.
14. **No self-service sign-out of other sessions, no MFA, no OIDC** (IAM-006/009/012); no route to
    disable a user (service level and revocation exist).
15. ~~Same-organisation session takeover~~ — closed: `/wd/hub` commands and session delete, and v1
    `POST /sessions/:id/renew` and `DELETE /sessions/:id`, are bound to the session's creator like
    stream control (`auth/sessionOwnership.ts`); org admins, platform admins and the bootstrap key may
    act on any session of their organisation. Other organisations still get 404.
16. ~~Narrowed keys acting on targets beyond them~~ — closed: a `members:manage` key could disable or
    demote an org-admin service account, and a `keys:manage` key could revoke a key whose owner
    held more than it. Both now check the target's current permissions against the caller.
17. ~~Two credential orders~~ — closed: REST tried the cookie first and fell through to a key beside
    it, Socket.io preferred `auth.key`. One rule everywhere now (explicit credential first, no
    fallback). Consequence: a dashboard in key mode whose stored key is stale gets 401 and returns to
    the sign-in form even if a valid cookie is present.

## Target model (Planned)

The feature catalogue makes organisations, users, RBAC, API keys with expiry and revocation
(IAM-001–003, 010, 011), TLS, mTLS, encrypted artifacts, tenant isolation, artifact access control
and secure device reset (SEC-001–005, 008, 009) **P0**: required for a credible first release, not
later hardening. Identity, roles, keys and tenant isolation are now built (ADR-0011); items below
are marked where they are.

### Identity

- OIDC sign-in for people (SSO) (Planned).
- Local accounts only for small self-hosted installs (Built).
- API keys and service accounts per organisation, scoped (e.g. `sessions:create`, `devices:read`),
  stored hashed, shown once, revocable, with last-used time (Built).
- Short-lived tokens for stream viewers (Planned; browser sessions are Built).

### Roles

| Role           | Can                                                                    |
| -------------- | ---------------------------------------------------------------------- |
| Platform admin | Nodes, enrollment, global settings, all organisations                  |
| Org admin      | users, teams, projects, policies, API keys within the organisation     |
| Engineer       | reserve, view, control, run automation on devices their policies allow |
| Viewer         | view devices, streams (read-only), results                             |

Built today (`auth/principal.ts`): viewer `devices:read`, `streams:view`; engineer adds
`sessions:create`, `devices:control`, `reservations:own`, `keys:manage_own`; org admin adds
`devices:maintain`, `keys:manage`, `members:manage`; platform admin adds `nodes:manage`,
`orgs:manage`, `legacy:access`. Teams, projects and policies are not built yet (IAM-004/005/015).

Authorisation is enforced in the Hub at the API, in `LeaseService` (who may lease which device), in
`StreamRelay` (who may view and control), and in `AutomationService` — never only in the dashboard.

### Multi-tenancy

- Every resource row carries `organization_id`; every query filters by it (Built for the v1 path).
- Devices and Nodes belong to one organisation (Built; assignment by database update until
  XEN-066); shared pools explicitly granted to several (Planned).
- Artifacts are fetched only through short-lived signed URLs scoped to the requester's organisation
  (Planned, with artifacts).
- Tests: a user of organisation A cannot list, view, stream, control, lease, or read the evidence of
  organisation B — at every surface (Built: `isolation-matrix.pg.spec.ts`; evidence comes with
  artifacts).

### Node security

- Outbound-only connections (already true).
- mTLS client certificates per Node, rotation and revocation.
- Strict command allow-list (already true for the protocol); no remote shell.
- Secrets in the OS keychain where available.

### Audit

`audit_events`: actor, organisation, action, resource, result, time, source IP. Covers sign-in, key
changes, leases (manual control especially), reservations, maintenance/quarantine, Node enrollment.
Retained per policy; exportable.

## Threat model

| Threat                                             | Mitigation                                              | Status                       |
| -------------------------------------------------- | ------------------------------------------------------- | ---------------------------- |
| Unauthorized device control                        | roles; lease-gated input; Node re-checks token          | Built                        |
| Stolen Node credential                             | re-enroll the name to revoke; mTLS                      | Partial                      |
| Rogue process on the Node host feeding fake frames | per-launch token on the capture socket                  | Built                        |
| Replay of old commands                             | `seq`, `command_id` dedupe, fencing tokens, deadlines   | Built                        |
| Stale Hub process driving a device                 | fencing tokens checked on the Node                      | Built                        |
| Cross-tenant data access                           | organisation scoping; isolation matrix                  | Built (v1 path)              |
| Password guessing                                  | per-email and per-address limits, growing delays        | Built (one Hub process)      |
| Cross-site requests with the session cookie        | `SameSite=Lax`, CSRF header, Origin check on upgrades   | Built                        |
| Stream exposure                                    | authenticated viewers; signed short-lived stream tokens | Partial                      |
| Malicious test reaching Node internals             | tunnel path allow-list; Appium on localhost             | Partial (sandboxing Planned) |
| Data leakage via recordings                        | retention, redaction, scoped signed URLs                | Planned                      |

## Reporting

Security issues: contact the maintainers privately; do not open a public issue.
