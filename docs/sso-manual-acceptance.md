# SSO manual acceptance (Microsoft Entra)

**Status: not run.** Nothing below has been exercised against a real Entra tenant. The automated
suites use a fake identity provider (`packages/hub/test/support/FakeEntra.ts`) and a real Postgres,
which cannot show how Entra itself behaves (consent screens, claim contents, Conditional Access,
secret expiry, clock skew). A person must run this once against a staging Hub and tenant before
Entra sign-in is relied on, and record the result here or in the pull request. ADR-0044 describes
what is being checked; `docs/deployment-enterprise-mac-mini.md` Section 8.1 describes the setup.

Fill in the result column with Pass, Fail or N/A, plus what you saw. A failure is a bug or a doc
error: do not mark Pass on a guess.

## Run details

| Item                                                             | Value |
| ---------------------------------------------------------------- | ----- |
| Date and person                                                  |       |
| Hub version (commit or image tag)                                |       |
| `XENON_PUBLIC_URL` (must be `https://`)                          |       |
| `XENON_TRUST_PROXY` set, proxy sends `X-Forwarded-Proto`         |       |
| `XENON_SECRETS_KEY` set                                          |       |
| Entra tenant (a test tenant, not production)                     |       |
| Xenon organisation slug                                          |       |
| Test accounts: admin, viewer, no role, removed role, break-glass |       |

## A. Setup

| #   | Step                                                                                                                                                                              | Result / notes |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| A1  | Create a single-tenant app registration with a **Web** redirect URI `https://<host>/xenon/api/v1/auth/sso/callback` and one client secret.                                        |                |
| A2  | Create three App Roles with values `Xenon.Admin`, `Xenon.Engineer`, `Xenon.Viewer`; assign yourself Admin, a second person Viewer, and leave a third person with no role.         |                |
| A3  | On the dashboard (Single sign-on), enter tenant ID, client ID and secret, then **Save**. The secret is not shown again (only its last four characters).                           |                |
| A4  | Save with a `common` or `organizations` tenant, or a non-GUID: refused.                                                                                                           |                |
| A5  | **Test sign-in** as yourself: Entra signs you in and the Hub shows role `org_admin`, "Address for a new account: Found", and claim names only (no values). No session is created. |                |
| A5a | Test with an account whose address a local account holds, or a token with no address: the page says "did not pass" (Taken / Missing) and Enable stays refused.                    |                |
| A6  | **Enable** before any test: refused (409 not tested). After A5: enabled.                                                                                                          |                |
| A7  | Change the client secret and save: the test is cleared and SSO turns off; run the test and enable again.                                                                          |                |

## B. Sign-in and roles

| #   | Step                                                                                                                                                                                               | Result / notes |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| B1  | Open `https://<host>/xenon/?org=<slug>` in a private window: "Sign in with Microsoft" is offered; sign in as the Admin and land on the dashboard as org admin.                                     |                |
| B2  | Sign in as the Viewer: viewer role, no admin pages, writes refused.                                                                                                                                |                |
| B3  | Sign in as the person with no App Role: refused with the access-denied page; no user appears in the member list; an `auth.sso.denied` audit record exists with a reason and no token content.      |                |
| B4  | The session cookie `xenon_session` is `Secure`, `HttpOnly`, `SameSite=Lax`, and the session ends no later than the configured maximum (default 8 hours).                                           |                |
| B5  | Several roles assigned to one person: the highest wins.                                                                                                                                            |                |
| B6  | A local account's email blocks first sign-in (`email_taken`), nothing attached; after `xenon-hub admin set-email` on it, sign-in works (and a reset link sent to the old address no longer works). |                |
| B7  | Start a sign-in, cancel at Entra: a "cancelled" page, no session, no lockout of other addresses.                                                                                                   |                |

## C. Role removal

| #   | Step                                                                                                                                                                         | Result / notes |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| C1  | Sign in as the Viewer and keep that browser open. In Entra remove the Viewer's role.                                                                                         |                |
| C2  | Before they sign in again: the Viewer's live session still works (this is the stated limit), and their API keys still work.                                                  |                |
| C3  | The Viewer signs in again: denied. Their sessions in the organisation are revoked (the open browser is signed out at its next request) and the member is gone from the list. |                |
| C4  | Remove a member with `DELETE /xenon/api/v1/members/<userId>`: their sessions end and their keys stop at once.                                                                |                |

## D. Local passwords and break-glass

| #   | Step                                                                                                                                                                   | Result / notes |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| D1  | With "Allow local passwords" off and no break-glass admin: save or enable is refused (409 `no_break_glass`).                                                           |                |
| D2  | Flag a local org admin (with a password) as break-glass, then turn local passwords off: accepted. People who are not break-glass have their password sessions revoked. |                |
| D3  | Password sign-in as a non-break-glass local user: refused with the same message as a wrong password; forgot-password and reset links also refused.                     |                |
| D4  | The break-glass admin signs in with a password: allowed; an `auth.sso.break_glass_login` audit record exists.                                                          |                |
| D5  | Invite an address into the organisation: refused 409 `sso_only`, nothing created.                                                                                      |                |
| D6  | Try to demote, delete or unflag the last break-glass admin: refused.                                                                                                   |                |
| D7  | An API key, a service-account key and the CLI still work while local passwords are off.                                                                                |                |
| D8  | A local break-glass admin whose email matches an Entra account is refused by SSO (`email_taken`, no link flow) and signs in with the password instead.                 |                |

## E. HTTPS and the proxy

| #   | Step                                                                                                                                                                                                      | Result / notes |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| E1  | `curl -i http://<host>/xenon/` (through the proxy's plain-HTTP listener, if any): 308 to `https://<host>/xenon/`.                                                                                         |                |
| E2  | `curl -i -X POST http://<host>/xenon/api/v1/auth/login`: 403 `https_required`, credentials never processed.                                                                                               |                |
| E3  | An HTTPS response carries one `Strict-Transport-Security` header, except on `/xenon/health*`, `/wd/hub`, `/xenon/mcp` and `/ws/nodes*`; a plain-HTTP one carries none.                                    |                |
| E4  | With `XENON_PUBLIC_URL` unset or `http://` (a non-local host), saving or enabling SSO is refused and `/sso/start` redirects to the "unavailable" page.                                                    |                |
| E5  | Stop the proxy sending `X-Forwarded-Proto` and restart the Hub (staging only): no loop, one log warning, `lab/health` `proxy`; restore, restart.                                                          |                |
| E6  | Health checks (`/xenon/health`) answer on plain HTTP; a plain-HTTP WebSocket upgrade to the device screen (`/xenon/api/v1/devices/<udid>/screen`) is not redirected (known limit: block it at the proxy). |                |

## F. API keys and sessions

| #   | Step                                                                                                                                                       | Result / notes |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| F1  | As an SSO user, create an API key with no expiry: it expires in at most the API-key maximum (default 90 days). Asking for a later expiry is refused (400). |                |
| F2  | A service-account key made by the SSO admin has no forced expiry (known limit: review service accounts).                                                   |                |
| F3  | A second organisation of yours (if any) is not affected: an unknown slug and an organisation without SSO both answer "not enabled".                        |                |
| F4  | Switch a session into the SSO organisation from another organisation: its expiry is cut to the SSO maximum.                                                |                |

## G. Another OpenID Connect provider (ADR-0054)

For each provider to rely on (Okta, Ping, Auth0, Keycloak, ...), on a staging Hub.

| #   | Step                                                                                                                                                                                        | Result / notes |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| G1  | Register a web application (authorization code, PKCE) with the redirect URI the settings page shows; add a claim with the people's roles or groups to the **ID token** (note its name).     |                |
| G2  | Save the settings with "Other OpenID Connect provider", the issuer exactly as the provider's discovery document names it, that claim name and a role map. Saved; a wrong issuer is refused. |                |
| G3  | Test sign-in: the role you expect, and the claim names listed include the roles claim. If it is missing, the registration needs that claim in the ID token under `openid profile email`.    |                |
| G4  | Enable; sign in as someone in each mapped group (right role) and someone in none (denied, no account made).                                                                                 |                |
| G5  | Note which client authentication the registration uses (Basic or POST); both must sign in.                                                                                                  |                |
| G6  | Rotate the provider's signing key (where it allows): sign-ins keep working within a minute.                                                                                                 |                |

## Sign-off

| Question                                                               | Answer |
| ---------------------------------------------------------------------- | ------ |
| Any Fail above? List the numbers.                                      |        |
| Anything Entra did that these documents do not describe?               |        |
| Safe to rely on Entra sign-in for this tenant (yes / no, and by whom)? |        |
