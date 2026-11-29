# ADR-0011: Identity, organisations and roles in the Hub

Status: accepted, 2026-11-21; `?apiKey=` on media paths replaced by signed stream tokens in
ADR-0015

Superseded in part by XEN-070 (2026-11-29): the legacy routes, Socket.io (`/dashboard`, `auth.key`)
and `EventBus` are gone; live dashboard updates come from `/xenon/api/v1/events` (ADR-0040), and
`legacy:access` now guards only unknown `/xenon/api` paths.

## Context

Until now the Hub had one shared secret, `XENON_API_KEY`. Anyone holding it could see and control
every device and claim to be any reservation owner, and `organization_id` columns existed without
being enforced. Every feature still to come (artifacts, executions, recordings, the app library)
has to belong to an organisation and respect roles; adding that after them would mean revisiting
each one. Design: `docs/superpowers/specs/2026-11-21-identity-and-tenancy-design.md` (tasks
XEN-060–063).

## Decision

- **One principal resolver.** Every surface (REST under `/xenon/api`, `/wd/hub`, the stream
  WebSocket, `/dashboard` Socket.io) turns its request into a `Principal` (organisation, actor,
  role, scopes) through `PrincipalResolver` (`packages/hub/src/auth/`). No principal → 401. REST
  authentication is mounted once on the `/xenon/api` prefix, before any lazily imported router, so
  a router that fails to load can never be reachable without it; a route-inventory test walks the
  Express stack to prove it.
- **Organisation scoping in the services.** `LeaseService`, `SessionQueue`, `LeasedSessionService`,
  `DeviceRegistry`, `SessionHistory`, `ReservationManager`, `DeviceAdminService`,
  `AutomationService` and `StreamRelay` take the organisation as a required argument; devices
  inherit their Node's organisation. Another organisation's resource answers **404**, exactly as a
  missing one; a missing permission in your own organisation answers 403. Dashboard sockets join an
  `org:<id>` room; `EventBus` payloads carry `orgId` and webhooks are delivered only to that
  organisation's hooks. `isolation-matrix.pg.spec.ts` checks every route and fails when a new
  `/xenon/api/v1` route has no row.
- **One role table.** Membership roles `viewer`, `engineer`, `org_admin`; platform admin is a flag on
  the user. Permissions live in `auth/principal.ts` and are checked by `requirePermission` at the
  route and again inside services where ownership matters. Sessions are bound to their creator
  (amended during the build): stream control, `/wd/hub` commands and v1 session renew/end refuse a
  caller who did not create the session (403) unless its role is on an allow-list (`org_admin`;
  platform admins and the bootstrap key too) and the caller holds `devices:maintain` within its
  scopes, so a narrowed admin key acts on its own sessions only; one rule in
  `auth/sessionOwnership.ts`.
  Keys may narrow a role, never widen it; a grant (invite, role change, service account, key) can
  never exceed the grantor's own permissions, and acting on a target (member, service account,
  someone else's key) is refused when the target holds more than the caller. Reservations and
  `xenon:reservedBy` are bound to the caller's actor, never to a name taken from the request.
- **Hashed API keys.** `xk_<prefix>_<secret>` with a 32-byte random secret, owned by a user or a
  service account of one organisation; stored as SHA-256 of the whole key (a slow hash adds nothing
  for 256 bits of entropy), looked up by prefix, compared in constant time, shown once, optionally
  expiring, revocable.
- **Password sign-in with cookie sessions** for people (local accounts; OIDC later on the same
  `users` rows): scrypt from `node:crypto` with parameters stored in the hash, ≥ 12 characters and
  no common passwords, one failure message for unknown email and wrong password. The `xenon_session`
  cookie is random, stored hashed, `HttpOnly`, `SameSite=Lax`, idle 12 h / absolute 7 days, checked
  against the database on every request so revocation is immediate. Invites (7 days) and resets
  (1 hour) are single-use links an admin passes on; no email is sent. Accepting an invite always
  needs the account's password: it sets it for a new account and proves ownership of an existing one.
- **Cookie and proxy rules (amended during the build).** The cookie uses `Path=/`, because
  Socket.io (`/socket.io`) and `/wd/hub` sit outside `/xenon`. `Secure` follows the connection: set
  when the request is HTTPS (TLS, or `X-Forwarded-Proto: https` when `XENON_TRUST_PROXY` is on);
  plain HTTP on a LAN can still sign in, with a one-time warning, since API keys travel the same way
  there. `X-Forwarded-For/-Proto/-Host` are believed only with `XENON_TRUST_PROXY`. Cookie
  `POST/PUT/PATCH/DELETE` need `X-Xenon-CSRF`; cookie WebSocket and Socket.io upgrades need an
  allowed `Origin`; API keys are exempt from both. One credential per request, one precedence on
  every surface: an explicit credential (Socket.io `auth.key`, key header, Bearer, Basic password,
  `?apiKey=` on the media paths that cannot send headers) wins over the cookie, and a failing one
  is 401 without trying the cookie. `?apiKey=` is ignored on every other route. One-time tokens are inspected by
  `POST /auth/token`, never in a URL path, and auth routes log route patterns only.
- **Rate limiting in the Hub process.** Per email (from the 5th failure) and per client address
  (from the 20th) the delay doubles from 1 s to 15 min; the map is bounded, blocked entries are never
  evicted, and when it is full of blocked entries untracked keys share one overflow bucket rather
  than going unthrottled. Accept-invite's password check shares the sign-in limiter. One Hub today,
  so memory is enough.
- **Revocation closes connections.** Changing a password, role, membership or status revokes the
  user's sessions and closes their sockets and streams (a password change keeps the current session
  and the user's API-key connections). Streams also re-check their principal periodically.
- **Legacy guard.** Instance-wide legacy routes under `/xenon/api` need `legacy:access`, held only by
  platform admins and the bootstrap key, until XEN-070 retires them. The guard is one middleware with
  an explicit exemption list (v1, reservations, device administration, which are scoped), so a
  route added later is restricted by default.
- **Upgrade without configuration.** The migration creates `org_default` and moves every row into
  it. `XENON_API_KEY`, when set, is the bootstrap principal (platform admin of the default
  organisation), so existing scripts, CI and dashboards keep working; the CLI (`xenon-hub admin
create-key | create-user | reset-link`) mints the first real credentials so it can be unset, with
  `NODE_ENV=production` set (the Hub image sets it). Outside production a Hub with no
  `XENON_API_KEY` is open to anonymous callers, as the bootstrap principal, only until a usable
  admin key or admin user exists; then it refuses them for the life of the process. The bootstrap
  key may name any `xenon:reservedBy` owner, as before, so single-key CI keeps its reservations.

## Alternatives rejected

- **Postgres row-level security.** A strong backstop, but per-request settings fight Prisma's
  connection pooling, the raw SQL in `LeaseService` would need care, and failures show up as empty
  results instead of errors. Worth adding later as defence in depth on top of service scoping.
- **A schema or database per organisation.** The strongest isolation, but devices, Nodes and the
  queue are shared infrastructure of one Hub; shared pools and platform-admin views become hard.
  Customers who need it get a dedicated deployment.
- **Keys only, no sign-in.** Keeps the Hub simpler, but leaves a long-lived secret in every
  browser's `localStorage` and in viewer URLs, and gives no way to revoke a person without rotating
  what they share. Local accounts with cookie sessions now; OIDC later on the same tables.
- **Cookie `Path=/xenon` and `Secure` only off localhost.** The path kept the cookie away from
  Socket.io and `/wd/hub`, and the Secure rule locked out plain-HTTP lab installs that already send
  API keys in the clear.

## Consequences

- New tables and routes must take the organisation from the principal and add a row to the
  isolation matrix; the matrix's guard makes forgetting a test failure.
- Rate limiting and revocation of live sockets assume one Hub process. Hub HA (XEN-072) needs a
  shared limiter, and admin CLI changes cannot close the running Hub's sockets today.
- Nodes enrolled with the global token join the default organisation; moving one is a database
  update until per-organisation enrollment (XEN-066).
- Key-mode viewers still pass the key in the stream URL (and the MJPEG/video media URLs) until
  signed stream tokens (XEN-065); nowhere else accepts a query key.
- An engineer can no longer drive, renew or end a colleague's session; a team that shares runs needs
  an org admin (or the run's own key) to stop them. Sessions recorded without a creator can only be
  acted on by org admins.
- A browser that sends a stored key and a cookie is answered as the key; a stale stored key gets 401
  even beside a valid cookie (the dashboard then returns to the sign-in form).
