# Agents running suites: run reports over MCP

Date: 2026-12-05. Status: design, for approval.

## Intent

An AI agent (Claude Code or any MCP client) runs one of the team's existing Appium suites on
Xenon's phones, then works out what failed and why, and writes the person a summary. Today the
agent can lease phones and get capabilities over MCP (`/xenon/mcp`), but it cannot ask how a run
went: build totals, failure categories, the likely cause, crashes, the command that failed and the
artifacts all live behind REST routes it does not use. This adds the reading side.

## Decided with the user

- **Where the suite runs:** on the agent's own machine. The agent runs the suite in its shell
  (for `xenon-acceptance`, `npm run acceptance`). Xenon does not start or store suites. The tools
  must also serve a run started elsewhere (CI), since they only read by build name.
- **Approach A:** two read-only MCP tools on the Hub, workflow guidance in the MCP server's
  instructions, and a small change to `xenon-acceptance` so the agent can name the run's build.
  The agent writes the summary itself; the Hub writes none.

## Approaches considered

- **A. Two read-only MCP tools (chosen).** Data Xenon already stores, read as the caller; the
  agent, which is the AI, does the summarising. Works for OAuth agents and API keys.
- **B. One tool returning a Hub-written summary.** Less agent work, but duplicates what the
  agent does better and needs an AI provider configured. Rejected.
- **C. No tools: the `xenon` CLI over REST.** Needs an API key in the agent's environment
  instead of its MCP sign-in, and has no one-call build view. Rejected.

## Goals

1. **`xenon_build_report { build }`**: one answer for a run.
   - Totals as `/v1/builds/by-name` gives them (passed, failed, errored, running; first start,
     last activity) and the per-device rows.
   - Every session of the build (newest first, at most 200, with a `truncated` flag): id, name,
     device name and platform, status bucket, start, duration.
   - For each failed or errored session: `failureReason`, `failureCategory`, `aiAnalysis` (the
     likely cause, when the organisation has a provider), and its crash and ANR counts.
   - Unknown build (or none the caller may see): a tool error saying so, not an empty report.
   - A session that never got a device (such as one that timed out in the queue) is not counted;
     the guidance says to compare with the test runner's own result.
2. **`xenon_session_report { sessionId }`**: one session's detail.
   - Status, end reason, category, likely cause; capabilities never.
   - The last 30 timeline entries (kind, command, path, status, duration, error text as the
     timeline stores it), with the first failure (a failed command, or the test's failed verdict)
     named separately even if older.
   - Crashes and ANRs (`session_crashes`: kind, package, time, the first lines of the trace as
     stored).
   - Heals in the session (tier, locator, healed locator).
   - Artifacts: id, kind, name, size, created; never a URL. A HAR is listed only to a caller
     holding `devices:control`, as `hiddenKindsFor` already decides.
3. **Workflow guidance** in the MCP server instructions (`mcp/tools.ts`, a paragraph of its own
   after the steps list): pick a
   unique build name, pass it to the suite (`XENON_BUILD`), run it, then call
   `xenon_build_report` and `xenon_session_report` for each failure, and summarise for the
   person with session ids and artifact ids they can open on the dashboard.
4. **`xenon-acceptance`** (its own repository and PR): `xenon:build` comes from `XENON_BUILD`
   when set, otherwise as now (`acceptance-<GITHUB_SHA or local stamp>`).

## Access

- Both tools read as the caller, exactly as REST does: their organisation only, team pools
  hiding sessions on devices the caller may not see (`TeamVisibility`, the creator still seeing
  their own), another organisation's or a hidden session answered as not found.
- `xenon_build_report` needs `devices:read` (what every member and every agent grant holds;
  REST session reads need membership only).
- `xenon_session_report` needs `artifacts:read`, as REST's crashes, logs and bug report do.
- **Agent sign-in scope (decided with the user; an ADR-0045 amendment):** add `artifacts:read` to
  `OAUTH_SCOPES`, so an OAuth agent can be granted it on the consent screen. Without it an agent
  signed in through OAuth could run a suite but never read why it failed; an API key would be
  the only way. A grant stays role ∩ consented scopes, and `artifacts:read` is a viewer
  permission, so no one gains more than their role. Existing grants keep their scopes; an agent
  asks again to get the new one.
- Not audited (reads, like the REST routes they mirror).

## Non-goals

- Starting, storing or scheduling suites in the Hub; any CI integration.
- Choosing devices for the suite: its own capabilities still pick them.
- A Hub-written summary, or sending anything to an AI provider.
- Signed download URLs through MCP: artifacts are named by id; the person opens them on the
  dashboard (the agent can mention the session page).
- Dashboard changes.

## Anti-goals

- A report that leaks what REST would hide: capabilities, another team's sessions, a HAR to a
  viewer.
- Huge answers that swamp an agent's context: every list is bounded and says when it was cut.

## Constraints

- Tools are added in `packages/hub/src/mcp/tools.ts` like the others (`permission`, input schema,
  handler using the caller's principal). Read through the existing services
  (`RunHistory.build`, `CommandTimeline.list`, `SessionCrashService.list`, `ArtifactService.list`
  with `hiddenKindsFor`, the healing events reader, `TeamVisibility`), not new SQL where a reader
  exists. A session list by build may need a small `RunHistory` method (the list route filters
  by build already: reuse its filter).
- `OAUTH_SCOPES` change: `auth/principal.ts`, the consent screen's scope text if it lists them,
  `oauth/rules.ts` metadata follows automatically; ADR-0045 amendment; tests that pin the scope
  list.
- AGENTS.md's SDK leases and MCP paragraph and the MCP tool list in docs gain the two tools.
- No new REST route, so no OpenAPI change.

## Settled after the builder check (my calls)

- **Fields by permission.** Failure reason, category and likely cause come with `devices:read`
  (REST's `/failure` needs membership only). Crash and ANR counts appear in the build report only
  when the caller also holds `artifacts:read`, as REST's crashes route does; otherwise the field
  is left out, never zero.
- **Size.** Sessions: exact build name, newest first, at most 200, `truncated` when cut. Failure
  detail (reason, category, cause, counts) on at most the 20 newest failed or errored sessions;
  the rest are listed with status only, and `failuresTruncated` says so whenever the build has
  more failures than were detailed. Every free-text field is
  cut at 1,000 characters.
- **A run still going.** The report carries `running` and `complete` (no session running) and
  returns what is stored; a failed session's category and cause can be null until filing and
  analysis catch up, and the guidance tells the agent to call again once `complete` is true.
- **Session list.** The report reads by exact build name through the same filter the sessions
  list uses (`RunHistory`), not through the builds list.
- **Wiring.** `McpToolDeps` gains optional `runs`, `timeline`, `crashes`, `artifacts` and
  `visibility`; a tool whose readers are absent is not listed, as the healing tools do.
- **Agent scope default.** `scopesFor` gives every offered scope to a client that asks for none,
  so new agent grants get `artifacts:read` by default (still role ∩ consented, shown on the
  consent screen). Accepted with the scope decision.
- **Missing permission.** As every MCP tool does today (`McpEndpoint` lists only tools whose
  `permission` the caller holds), a caller without it does not see the tool; an existing agent
  grant signs in again to get `artifacts:read`.

## Left to the builder

- Exact field names in the answers (keep REST's names where one exists), the order of fields,
  and how bounded lists say they were cut.
- Where in `tools.ts` the build-session query lives, and test layout (unit tests with fakes for
  shape and access; a `*.pg.spec.ts` for team-pool hiding).
