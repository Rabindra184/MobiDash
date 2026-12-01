# ADR-0052: Two-step sign-in for local passwords (TOTP and recovery codes)

Status: accepted, 2026-12-01. Catalogue: IAM-009 (MFA enforcement). Related: ADR-0011 (identity),
ADR-0014 (audit), ADR-0043 (sealed secrets), ADR-0044 (Entra sign-in, break-glass), ADR-0045 (agent
OAuth), `docs/spec/security.md` gap 14.

## Context

Local password accounts (ADR-0011) are what every Hub has, and what an SSO organisation keeps for
its break-glass admins (ADR-0044). Enterprise buyers ask for a second factor on them, and for a way
to require one. Entra users get MFA from Entra Conditional Access; the Hub never sees it.

## Decision

### The factor: TOTP, with recovery codes

- RFC 6238 TOTP (HMAC-SHA1, 6 digits, 30-second steps), what every authenticator app reads from an
  `otpauth://` URI. Implemented over Node's crypto (`packages/hub/src/auth/totp.ts`, checked against
  the RFC's vectors), no new dependency. A code is accepted one step either side of now, compared in
  constant time, and only for a step newer than the last accepted one (`user_mfa.last_used_step`,
  a conditional update), so each code is good once.
- **One factor per person.** Users are global (ADR-0011), so `user_mfa`, `user_recovery_codes` and
  `mfa_challenges` hang off the user, not an organisation (the one exception to "new tables carry
  `organization_id`", as for `users` itself). The secret is sealed with `XENON_SECRETS_KEY`
  (ADR-0043's AES-GCM), with `user:<id>` as associated data so a row copied onto another user does
  not open. Never returned after enrollment, never logged or audited.
- **Ten recovery codes**, 80 random bits each (`XXXX-XXXX-XXXX-XXXX`, case and dashes ignored),
  stored as SHA-256, single use, shown once at enrollment or regeneration.
- Enrollment is two steps: a new secret (not in force), then the first code confirms it. Only then
  does the factor count.
- WebAuthn/passkeys were left for later: they need a registered origin (one public URL, which many
  installations lack) and a larger client; TOTP covers the requirement everywhere.

### Sign-in: a challenge, never a half-session

A right password (or an accepted invitation, which signs in too) is followed by a second step when
the person has a confirmed factor (`verify`), or when an organisation the sign-in may land in
requires one and they have none (`enroll`). The answer is then `{ mfa: { challenge, kind,
expiresAt } }` with **no cookie and no `user_sessions` row**. The challenge is a random token whose
hash is a `mfa_challenges` row: single use, five minutes, at most five codes (each attempt is a
conditional `UPDATE … attempts = attempts + 1 … attempts < 5`).

- `POST /auth/login/mfa {challenge, code | recoveryCode}` finishes it. Before the session is made
  the account is checked again: still active, password not changed since the challenge was issued,
  and an organisation still open to a password (the local-password rule of ADR-0044). Break-glass
  sign-ins are audited at this point, as before.
- `POST /auth/login/mfa/enroll {challenge}` gives an `enroll` challenge its secret (made once, kept
  sealed on the challenge, the same on every ask). The confirming code goes to `/login/mfa`, which
  turns the factor on and answers the session with the ten recovery codes.
- Both routes are public, like `/login`: the challenge is the credential.
- Asking for a second factor whenever **any** organisation the person could sign in to requires it
  (not only the first) keeps the rule simple and stops a session landing in one organisation and
  switching into another without it.

### The organisation's rule

`org_security_settings` (one row per organisation, the home of the IP allowlist too, ADR-0053):
`mfaRequired`. `GET|PUT /xenon/api/v1/security/settings`, new permission `security:manage` (org
admins). When it is on:

- every local password sign-in into the organisation passes a second factor, **break-glass members
  included** (a break-glass password is the account most worth protecting); a person without one
  enrolls at sign-in, so turning the rule on locks nobody out;
- turning it on ends, in the same transaction, the organisation's live password sessions that passed
  no second factor; SSO sessions stay;
- a password session that passed none cannot switch into the organisation (`selectOrganization`);
- it cannot be turned on without `XENON_SECRETS_KEY` (503), nor from the caller's own browser
  session unless that session passed a second factor itself (409 `enroll_first`: an admin turns it
  on for themselves first). An API key may turn it on.

Sessions now record how they were made (`user_sessions.method`, `mfa_verified_at`). Sessions made
before this change have no method: they count as password sessions without a second factor unless
their user has an identity row in that organisation (the old rule of `sso/localPasswords.ts`).

### What does not use it

- **SSO sign-ins** (ADR-0044): the identity provider's MFA (Entra Conditional Access) applies; the
  Hub neither asks again nor records it. An organisation that requires MFA should require it in
  Entra too.
- **API keys, service accounts, the bootstrap key** are machine credentials with their own controls
  (scopes, expiry, revocation, the IP allowlist of ADR-0053). A key is minted from a session, so in
  an organisation that requires MFA a person mints keys only after passing it; a key minted before
  the rule stays valid until revoked or expired.
- **Agent OAuth grants** (ADR-0045) are consented on the dashboard with the cookie, so the person
  passed MFA (where required) before consenting; the grant does not ask again.
- **Stream and WebDriver tokens** stand on what minted them and inherit it.

### Managing a factor

The caller's own, from their own **browser session only** (never a key, an agent or a token, which
would let a stolen key remove a factor): `GET /auth/mfa`, `POST /auth/mfa/enroll` (needs the
password, so a stolen session cookie cannot install an attacker's authenticator and lock the owner
out), `/mfa/confirm`
(the session then counts as verified), `/mfa/recovery-codes` (needs a current code), `/mfa/disable`
(needs the password and a code; 409 `mfa_required` while an organisation of theirs requires it).

A lost phone: `DELETE /xenon/api/v1/members/:userId/mfa` (`members:manage`) under the reset link's
rule: a platform admin may reset anyone; an org admin only a member whose every membership is in
their organisation and who is not a platform admin, never someone who holds more than the caller.
The person's browser sign-ins end (keys keep working). When no admin can sign in:
`xenon-hub admin reset-mfa --email <e>`.

### Limits

Each challenge allows five codes. Wrong codes are also counted per person (`mfa:<userId>`) in a
`LoginRateLimiter` of their own (doubling delays from the 5th failure, up to 15 minutes), shared by
the sign-in step and the in-session checks; a right password does not reset it (the password's
success clears only the password limiter). In-process, like the other limiters: one Hub only.

### Audit

`auth.mfa.enroll`, `auth.mfa.disable`, `auth.mfa.recovery_codes`, `auth.mfa.recovery_code_used`
(in each of the user's organisations), `member.mfa_reset`, `security.update`, and `auth.sign_in`
failures with reason `wrong second factor`; a successful sign-in's `auth.sign_in` carries
`detail.mfa` (`totp` or `recovery_code`). Never a secret, a code or a challenge.

## Alternatives rejected

- **A restricted session before the second factor.** Every surface would have to know about it;
  a row in `user_sessions` that is not a session is a bug waiting to happen.
- **Per-organisation factors.** One person, one phone: a factor per organisation would ask the same
  person to enroll once per tenant and would not make anything safer.
- **SMS or email codes.** Phishable and dependent on delivery the Hub does not control; email would
  make the inbox the only factor.
- **A TOTP library.** The algorithm is a dozen lines over `crypto`; the RFC vectors pin it.

## Consequences

- Turning the rule on signs out the organisation's password users who had not passed a second
  factor; they enroll at their next sign-in.
- A person who loses their phone and their recovery codes needs an admin (or the CLI).
- Losing `XENON_SECRETS_KEY` makes every factor unreadable: sign-ins that need one answer 503 until
  the key is back, or `admin reset-mfa` removes the factors. Rotate it as ADR-0043 says (new key
  first, old one kept).
- A sign-in racing the rule being turned on can keep one session that the rule would have refused
  (as with ADR-0044's local-password rule).
- The second-factor limiter is in-process: several Hubs each allow their own count.
