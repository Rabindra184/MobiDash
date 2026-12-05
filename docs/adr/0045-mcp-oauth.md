# ADR-0045: OAuth 2.1 sign-in for agents on /xenon/mcp

Status: accepted, 2026-11-29 (XEN-185, INT-018)

## Context

`/xenon/mcp` (ADR-0030) took an API key only. An AI coding agent then needs a person to make a key,
paste it into the agent's configuration and remember to revoke it. MCP clients (Claude Code,
Cursor, VS Code and others) sign in by themselves when a server speaks the MCP authorization
profile:

- the server's 401 names its protected-resource metadata (RFC 9728);
- that names an OAuth 2.1 authorization server (RFC 8414);
- the client registers itself (RFC 7591);
- it opens the person's browser for consent and gets tokens with PKCE.

The Xenon plugin built this (`routers/oauth.ts`, `services/oauth/*`), with JWT access tokens, an
in-memory code store and client ID metadata documents. The Hub has several processes behind one
database, already checks opaque credentials on every request (`xk_` keys, browser sessions) and
reads the person's role every time.

## Decision

### Tokens

**Access tokens** are opaque, `xoa_<43 random characters>`:

- stored as SHA-256 in `oauth_access_tokens` and checked on every request, like `xk_` keys;
- they last an hour, never past their grant;
- they are a credential **only** as a Bearer token on `/xenon/mcp`.

Anywhere else (`/xenon/api`, `/wd/hub`, a stream socket), and in `X-Xenon-API-Key` or Basic, an
`xoa_` value is an invalid credential: 401, never the cookie beside it, never open dev mode. The
resolver refuses one offered as a key too, so no path that skips `extractCredential` can turn it
into the bootstrap principal.

**Refresh tokens** are `xor_…`, never a credential anywhere. They rotate on every use:

- the grant's row holds the current token's SHA-256;
- each refresh swaps it in one conditional update and adds a spent row (`rotated_from` = the
  grant) holding the old hash;
- a spent token presented again within the idle window revokes the whole grant (RFC 9700 §4.14.2)
  and is audited as `oauth.refresh_reuse`.

A grant ends 30 days after its last refresh or 90 days after it began
(`XENON_MCP_REFRESH_IDLE_DAYS`, `XENON_MCP_REFRESH_MAX_DAYS`). For a person whose membership is
SSO-managed (ADR-0044), the end is at most the organisation's `apiKeyMaxDays`, as for their keys.

### The principal

A grant is one person's membership in one organisation, lent to one client:

- **The organisation** is that of the dashboard session that consented.
- **The person** must be an active user with a membership there. A platform admin without one
  cannot consent there, and a grant never carries the platform-admin flag.
- **Permissions** are the role ∩ the consented scopes. The role is read again on every use, so a
  demotion is felt at the next call and a removed membership refuses the token.
- **Scopes** offered (`scopes_supported`) are the permission names the MCP tools need:
  `devices:read`, `reservations:own`, `sessions:create`. No admin permission is ever offered: an
  agent asks for every scope listed, and a consent page would otherwise hand an admin's whole role
  to it. Unknown scopes are dropped, no scope at all means every offered one, and a request naming
  only scopes the Hub does not offer is refused (`invalid_scope`). A refresh may narrow the new
  access token's scopes (stored on its row, `oauth_access_tokens.scopes`), never widen them; the
  grant keeps its own, so a later refresh without `scope` gets them all back.
- What a role grants by itself (an org admin sees team-pool devices, ADR-0038) follows the role,
  read now, as it does for that person's keys.
- **No team.** Grants carry no `teamId`. Consent is given in a browser session, never with a key,
  so a team-limited key can never mint a grant.

`via` is `oauth`, with the grant's id (`grantId`). `credentialExpiresAt` is the grant's end, not
the access token's hour.

### What a grant mints and holds

**WebDriver tokens.** `xenon_session_capabilities` mints its `xwd1.` token standing on the grant
(`MintedVia { kind: 'grant' }`, encoded `g:<id>`). On every `/wd/hub` use the grant is resolved
again (live, person active and a member), so revoking it refuses the token at once. The token
lasts a day at most, not the access token's hour, so an Appium session outlives an access-token
refresh. A stream token never stands on a grant.

**Agent leases.** A lease taken through `xenon_acquire_device` under a grant records it
(`sdk_leases.grant_id`). Revoking the grant ends its leases (`grant_revoked`). The SDK lease sweep
(every 10 s) also ends any live lease whose grant no longer stands (revoked, past its limits, or
its person no longer a member): that catches an acquire that raced the revoke and a revoke whose
lease step failed.

**A person who leaves** (membership removed, by an admin or by Entra at sign-in, or the user
disabled) loses:

- every grant in each organisation they no longer belong to (`user_departed`), with those
  grants' leases;
- the heartbeat-free agent leases they took there without a grant, with a key
  (`user_not_active`). An active platform admin keeps those: they act in every organisation,
  member or not.

A role change or a new password keeps the grants: the role is read on every use, and grants, like
keys, are not tied to the password. The hook is `UserService`'s revocation (reasons `membership`,
`status` and `role`: withdrawing the platform-admin flag is a `role` change, after which the
person's key-taken agent leases in organisations they are no member of end) and SSO's
`onMembershipChanged`.

### Flow and storage

All state is in Postgres, so any Hub process answers any step.

- **Clients** (`oauth_clients`) register by RFC 7591 only; there are no client ID metadata
  documents. Every client is public (`token_endpoint_auth_method: none`) and no secret is issued.
  - Redirect URIs: `https` with a host, or plain `http` on `127.0.0.1`, `[::1]` or `localhost`.
    Never a fragment or credentials, and none of the plugin's banned schemes.
  - Custom app schemes (`cursor://…`), which the plugin allowed, are refused: the Hub cannot tell
    which app owns a scheme, and current MCP clients listen on loopback.
  - At authorize the URI asked for passes the same rules, and matches a registered one exactly,
    on loopback with any port (RFC 8252 §7.3) but credentials, path, query and fragment equal.
  - Bounded: 1 to 10 URIs per client; at most 20 registrations an hour from one network (an IPv4
    address, an IPv6 /64; counted in Postgres by a hash of the prefix, never the address); at
    most 2,000 clients. To make room the longest unused go, but never one with a consent request
    waiting or a code still good, one whose grant is live (refreshed within the idle window), or
    one registered in the last 10 minutes; so a flood cannot evict another organisation's client
    mid sign-in. Count, eviction and creation run in one transaction under
    `pg_advisory_xact_lock`, so Hub processes cannot both take the last place. Unused clients are
    forgotten after 30 days (or the refresh idle window, if longer).
  - The name is the client's own claim: NFKC-normalised, control and format characters (bidi
    overrides, zero-width) removed, 100 characters. The consent page says the agent named itself
    and shows the full redirect URI.
- **Authorize** checks the client, the redirect URI, `response_type=code`, an S256 challenge, the
  scopes and `resource` (this Hub's `/xenon/mcp`). It then writes a consent request
  (`oauth_authorizations`, 10 minutes) and sends the browser to `/xenon/#/oauth/consent/<id>`.
  - Only unanswered requests count against the caps: 20 per client, 30 per network, and 20,000
    Hub-wide as a backstop. Filling one network's or client's share blocks only that network or
    client.
  - Whether the request named `redirect_uri` is kept; the token request must then repeat it,
    identical (RFC 6749 §4.1.3).
  - Every error is answered there as JSON, never by a redirect to the agent: before a person has
    consented, the Hub sends a browser only to its own pages (RFC 9700 §4.11.2).
- **Consent** is the dashboard's, signed in with the cookie (with `X-Xenon-CSRF` on the answer).
  - A key is refused (`dashboard_sign_in_required`).
  - The first person to open the request binds it to themselves and their session's
    organisation. Anyone else, another organisation, an answered or expired request and an
    unknown id are the same 404.
  - Allow puts a single-use code (60 seconds, SHA-256 stored) in the agent's redirect URI with
    its `state`, and keeps the request at least as long as the code (housekeeping deletes a
    request only once both its own time and its code's are past). Deny puts `error=access_denied` there. A person whose role grants none of the
    scopes gets `invalid_scope`.
  - The answer is JSON `{ redirectTo }`; the page navigates. A signed-out person signs in on the
    gate first; the id is kept per tab across a Microsoft sign-in, whose callback drops the hash.
- **The code exchange** locks the request's row (`FOR UPDATE`), marks the code used and checks it
  in one transaction:
  - checked: client, expiry, `redirect_uri`, the PKCE verifier, `resource`, and that the person is
    still active, a member and able to grant a scope;
  - any failure uses the code up;
  - a second exchange, even a concurrent one, finds it used and revokes the grant the first one
    made.
- **Revocation (RFC 7009)** with a token of the client revokes its grant. Anything else answers
  the same `200`.

**The routes.** Public, mounted before the guard like `POST /auth/login`:

- `POST /xenon/api/v1/oauth/register`, `GET .../authorize`, `POST .../token` and
  `POST .../revoke`, each limited per network (IPv4 address, IPv6 /64) in the Hub process
  (`SlidingWindowLimiter` with the SDK handlers' own limits: 20 an hour, 100, 50 and 50 per 15
  minutes), on top of the Postgres caps above.
- Register, token and revoke answer any origin (CORS), since they read no cookie.
- Thin handlers of the Hub's own, using the MCP SDK's OAuth error classes. The SDK's handlers
  redirect phase-two authorize errors to the agent and mount `all('/')` routes that the route
  guards cannot read.

Behind the guard:

- `GET|POST /oauth/consent/:id`;
- `GET /oauth/grants`, the caller's own live grants in this organisation;
- `DELETE /oauth/grants/:id`: the caller's own, or any in the organisation with
  `members:manage`; anything else is 404.

**Discovery** is served on the Hub's root:

- `/.well-known/oauth-protected-resource/xenon/mcp` (and the root form, RFC 9728);
- `/.well-known/oauth-authorization-server` (RFC 8414, written by hand: the SDK's builder refuses
  plain-http issuers other than localhost, and labs run `http://lab-mac:4723`).

The origin is `XENON_PUBLIC_URL`'s, else the request's. A 401 from `/xenon/mcp` sends
`WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource/xenon/mcp"`,
with `error="invalid_token"` when a credential was sent.

**HTTPS.** `enforceHttps` (ADR-0044) applies to the OAuth routes like any `/xenon/api` route:
behind a proxy with an https public URL, plain-HTTP `GET` (authorize, discovery) is redirected
and the `POST`s are refused. `/xenon/mcp` stays excluded, as before.

**Audit**, from the service, never the router:

- `oauth.consent`: allow or deny, the client (its id as target, its self-chosen name in detail)
  and the scopes, in the consenting organisation;
- `oauth.grant_revoke`: with the reason;
- `oauth.refresh_reuse`: only when the replay itself revoked the grant, so replaying a spent
  token after the revoke (or racing one) writes nothing more.

A registration is not audited. It is anonymous and belongs to no organisation, so recording it
would let anyone write rows, with a name of their choosing, into some organisation's trail; the
client is first recorded at consent, by the person who lets it in. Registrations are only logged,
by client id.

Never a token, a code, a `state` or a redirect query string.

## Exceptions to the constitution

**Principle 16 (every table carries `organization_id`).**

- `oauth_clients` has none. A client registers by an anonymous request before any organisation
  has consented to it, and may be consented to in several. It holds no organisation's data: a
  name and redirect URIs. It is global for the same reason `users` is. What an organisation lets
  a client do is an `oauth_grants` row, which carries `organization_id`.
- `oauth_authorizations.organization_id` is null until a signed-in person opens the consent page,
  because the authorize request carries no credential. From then on the row is that person's in
  that organisation.

Stateless client ids (signed with the stream-token keys) were considered and rejected:

- an unset `XENON_STREAM_TOKEN_SECRET` would break every client at a restart;
- ten redirect URIs make a long id;
- a global cap and the forgetting of unused clients need rows anyway.

**Principle 17 (no secrets in URLs we build).** The authorization code goes in the agent's redirect
URL that the Hub builds; OAuth has no other channel to a native client. The code is single use,
lasts 60 seconds, is stored hashed, and is worthless without the agent's PKCE verifier, which
never leaves the agent. The WebDriver token in `remoteServerUrl` stays the other exception
(ADR-0030).

## Consequences

- An MCP client signs in to the Hub without a key: it finds the metadata from the 401, registers
  and opens the browser. API keys keep working on `/xenon/mcp` as before.
- Agent sign-ins are listed and revoked on the dashboard (Account, Agent sign-ins). An org admin
  revokes a member's through the API.
- The per-route rate limits are counted in each Hub process (in memory, like sign-in's,
  `docs/spec/security.md` gap 11); the caps on registrations and waiting requests, and everything
  else, are in Postgres, so they hold across processes.
- Housekeeping every 10 minutes deletes expired consent requests and access tokens, spent refresh
  rows past the idle window, and grants past their limits or revoked a day ago.
- Not built:
  - client ID metadata documents (`client_id_metadata_document_supported: false`);
  - custom-scheme redirect URIs;
  - a revoke-all-of-a-user route;
  - a dashboard list of the whole organisation's grants for admins.
- Not verified with a real MCP client in this change; `docs/mcp-oauth-manual-acceptance.md` is the
  check.

## Amendment, 2026-12-05: agents may read run results

`artifacts:read` is now one of the scopes offered (`OAUTH_SCOPES`), so an agent can be given the
results of runs: failures, crashes, logs and screenshots. Both run reports need it, so a grant
made for devices and sessions alone reads no build's results. A new grant that asks for no scope gets
it, since every offered scope is given then. An existing grant keeps the scopes it has until the
agent asks again. An agent never holds more than the person's role: the role is read at every use
and intersected with the consented scopes, so a viewer and an engineer may grant it and nothing
beyond their role follows from it.
