# ADR-0030: SDK leases as reservations, and an MCP server for AI agents

Status: accepted, 2026-11-26

Superseded in part by ADR-0048 (2026-11-29): `xenon_start_recording` and `xenon_stop_recording` no
longer refuse. They record the caller's own session on each phone named, mid-session, and need
`devices:control`. "The recording tools refuse" below describes the earlier behaviour.

## Context

The Xenon plugin (2.39) has two features the Hub lacked:

- **SDK leases** (`/xenon/api/sdk/leases`). A pipeline or an agent holds one to eight devices
  before its tests start, all or none, with a token, heartbeats, an end, and a place in line when
  it chooses to wait. Sessions then run on the leased devices by naming the lease in
  `xe:options`. Xenon Studio, the plugin's Kotlin SDK and CI scripts call these routes as they
  are.
- **An MCP server** (`/xenon/mcp`). AI coding agents find a device, lease it, and get the
  `remoteServerUrl` and capabilities that appium-mcp's create-session call needs. Its tool names,
  arguments, answers and error codes are written into prompts and skills.

The Hub already had the pieces underneath:

- reservations (RESERVATION leases, ADR-0004);
- atomic multi-device grants with holds for a waiting group (ADR-0022);
- one durable queue (`session_requests`).

It has no OAuth server, and appium-mcp sends no credential after it creates a session except the
URL's user info.

## Decision

### SDK leases

**Reservations owned by the lease.** An SDK lease's devices are RESERVATION rows of
`device_leases`:

- `owner_type` is `sdk_lease`;
- `owner_id` and `group_id` are both the lease's id.

So:

- `LeaseService` alone decides ownership.
- The group rules of ADR-0022 hold: the devices renew, end and expire together.
- No plain reservation owner, the lease's creator included, matches them.

`LeaseService.acquireGroup` takes `sdkLease` to reserve instead of lease. It takes free devices
only, never one reserved for anyone.

The lease's own row is `sdk_leases`:

- the SHA-256 of its token (the token is shown once);
- its members' filters and, once granted, their device ids;
- its heartbeat interval, duration, state and end reason.

**One line with sessions.** A lease that has to wait (`waitMs` > 0) keeps its place in
`session_requests` as a group of kind `sdk_lease`, with the lease's id as the lead's id and the
group's. The dispatcher serves it in arrival order with sessions:

- it holds the free devices it could use, as a waiting session group does;
- it respects the holds of requests ahead of it;
- once granted, its place in line is used up (`ENDED`), never a session.

`SessionQueue.get` and `groupMembers` read kind `session` only, so no session route ever reads a
lease's place in line.

A lease's first attempt, waiting or not, is made at once and takes no device any waiting request
holds; that is the plugin's rule for `waitMs` 0. A queued single session holds nothing, so a lease
asked for now may take a device such a session was about to get; only a lease that waits joins
the line.

**Heartbeats on the database clock.** The reservations' expiry is the nearer of two times:

- the lease's end;
- the last heartbeat plus three intervals.

A heartbeat, a GET or an extend renews them. The lease sweep therefore frees a silent client's
devices even if no request ever reads the lease again.

An agent's lease, taken through `/xenon/mcp`, is heartbeat-free: its reservations expire at its
end, 15 minutes by default. Only the MCP context sets that flag, never a request body.

A lease of several devices also ends when one of them is in maintenance or quarantine, or has been
unplugged for 60 s. A lease of one device does not end that way.

**Sessions on a lease.** A session names the lease with `xenon:lease`, plus `xenon:leaseMember`
for a lease of several devices. pluginCompat translates `xe:options.leaseId` and `leaseMember`
into these and drops `leaseToken` with the other secrets (ADR-0027).

Only the lease's creator may run sessions on it. The Hub checks the caller, not the token, and
drops `leaseToken` (with the plugin's other option secrets) from every session request at intake,
so it never reaches stored capabilities, history or the Node. A plain reservation owner never
matches an SDK lease's devices: the lease query compares the reservation's owner type as well as
its id. When the session is served:

- its device is pinned to the member's `Device.id`;
- it takes that device through the lease's reservation (`reservedBy` is the lease's id).

A session that names an ended, waiting or foreign lease is refused before it is queued, or fails
when served.

A session that outlives its lease keeps its device until it ends. Between sessions the device
returns to the lease, through cleanup.

**Routes.** The plugin's are mounted at `/xenon/api/sdk` (exempt from the legacy guard) and at
`/xenon/api/v1/sdk`, with:

- the plugin's bodies and status codes;
- its error codes: `no_matching_device`, `all_matching_busy` with `retryAfterMs`,
  `token_mismatch`, `gone` with `reason`, `lease_waiting`.

They need `reservations:own`, except the list and `version`, which need `devices:read`. An unknown
lease, another organisation's and a wrong token all answer the same 403 `token_mismatch`, as in
the plugin, so ids cannot be probed. The isolation matrix checks that B holding A's id and token
gets exactly the answer for an id that never existed.

The plain reservation API lists and releases only `owner_type` `reservation`.

### MCP

**Endpoint.** `/xenon/mcp` serves MCP Streamable HTTP, statelessly: a server and transport per
POST, JSON answers, and 405 for GET and DELETE.

It sits outside `/xenon/api`, so it authenticates on its own:

- an explicit key only (`X-Xenon-API-Key` or Bearer), resolved by the one `PrincipalResolver`;
- never the dashboard cookie, which a browser sends with any page's request, so a cookie alone is
  no credential here;
- never a stream token or a WebDriver token.

A browser page of another origin than `XENON_PUBLIC_URL`'s, `XENON_ALLOWED_ORIGINS`' or the Hub's
own is refused before the credential is read. Tool calls run in the caller's audit context.

**Tools.** The tools call the Hub's services as the caller, never the Hub over HTTP:

- `xenon_lab_info`
- `xenon_list_devices`
- `xenon_acquire_device`
- `xenon_release_device`
- `xenon_extend_device`
- `xenon_session_capabilities`
- `xenon_execute_script`
- `xenon_start_recording` and `xenon_stop_recording`, which always refuse (below; since built,
  ADR-0048)
- `xenon_list_apps` (amended 2026-12-12, below), Xenon's own

They keep the plugin's names, arguments, answers and codes. A caller sees only the tools its
permissions allow, and `initialize`'s instructions name only those.

**`xenon_list_apps` (amended 2026-12-12).** An agent could lease a phone and start a session, but
not find the build it was meant to test: a session names a library build as
`appium:app: xenon://<id>` (ADR-0060), and no tool gave the id, so agents drove apps already on
the phone. The tool lists the library as the caller (`AppLibraryService.list` with the caller as
viewer, so a team's builds only to its members, ADR-0038), newest first:

- `{ platform?, packageId?, limit? }` (1 to 50, 20 when left out) → `{ apps, truncated }`, each
  `{ appId, app: "xenon://<appId>", name, platform, packageId, version, buildNumber, buildTarget,
uploadedAt, teamId, profile? }`; `profile { kind, expiresAt, expired, anyDevice }` for an iPhone build with
  a provisioning profile, since a session with an expired one is refused and one whose profile
  lists phones (`anyDevice: false`) installs only on those. The phones are not named: a team pool
  may hide some of them from the caller. `expired` is null when the expiry does not read as a
  time.
- `artifacts:read`, what the library's list and a session that installs a build both need (an
  agent's OAuth grant has it only when consented).
- No checksum, artifact id, uploader or download URL: an agent names the build, the Node fetches
  it.
- Served only where the library is (artifact storage configured); only then do
  `xenon_session_capabilities`' description and the instructions say how to name a build.
- The WebDriver token now keeps the minter's `artifacts:read`: without it every agent session
  naming a library build was refused 403 ("Missing permission artifacts:read for a library app"),
  since the library reads a session's build as its caller.
- Reading only. Uploading stays with `xenon apps upload` and the dashboard: an agent that built
  an app has the file and the CLI, and a tool would have to hand it a presigned PUT URL.

**`xenon_execute_script`** (2026-11-27) takes the plugin's `{ script, args?, sessionId }` and
answers `{ script, value }`. `sessionId` is the Appium session's id, the one appium-mcp holds, not
`X-Xenon-Session-Id`. It needs `sessions:create`, as a `/wd/hub` command does.

- **Only what the Hub answers itself.** The script must be one of the Hub's own execute commands,
  named alone after `xe:` or `xenon:` (`XENON_SCRIPT_KINDS` in `automation/pluginCompat.ts`, the
  one list `/wd/hub` reads too): the plugin's session-detail commands, network profile and capture
  commands (ADR-0027, ADR-0032, ADR-0034), and the Hub's `step`, `status` and `bookmark`. Anything
  else is `bad_request` before a session is looked up, and nothing is sent to the phone: over
  `/wd/hub` an unmatched script goes on to Appium, where `xe: document.title` in a webview is
  JavaScript. The plugin's OCR and AI vision commands (`smartTap`, `omniClick`, `visualTap`,
  `assertVisualState`, …, ADR-0041), its autowait commands (`setAutowaitProperties`, …,
  2026-11-29, ADR-0027) and the Hub's `assertPerformance` (ADR-0035) are on the list since
  they were built.
- **The session's own command.** The tool calls `AutomationService.command` with
  `POST /execute/sync`, as the caller. Ownership (`auth/sessionOwnership.ts`), the lease renewal,
  the command timeline and each command's answer are therefore `/wd/hub`'s, with no second copy.
- **Errors.** An unknown session, another organisation's and a colleague's all answer `not_found`
  with the same message, as in the plugin (`/wd/hub` answers a colleague 403; an agent has no use
  for the difference, and an id cannot be probed). A role that acts on others' sessions may run
  commands on them, as on `/wd/hub`. A command's own WebDriver error is answered with its code and
  message. A command that saves nothing answers `{ recorded: false, message }` as a value, as it
  does to a test.
- **Capture commands.** `getRequests` and `exportHar` answer the session's traffic to whoever may
  run commands on it, exactly as over `/wd/hub`; the stored HAR artifact still needs
  `devices:control` (ADR-0034). The tool neither widens nor narrows that.
- **One Hub process.** The endpoint is stateless, but an Appium session lives in the memory of the
  Hub process that opened it, so this tool, like the session's own `/wd/hub` commands, must reach
  that process; on another it answers `not_found`.
- A Hub without the v1 automation path does not serve the tool.
- The mount moved after `/wd/hub` to take the automation service, so a failure to set up anything
  before it now leaves `/xenon/mcp` unmounted as well.

**The recording tools refuse.** `xenon_start_recording {udids}` and `xenon_stop_recording
{groupId}` are served with the plugin's arguments, to whoever holds `sessions:create`, and always
answer the tool error `unsupported`. The plugin's tools record phones on demand, outside any
session, as a recording group. Here:

- a recording is started by the Node with the session's lease (`lease.grant` `recording`,
  ADR-0018) and at no other time, so nothing can start one for a phone that is not being leased,
  or in the middle of a session, without a protocol and Node change;
- marks, bookmarks and proof bundles attach to sessions, and on-demand recording was decided
  against (ADR-0037), so there is no recording group for `groupId` to name.

The refusal says what to do instead: pass `"xenon:record": true` in the capabilities given to
`xenon_session_capabilities`; the recording ends with the session, and its proof bundle is
`POST /xenon/api/v1/sessions/:id/proof-bundle`. They are listed rather than left out so a prompt
written for the plugin gets that answer instead of an unknown tool. Nothing is started, stored or
sent to a Node.

**The WebDriver token.** `xenon_session_capabilities` answers a `remoteServerUrl` whose Basic
password is a WebDriver token, `xwd1.<payload>.<signature>`:

- signed with the stream-token keys (ADR-0015), under a prefix of its own, so neither token is
  ever taken for the other;
- good on `/wd/hub` only; anywhere else it is an invalid credential;
- it resolves to its minter's actor with `sessions:create`, `devices:control` and `artifacts:read`
  only, each only when the minter holds it (`artifacts:read` since 2026-12-12: a session naming a
  library build is resolved as the caller, ADR-0060, and no route that serves artifacts is under
  `/wd/hub`);
- it stands on the caller's key, the bootstrap key or open dev mode, resolved again on every use,
  so revoking the key refuses it at once;
- it lasts a day at most, never past the credential that minted it.
- it is signed with `XENON_STREAM_TOKEN_SECRET`: unset, each Hub process signs with a random key,
  so an agent's `remoteServerUrl` stops working at a restart and on any other Hub process.

This is one of two secrets the Hub puts in a URL it constructs (the other is below). appium-mcp
can send nothing else with a create, and the URL goes only to the agent that asked, which is told
never to repeat it. The caller's API key never goes in the URL.

**The command address (amended 2026-12-05).** appium-mcp's WebDriver library (`webdriver` 9 and 10) sends the URL's user info with `POST /session` only, so every later command arrived with no
credential and was refused 401: an agent could start a session and never drive it. (A refused
`DELETE` showed as `UND_ERR_CLOSED`: the library closes its connection, then retries on it.) The
Hub's tests did not see it because they attached the credential to every request.

A create made with a WebDriver token is therefore answered `appium:directConnectProtocol`, `Host`,
`Port` and `Path`, which the library follows by default (appium-mcp turns it on): later commands go
to `/wd/hub/direct/<secret>/session/<id>/…` on the origin of `XENON_PUBLIC_URL`, else the
request's. The secret (`xwc1.`, 32 random bytes):

- stands for the token the session was created with, and only on that session: no create, no other
  session, nothing outside `/wd/hub`;
- adds no authority: the token is resolved again on every command, so revocation, expiry (a day at
  most) and the IP allowlist apply as if the client had sent it, and a command is audited and
  limited as that caller;
- is not consulted when the request carries a credential of its own, which is judged as anywhere;
- ends with the session; a wrong, foreign or ended one answers 404 `invalid session id`;
- is taken out of what a test records through the Hub's scripts and of a session's end reason, as a
  test that records a client error would otherwise keep it where others can read it;
- is held in the Hub's memory as a hash, beside the session; the answer to the create is the only
  place the Hub writes it (never the session's stored capabilities, timeline or traces), the
  routes see the path without it, and `xwc1.` is in the log redaction lists.

The cost: a bearer secret travels in the path of every command, so a proxy that logs paths logs it,
and the client's own error messages (which an agent reads) quote it. It is worth less than the
token, which was already in the agent's context: one session, while it runs. Other callers (API
keys, the cookie) are answered as before. Rejected: letting the session id authorise commands (ids
appear in the dashboard, logs and API answers), and waiting for the library to change.

## Consequences

- Plugin SDK clients, Xenon Studio and prompts written for the plugin's MCP tools work against
  the Hub. They authenticate with a Hub API key (`xk_…`): the plugin's access-key and token pair is
  not read.
- The plugin reserved driver ports per lease (`allocatedPorts`). A Node picks its own ports, so
  the answer's `allocatedPorts` is always `{}`.
- A lease's `platformVersion` is matched as that version at both bounds: `14` admits 14.x. The
  plugin compared the strings exactly.
- One Hub process serves a waiting lease's GET poll. The line itself is in Postgres, so several
  processes can serve the line.
- Not built:
  - OAuth sign-in for agents: since built, ADR-0045 (2026-11-29). `/xenon/mcp` also takes an
    agent's OAuth access token, its 401 names the protected-resource metadata, and a WebDriver
    token can stand on the agent's grant;
  - the plugin's self-healing and selector tools (XEN-186): since built, ADR-0031;
  - recording on demand: the two recording tools answer `unsupported` (above);
  - the plugin's vision and autowait commands through `xenon_execute_script`: since built
    (ADR-0041, ADR-0027).

## Real-device run (`xenon_execute_script` and the recording tools, 2026-11-27)

Scratch Hub and Postgres with the Rust Node (built from `main` the day before; the change is in
the Hub only) on one Mac, every app on the phone kept by cleanup, no artifact storage. A Galaxy S9+
(SM-G965F, Android 10), UiAutomator2 session opened with `xenon_session_capabilities`' URL and
capabilities, then the tools over `/xenon/mcp` with the bootstrap key:

- `setSessionName`, `addTag`, `debug`, `xenon: step`, `xenon: bookmark`, `getNetworkProfile`,
  `setNetworkProfile` (3G, then Normal) and `xenon: status` answered as they do over `/wd/hub`;
  the name, tag and verdict were on the ended session and each entry on its timeline.
- `xenon: step {screenshot: true}` and `captureEvidence` said the Hub has no artifact storage,
  as a value; `getMocks` on a session that captures nothing was `invalid argument`.
- `mobile: shell`, `xe:smartTap` and `xe: document.title` were `bad_request`; the timeline shows
  no command for them, and Appium went on answering the session's own commands in between.
- Both recording tools answered `unsupported`.
- After the session's end the tool answered `not_found`.

Not verified on a device: a screenshot kept by `step` or `captureEvidence` through the tool (no
artifact storage in that run), the capture commands on a capturing session, an iPhone, and a
session created by appium-mcp itself rather than by a script using the same URL and capabilities.
