# ADR-0053: Per-organisation IP allowlists

Status: accepted, 2026-12-01. Catalogue: IAM-014 (IP allowlisting). Related: ADR-0011 (identity),
ADR-0015 (stream tokens), ADR-0030 (WebDriver tokens), ADR-0044 (trust proxy, HTTPS), ADR-0045
(agent OAuth), ADR-0052 (two-step sign-in).

## Context

Enterprise buyers want their organisation's credentials to work only from their own networks
(offices, VPN egress, CI runners), so that a leaked key or a stolen cookie is useless elsewhere.

## Decision

### One check, where a principal is resolved

`org_security_settings` gains `ip_allowlist_enabled` and `ip_allowlist` (`[{ cidr, label? }]`, at
most 100, IPv4 and IPv6, host bits zero, normalised). While it is on, **every principal of the
organisation** is refused unless the client address is in the list. The check is in
`PrincipalResolver.resolveOutcome`, after the credential resolved to a principal, so it covers every
surface the same way: cookie sessions, API keys (header, Bearer, Basic), `/wd/hub` and its WebDriver
tokens, `/xenon/mcp` and agents' OAuth access tokens, stream tokens and share links (a share link
opens only from an allowed network), the stream viewer, live device logs, network tunnels and the
live events stream. Matching is Node's `net.BlockList`.

- **The address travels with the credential.** `extractCredential` stamps the client address on
  the credential it reads, so a live connection's periodic re-check judges the address it opened
  from: a list change ends it at that re-check (the stream viewer and tunnels within seconds, the
  events stream within 10 s). A credential without an address is refused by an organisation with a
  list: a call site that forgot it fails closed.
- **The client address** is Express's `req.ip` (XENON_TRUST_PROXY: one proxy hop, the right-most
  `X-Forwarded-For` entry, never the left-most the client controls). WebSocket upgrades never pass
  through Express, so the server stamps the same value on each upgrade request before any channel
  sees it (`addressForUpgrade`, tested to agree with `req.ip`). IPv4-mapped IPv6 addresses are
  compared as IPv4.
- **A refusal is 403 `ip_not_allowed`**, never 401: a browser treats 401 as signed out and would
  loop to the sign-in page. `/wd/hub` answers a WebDriver 403, `/xenon/mcp` a plain 403 (no OAuth
  challenge: signing in again would not help). Refusals are audited `auth.ip_denied`, throttled per
  organisation, address and surface.
- Lists are cached per organisation for 10 s; a save in this Hub forgets its copy at once, other
  Hubs within the cache time.

### No session lands where it cannot be used

A session in an organisation that refuses its address could make no request at all, the switch
back included. So password sign-in, the second step of ADR-0052 and accepting an invitation leave
such organisations out of where the session may land (403 `ip_not_allowed` when none is left; the
password was right, so saying why leaks nothing); the SSO callback denies with
`#/sso-denied?reason=ip_not_allowed`; and `POST /session/organization` refuses to switch into one
(asked only for an organisation the caller belongs to, so the answer reveals nothing of others).

### Who is exempt, and how nobody is locked out

- **No person is exempt**: not break-glass members, not org admins, not platform admins acting in
  the organisation. Any exempt credential would be a way round the control, and break-glass is
  about the identity provider failing, not about the network.
- **The bootstrap key (`XENON_API_KEY`) is exempt**: it is the operator's own secret, held where
  the Hub runs, and the recovery path. Tokens minted from it (stream, WebDriver) are not.
- Saving a list that is on and **does not hold the caller's own address** is refused (409
  `would_lock_out`), and so is turning on an empty list (400). The bootstrap key may save anything.
- **Recovery** when every admin is outside the list: `xenon-hub admin ip-allowlist-off --org <id>`
  (keeps the entries, audited), or the bootstrap key.
- `GET /security/settings` answers `yourAddress`, the address the Hub sees for the caller: behind a
  proxy the Hub does not trust, every caller appears as the proxy, and the admin sees it before
  saving.

### Not covered

- **Node channels** (`/ws/nodes*`): Nodes are not an organisation's principals; they have their own
  credential and mutual TLS (ADR-0016).
- **Public routes** with no principal yet (sign-in, one-time links, SSO start, OAuth register,
  authorize and token, health): the list applies once a credential resolves.

### Routes and audit

`GET|PUT /xenon/api/v1/security/settings` (`security:manage`, shared with ADR-0052): `ipAllowlistEnabled`,
`ipAllowlist`. Changes are audited `security.update` (whether it is on, how many entries).

## Alternatives rejected

- **Express middleware only.** WebSocket upgrades and live connections' re-checks never pass
  through it.
- **Exempting break-glass or platform admins.** Each exemption is a credential that works from
  anywhere, which is what the list exists to stop.
- **A list per key.** Finer, but most buyers ask for one list per organisation; per-key lists can
  come later on the same check.

## Consequences

- An organisation behind a proxy the Hub does not trust (XENON_TRUST_PROXY off) sees every request
  as the proxy's: its list must then hold the proxy, which allows everyone behind it.
- Changing a list ends live connections from addresses it no longer holds at their next re-check,
  not at once.
- The cache lets another Hub honour an old list for up to 10 s.
- Share links and stream tokens open only from allowed networks: a link sent to someone outside
  them shows nothing.
