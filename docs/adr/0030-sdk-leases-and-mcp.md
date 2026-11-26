# ADR-0030: SDK leases as reservations, and an MCP server for AI agents

Status: accepted, 2026-11-26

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

They keep the plugin's names, arguments, answers and codes. A caller sees only the tools its
permissions allow, and `initialize`'s instructions name only those.

**The WebDriver token.** `xenon_session_capabilities` answers a `remoteServerUrl` whose Basic
password is a WebDriver token, `xwd1.<payload>.<signature>`:

- signed with the stream-token keys (ADR-0015), under a prefix of its own, so neither token is
  ever taken for the other;
- good on `/wd/hub` only; anywhere else it is an invalid credential;
- it resolves to its minter's actor with `sessions:create` and `devices:control` only;
- it stands on the caller's key, the bootstrap key or open dev mode, resolved again on every use,
  so revoking the key refuses it at once;
- it lasts a day at most, never past the credential that minted it.
- it is signed with `XENON_STREAM_TOKEN_SECRET`: unset, each Hub process signs with a random key,
  so an agent's `remoteServerUrl` stops working at a restart and on any other Hub process.

This is the one credential the Hub puts in a URL it constructs. appium-mcp sends nothing else, and
the URL goes only to the agent that asked, which is told never to repeat it. The caller's API key
never goes in the URL.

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
  - OAuth sign-in for agents (INT-018 stays partial): no `resource_metadata` challenge is sent;
  - the plugin's self-healing and selector tools (XEN-186): since built, ADR-0031;
  - recording tools;
  - `xenon_execute_script`.
