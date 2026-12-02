# ADR-0056: Fair scheduling across teams (XEN-132, SCH-013)

Status: accepted, 2026-12-02. Related: ADR-0022 (groups), ADR-0038 (teams), ADR-0046 (team
device limits).

## Context

The queue served waiting requests by priority, then arrival. A team that queued twenty sessions
at one priority therefore went ahead of a different team's request that came a moment later, until
all twenty were served. Team limits (ADR-0046) cap how many devices a team holds, not whose turn
comes next. SCH-013 asks for fairness across teams; the Xenon plugin has none, so there is no
contract to keep.

"Ahead in line" is not only the claim order. A waiting group's held devices and team capacity are
refused to requests behind it (`heldAhead`, `heldTeamsAhead`), and `positionOf` shows the number
to the person. Changing only the claim order would make those disagree with who is served.

## Decision

Each request gets a place in the fair line, `session_requests.fair_at`, when it is stored: now, or
one slot (1 s) after the newest request of the same organisation, priority and team that is still
waiting (`QUEUED` or `DISPATCHING`), whichever is later. A request naming no team is one team of
its own (`xenon:team` absent). A group is one slot of its team, taken from its lead member.

The order is `priority DESC, fair_at, queued_at, group id or id`. One tuple comparison is used by
`claimNext`, `heldAhead`, `heldTeamsAhead` and `positionOf` (`heldInOrg` and `heldTeamsInOrg` take
every waiting group and need no order).

- Priority stays strict: a higher priority is always served first, whatever the team.
- Within a team the order is arrival order, as before.
- Between teams the lines interleave: team A's burst of five at t0 sits at t0, t0+1 s, … t0+4 s;
  team B's request at t0+0.5 s sits at t0+0.5 s, after A's first and before its second.
- A place is fixed when stored. Requests that are served or cancelled do not move the others, so
  nobody's turn depends on what the queue does later, and a Hub restart changes nothing.
- A request that arrives when its team has nothing waiting is served in arrival order, so an idle
  lab behaves as before.

### Why not the alternatives

- Rank by the devices each team holds now: it changes with every grant, so the "ahead" queries
  would have to be recomputed against live usage and a held device could be refused to a request
  that is no longer behind.
- Rank by position within the team's own line at read time: after the first request of a burst is
  served, the next one ties with the other team's first again and, being older, wins every time.

### A waiting reason

A request passed by because its team holds all the devices it may (`TeamQuotaError`, a group's
`quota`) is returned to the queue with `session_requests.waiting_for = 'team_limit'`; any other
unclaim clears it. Session reads and group reads answer it as `waitingFor`, only while QUEUED. SDK
lease reads are unchanged.

## Consequences

- The slot is a constant (`FAIR_SLOT_MS`, 1 s). A team's long burst spreads over that many seconds
  of the line, and a later request of another team goes in front of the part of it that is later
  than its arrival. A slower slot would favour newcomers more. It is not configurable.
- Two requests of one team stored in the same instant get the same `fair_at` and are ordered by
  arrival, then id; nothing is locked to separate them.
- Existing waiting requests are migrated with `fair_at = queued_at`, so nothing is reordered on
  upgrade.
- Not built: weights per team, and fairness between users of one team.
