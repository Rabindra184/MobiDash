# MCP OAuth manual acceptance (agent sign-in)

**Status: not run.** Nothing below has been exercised with a real MCP client. The automated suites
(`packages/hub/test/integration/oauth-flow.pg.spec.ts`, `test/mcp/mcp-endpoint.spec.ts`,
`test/oauth/*.spec.ts`) drive the routes the way a client would, against a real Postgres. They
cannot show how a real client behaves: how it reads the 401, whether it opens the browser and
listens on loopback, which scopes it asks for, and when it refreshes. Run this once with at least
one real client before agent sign-in is relied on, and record the result here or in the pull
request. ADR-0045 describes what is being checked.

Fill in the result column with Pass, Fail or N/A, plus what you saw. A failure is a bug or a doc
error: do not mark Pass on a guess.

## Run details

| Item                                                                      | Value |
| ------------------------------------------------------------------------- | ----- |
| Date and person                                                           |       |
| Hub version (commit or image tag)                                         |       |
| `XENON_PUBLIC_URL` (https, or the address the client uses)                |       |
| `XENON_STREAM_TOKEN_SECRET` set (else WebDriver URLs end at a restart)    |       |
| MCP client and version (Claude Code, Cursor, VS Code, MCP Inspector, ...) |       |
| Test accounts: an engineer, a viewer, an org admin, all in one org        |       |
| A Node with one Android phone (or emulator) in that organisation          |       |

## A. Discovery and sign-in

| #   | Step                                                                                                                                                                                                                           | Result / notes |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------- |
| A1  | `curl -si -X POST <hub>/xenon/mcp`: `401` with `WWW-Authenticate: Bearer resource_metadata="<hub>/.well-known/oauth-protected-resource/xenon/mcp"`.                                                                            |                |
| A2  | `curl <hub>/.well-known/oauth-protected-resource/xenon/mcp` and `/.well-known/oauth-authorization-server`: the resource is `<hub>/xenon/mcp`, the endpoints are under `<hub>/xenon/api/v1/oauth`, S256 only, `none` auth only. |                |
| A3  | Add the server to the client with the URL `<hub>/xenon/mcp` and **no** key. The client says it needs to sign in and opens the browser.                                                                                         |                |
| A4  | Signed out in that browser: the Hub's sign-in page shows; after signing in (password, then again with Microsoft if SSO is on) the consent page opens by itself.                                                                |                |
| A5  | The consent page shows the client's name, the host the answer goes to (loopback for a desktop client) and what it may do. No code, token or `state` is in the address bar.                                                     |                |
| A6  | **Allow**: the browser goes back to the client, which says it is connected. The Hub log has no token, code or redirect query.                                                                                                  |                |
| A7  | The client lists the tools: as an engineer, `xenon_list_devices`, `xenon_acquire_device`, `xenon_session_capabilities` and the others. `xenon_lab_info` shows your user, `actorType: user` and the consented scopes.           |                |
| A8  | Audit log (org admin): `Agent registered` (in the default organisation), `Agent sign-in answered` with decision allow and the scopes.                                                                                          |                |

## B. Using the lab

| #   | Step                                                                                                                                                                                                                                                                                     | Result / notes |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| B1  | Ask the agent to list devices, acquire the phone and start an Appium session through appium-mcp with `xenon_session_capabilities`. The session runs and the phone is held; a find, a screenshot and the session delete through appium-mcp all succeed (the create alone proves nothing). |                |
| B2  | Leave the client running past an hour: it refreshes by itself and keeps working (access tokens last an hour). The Appium session is not cut at the hour.                                                                                                                                 |                |
| B3  | Account, Agent sign-ins: the client is listed with its scopes, signed-in and last-refreshed times. No token is shown.                                                                                                                                                                    |                |

## C. Ending a sign-in

| #   | Step                                                                                                                                                                                                               | Result / notes |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------- |
| C1  | **Sign out** the agent on Account: its next MCP call is refused (the client asks to sign in again), the Appium session's next command is `401`, and the leased phone is freed (Reservations).                      |                |
| C2  | Sign in again, then change your role to viewer (another org admin does it): the agent's next tool list has only the read tools: `xenon_lab_info`, `xenon_list_devices`, the two healing reads and the two reports. |                |
| C3  | Sign in again, acquire the phone, then have an admin remove you from the organisation: the agent is refused at once and the phone is freed.                                                                        |                |
| C4  | **Deny** on the consent page: the client reports the refusal (`access_denied`); nothing is listed under Agent sign-ins.                                                                                            |                |
| C5  | Open the consent link from C4 again, or one older than ten minutes: "This sign-in is no longer waiting".                                                                                                           |                |
| C6  | Signed in with an API key in the dashboard, open a consent link: "Sign in with your account", nothing granted.                                                                                                     |                |

## D. Behind a TLS proxy (if the Hub runs behind one)

| #   | Step                                                                                                                      | Result / notes |
| --- | ------------------------------------------------------------------------------------------------------------------------- | -------------- |
| D1  | With an https `XENON_PUBLIC_URL` and `XENON_TRUST_PROXY`, the discovery documents name the https origin, not the proxy's. |                |
| D2  | A plain-HTTP `POST /xenon/api/v1/oauth/token` through the proxy is refused (`403`); over HTTPS it works.                  |                |
