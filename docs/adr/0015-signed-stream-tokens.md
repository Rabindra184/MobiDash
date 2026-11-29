# ADR-0015: Signed short-lived stream tokens

Status: accepted, 2026-11-22

Superseded in part by XEN-070 (2026-11-29): the legacy `control` and `video` targets and their media
routes are removed; `screen` is the only target, and minting another is 400.

## Context

A browser cannot put a header on what it loads by itself: a WebSocket, an `<img>`, a `<video>`.
ADR-0011 left one hole for that: `?apiKey=` was accepted on `GET` of three media paths (the stream
viewer WebSocket `/xenon/api/v1/devices/:udid/screen`, the legacy MJPEG stream
`/xenon/api/control/:udid/stream`, the legacy session recording
`/xenon/api/dashboard/session/:id/video`). A dashboard signed in with a key put that key, a
long-lived credential with every permission of its owner, into URLs that end up in proxy logs,
browser history and `Referer` headers (security gap 2). Nobody could share a view of a device
without sharing a credential (STR-015). Task XEN-065.

A browser signed in with the session cookie needs none of this: the cookie authenticates the
upgrade and the media requests, and stays as it is.

## Decision

### Format

`xst1.<payload>.<signature>`: the payload is base64url JSON, the signature base64url
HMAC-SHA256 over `xst1.<payload>` with the key named in the payload. The claims:

| Claim        | Meaning                                                                                                      |
| ------------ | ------------------------------------------------------------------------------------------------------------ |
| `kid`        | which signing key (first 8 hex characters of the SHA-256 of the secret)                                      |
| `org`        | the minting principal's organisation                                                                         |
| `act`        | the minting actor (`{t: user \| service_account \| bootstrap, id}`)                                          |
| `via`        | what the token stands on: `k:<keyId>`, `s:<sessionId>`, `u` (the user), `b` (bootstrap), `o` (open dev mode) |
| `tgt`        | `screen` (one v1 device: `dev` device id and `udid`), `control` (`udid`), `video` (`ses` session id)         |
| `use`        | `own` (the minter's own viewer) or `share` (a link for someone else)                                         |
| `iat`, `exp` | milliseconds since the epoch                                                                                 |
| `jti`        | 128 random bits, so two tokens are never equal                                                               |

There is no scope claim to trust: a token grants **view only**, always. The principal it resolves
to holds `streams:view` and nothing else (plus `legacy:access` for the two legacy targets, see
below), so every permission check downstream refuses the rest. The stream relay also ignores
`?session=` for a token viewer, so a token can never become input even if it named the minter's
own leased session. Tokens are signed, not encrypted: the claims (organisation id, actor id,
device udid) are readable by whoever holds the token. They are ids, not secrets.

### Where a token counts

`?token=` is read on `GET` of the three media paths and nowhere else, and only when it names that
exact path: a `screen` token for `/v1/devices/<its udid>/screen`, and the relay then opens the
device by the token's device id in the token's organisation (the same udid may be another device
on another host); a `control` token for `/control/<its udid>/stream`; a `video` token for
`/dashboard/session/<its session>/video`. A token presented anywhere else is not a credential at
all (401). A header credential beside it still wins, as every explicit credential does (ADR-0011).

The two legacy targets are instance-wide routes behind `legacy:access`. A token for one carries
`legacy:access` only when its minter holds it (platform admins and the bootstrap key), and since
the token is accepted on its one `GET` path only, that grant reaches nothing else. Legacy targets
take own tokens only, never share links.

### `?apiKey=` is removed

Every client that cannot send a header is a browser element, and the dashboard now mints tokens
for those; every other client can send `X-Xenon-API-Key` or `Authorization`. So `?apiKey=` is no
longer a credential anywhere, with no deprecation period: keeping it would keep the leak this ADR
exists to close. A request that sends only `?apiKey=` gets 401.

### Minting

`POST /xenon/api/v1/stream-tokens` with `{target: 'screen', udid}`, `{target: 'control', udid}` or
`{target: 'video', sessionId}`, and `share: true` for a link. It needs `streams:view`; a share link
also needs the new `streams:share` (engineer and up; viewers watch, they do not hand out access);
a legacy target needs `legacy:access`. A `screen` device is looked up in the caller's organisation:
another organisation's device answers 404 like a missing one. The token is returned once in the
body, never in a URL the Hub builds except the share link, and never logged.

### Lifetimes

- **Own token: 60 seconds to open, once.** The dashboard mints one right before it opens a viewer
  and throws it away. Expiry is checked when the connection opens, and the token is spent then: a
  second open with it is refused (401), so a token that leaks from a URL into a log or history is
  worth nothing. The Hub remembers spent tokens by `jti` in memory until their `exp` (at most a
  minute's worth; a restart forgets them, which bounds a replay to the same minute, and only on
  another Hub process). An open viewer is then re-checked every 2 s like any other (below), without
  expiry and without spending anything, so a stream does not drop after a minute. An MJPEG `<img>`
  or a `<video>` is one long request, checked when it starts, as with keys before.
- **Share link: 1 hour by default, 1 minute to 24 hours.** Expiry is enforced while the viewer is
  open: it closes (4401) within one re-check of `exp`. The link is
  `<XENON_PUBLIC_URL or relative>/xenon/#/watch/<token>`; the fragment never reaches a server, so
  the token appears only in the WebSocket URL the watch page opens, and only for as long as the
  link lives. A share link opens any number of viewers: it is meant to be sent around and reloaded.
- **Never longer than the minting credential.** A token minted with an API key that expires, or with
  a browser session (absolute expiry 7 days), expires no later than that credential, less a second.
  A share link of a signed-in person stands on the person, not the session, so it is not cut to the
  session.

### Revocation

A token is never valid on its signature alone. Every use (opening, and each 2 s re-check of an open
viewer) resolves what it stands on again, and refuses the token when that no longer resolves, has
changed organisation or actor, or no longer holds `streams:view` (and `streams:share` for a link,
`legacy:access` for a legacy target):

- `k:<keyId>` (minted with an API key, own or share): the key must still verify by id: not
  revoked, not expired, its owner active. Revoking the key ends every token and link minted with it.
- `s:<sessionId>` (own token minted by a signed-in browser; the dashboard does not need one, its
  cookie authenticates media requests): the session must still be live (re-checks do not count
  as use).
- `u` (share link minted by a signed-in person): the user must be active and still a member of the
  organisation (or a platform admin), and must not have changed their password since the link was
  minted. Signing out does not end a link; a password change, removal, demotion below
  `streams:share` or disabling does.
- `b` (bootstrap key): valid while this Hub has `XENON_API_KEY` set.
- `o` (open dev mode): valid only while open dev mode lasts; it ends when the first admin exists.

There is no per-token revocation list (only the spent-own-token ledger above): tokens are otherwise
stateless and short-lived, and ending what a link
stands on ends it. Removing a signing key ends every token signed with it at once, the lever for
"revoke all links".

### Signing keys

`XENON_STREAM_TOKEN_SECRET`: one secret, or several separated by commas, each at least 32
characters. The first signs; all of them verify. To rotate, put the new secret first, keep the old
one until the longest share link signed with it has expired (24 hours), then remove it. A shorter
secret refuses to start the Hub. Without the variable the Hub makes a random secret at start: own
tokens are unaffected, but **every share link dies when the Hub restarts**, and two Hubs would not
accept each other's tokens (they do not share other in-process state either, `security.md` gap 11).

### Control in key mode

A viewer opened with a token is view-only. A dashboard signed in with a key that takes control of a
device sends `{"type": "auth", "key": "<its key>"}` as a message on the open viewer socket, never in
the URL. The relay resolves that key, requires it to be the token's own organisation and actor, and
from then on re-checks the key instead of the token, so control follows the normal rules (lease,
creator, `devices:control`). It is refused (4401) on a share-link viewer and when the key does not
resolve; the message is never logged.

## Consequences

- No API key appears in any URL the dashboard builds; security gap 2 is closed. Cookie sign-in is
  unchanged.
- A person can hand anyone a view-only, time-limited link to one device, with no account, and it
  stops at expiry or when the minter loses access.
- Non-browser media clients that used `?apiKey=` must send a header instead.
- Share links do not survive a restart unless `XENON_STREAM_TOKEN_SECRET` is set.
- No list of a user's live share links, and no way to end one link without ending what it stands
  on or rotating the key (a future `stream_shares` table could add both).

## Prior art: the original Xenon plugin

The plugin (`xenon/src/services/token/`) already had stream and download tickets. What was taken
and what changed:

- **Taken: single use.** `StreamTicketService` plus `singleUseLedger.ts`: 60-second tickets spent on
  first redemption, the spent `jti`s remembered until the token could no longer verify. Own tokens
  work the same way here; share links are deliberately reusable, which the plugin had no notion of.
- **Taken: nothing outlives its minting credential** (`mintedLifetime.ts`). Applied to the token's
  expiry at mint, and re-checked on every use besides.
- **Taken: bound to one phone by udid and host.** The plugin signed the host beside the udid; here the
  token names the device by its unique id, which is the same binding (`Device` is keyed by udid and
  host).
- **Changed: HMAC-SHA256 instead of RS256 JWTs** (`JwtKeyService`). Only the Hub mints and verifies,
  so a public key buys nothing, and a symmetric key with a rotation list is simpler to configure. The
  `xst1.` prefix versions the format the way the JWT `aud` and `alg` headers did.
- **Changed: who the token stands for is resolved again on every use**, instead of carried as claims
  (`actorId`, `isAdmin`, `apiKeyId`) captured at mint. Under ADR-0011 a principal is an organisation,
  actor, role and scopes that can change at any time; re-resolving the key, session or membership
  makes revocation and demotion take effect within one re-check, and keeps the organisation boundary
  in one place.
- **Changed: the target is part of the token and of the path it is accepted on** (`tgt` plus the
  `STREAM_TOKEN_PATHS` binding), where the plugin used one audience for every stream socket.

## Alternatives considered

- **Keep `?apiKey=` behind a flag for a release.** The only callers were browser elements, all of
  them ours, so a flag would only keep the leak alive.
- **Database-backed tokens.** A table gives per-token revocation and a list of links, at the cost of
  a write per viewer open and a migration. Stateless tokens plus re-resolving the minter cover
  revocation for now.
- **Key in `Sec-WebSocket-Protocol`.** Keeps it out of URLs for the WebSocket only; `<img>` and
  `<video>` still could not use it, and it is still the long-lived key.
- **Tokens that also carry control.** Rejected: a URL should never be able to drive a device.
