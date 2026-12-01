# ADR-0054: The next identity provider is generic OpenID Connect; SAML waits for a named need

Status: accepted, 2026-12-01. Catalogue: IAM-006 (OIDC), IAM-007 (SAML, stays open). Related:
ADR-0011, ADR-0044 (Entra sign-in, its model reused here), ADR-0052, ADR-0053.

## Context

Single sign-on is built for Microsoft Entra only (ADR-0044). Buyers on Okta, Ping, Auth0,
Keycloak, OneLogin, JumpCloud and Google Workspace cannot use it. Two ways to reach them:

- **SAML 2.0.** Every enterprise IdP speaks it, including Google Workspace (whose custom SAML apps
  can send group membership, at most 75 groups) and ADFS. It needs XML signature verification,
  which has a long record of signature-wrapping and canonicalisation bugs in libraries and in the
  code around them, a second protocol stack beside the OIDC one, metadata and certificate
  rotation handling, and a POST-binding callback (the assertion arrives in a form post, not a
  query string).
- **Generic OpenID Connect.** The code path ADR-0044 already built and tested (authorization code
  with PKCE, `jose` verification, single-use state rows bound to the browser, roles from a claim,
  identities keyed on issuer and subject, the local-password rule, break-glass) with the issuer,
  endpoints and role claim made configurable. Okta, Ping, Auth0, Keycloak, OneLogin and JumpCloud
  can all put a groups or roles claim in the ID token.

What each named IdP can send in an ID token, which decides whether "roles from a claim, deny by
default" admits anyone:

| IdP                          | Role-bearing claim in the ID token                                                                                 | Generic OIDC (expected; not yet tried on a real tenant) |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------- |
| Okta                         | a `groups` claim (filtered) added to the authorization server or app                                               | expected                                                |
| Ping (PingOne, PingFederate) | attribute mapping into a custom claim                                                                              | expected                                                |
| Auth0                        | a namespaced custom claim set by an Action                                                                         | expected                                                |
| Keycloak                     | client role or group mappers                                                                                       | expected                                                |
| Google Workspace             | none: the ID token carries `hd` (hosted domain) but no groups; groups come only from a separate Cloud Identity API | **no**                                                  |
| ADFS                         | claims rules can emit `role` over OIDC, but many ADFS estates expose SAML only                                     | sometimes                                               |

## Decision

**Build generic OpenID Connect next; leave SAML (IAM-007) open**, to be built when a customer
needs Google Workspace or a SAML-only IdP (ADFS without OIDC). Those are the triggers; nothing
else in the catalogue needs it.

Generic OIDC reuses ADR-0044 unchanged except where Entra was assumed:

- **Configuration.** `sso_configs` gains a provider (`entra`, the default and every existing row,
  or `oidc`), the issuer URL and the name of the role claim. For `oidc` the issuer is an `https://`
  URL typed by the admin (a local `http://` one only for development, as for the public URL);
  saving fetches `<issuer>/.well-known/openid-configuration` once, with no redirects, and keeps
  it only if its `issuer` is the configured one **exactly** (trailing slash included) and its
  authorization, token and JWKS endpoints are `https://`. One issuer maps to at most one
  organisation (as one tenant does today).
- **Every fetch is guarded.** Discovery, the token exchange and the signing keys go to addresses an
  admin chose, so each goes through the webhook address guard (ADR-0028: public addresses only,
  the address connected to checked, no redirects), with `XENON_SSO_ALLOW_PRIVATE=1` as the LAN
  opt-in for a Keycloak inside the network, like `XENON_AI_ALLOW_PRIVATE`. The JWKS is fetched by
  the Hub through that guard and handed to `jose` as a local key set, never fetched by `jose`
  itself.
- **Client authentication** at the token endpoint is `client_secret_basic` first, the one method
  RFC 6749 (2.3.1) obliges every server to accept and Okta's and Ping's default.
- **Key rotation.** A token naming a key the Hub does not hold refetches the provider's keys;
  such forced refetches are limited to one a minute per provider, so made-up key ids cannot make
  the Hub hammer it.
- **Token checks.** Signature against the issuer's keys with an allow-list of asymmetric
  algorithms (RS256/384/512, PS256/384/512, ES256/384/512; never `none` or an HMAC, so the client
  secret can never sign a token), `iss` equal to the configured issuer, `aud` containing the
  client id (and `azp` equal to it when several audiences), `nonce`, `exp` and `iat` with the same
  small clock skew as Entra, and a non-empty `sub`.
- **Identity is `(issuer, sub)`**, stored in `user_identities` with the issuer in the column that
  holds the Entra tenant (a URL never collides with a GUID). Email never finds or links a person.
- **Roles** come only from the configured claim (`roles` by default; `groups` for Okta), a string
  or a list of strings, through the stored map; values the map does not name grant nothing, the
  highest mapped role wins, no mapped value is a denial, `platform_admin` is never granted.
- **Everything else is ADR-0044's**: test sign-in before enabling (and changing the issuer, client,
  secret, role map or role claim clears it and turns SSO off), local passwords and break-glass,
  the session maximum and API-key expiry, its rate limiters, `#/sso-denied` reasons, audit names.
  MFA is the IdP's (ADR-0052) and the IP allowlist applies (ADR-0053).
- The sign-in page's button names the provider: "Sign in with Microsoft" for Entra, "Sign in with
  single sign-on" (or the admin's display name for it) for generic OIDC; `/sso/options` carries it.

- **Scopes.** The Hub asks for `openid profile email`. Whether each provider puts its role claim
  into the ID token under those scopes alone is a registration setting there (Okta's groups claim
  on a custom authorization server can be tied to a `groups` scope); none of the providers above
  has been tried against a real tenant yet. If one needs another scope, an "extra scopes" setting
  is the follow-up; until then such a registration admits nobody (deny by default).
- **Client authentication** falls back to `client_secret_post` when the provider refuses Basic
  with 400 or 401 (Auth0's default for web applications), the code being still unspent then.
- The steps to prove a real provider are in `docs/sso-manual-acceptance.md` (section G).

## Alternatives rejected

- **SAML first.** It reaches Google Workspace and ADFS, but brings a second, riskier protocol stack
  for IdPs that mostly speak OIDC already. Revisit on the triggers above.
- **Google over OIDC with a default role for a verified `hd`.** Admitting everyone in a domain at a
  fixed role would be a grant by default, which ADR-0044 refused; calling Google's groups API
  needs Workspace admin consent and another credential. Google waits for SAML.
- **Groups looked up after sign-in (SCIM or directory APIs).** That is IAM-008, a different feature.

## Consequences

- Google Workspace and SAML-only estates still cannot use single sign-on.
- A shared issuer (one used by many customers, such as a multi-tenant IdP whose issuer is not per
  customer) can be configured for one organisation per Hub only.
- An admin-supplied issuer makes the Hub fetch from it; the address guard and the no-redirect rule
  are what keep that from reaching the Hub's own network.
- Removal at the IdP takes effect at the next sign-in, as for Entra; SCIM (IAM-008) is still the fix.
