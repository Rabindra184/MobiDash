# ADR-0046: Team device limits (XEN-132, SCH-012)

Status: accepted, 2026-11-29

## Context

Teams (ADR-0038) decide who may use a pool's devices and who sees them, but nothing stops one
team from holding every device it can reach. SCH-012 asks for team quotas. The Xenon plugin has
none, so there is no contract to keep; projects (also SCH-012 in the catalogue) are still unbuilt
and nothing would read a project quota.

Ownership is a Postgres lease (ADR-0004), and several Hub processes grant devices at once. A
count taken before `LeaseService.acquire` would race: two Hubs could each see one free slot and
both take it.

## Decision

### The limit

`teams.max_devices` (nullable, `>= 0`) is the most distinct devices a team may hold at once. Null
is unlimited, 0 lets the team hold none. It is set with `maxDevices` on
`POST|PATCH /xenon/api/v1/teams[/:id]` (`members:manage`, audited on `team.update` as
`maxDevicesBefore` / `maxDevicesAfter`) and on the dashboard's Teams panel. A team answers
`maxDevices` and `inUse`, a count that names no device.

A team holds a device while a live lease charged to it is on that device: ACTIVE, not overdue,
OWNERSHIP or RESERVATION, so a reservation and an SDK lease's members (ADR-0030) count. Each
device counts once, so a session on its own reservation or SDK lease adds nothing.

### Which team is charged

Every lease records its team in `device_leases.team_id`, set when it is granted and never
changed. The rule is one SQL fragment, `chargedTeam` (`teams/access.ts`), next to `poolAllows`:

1. A device reserved for the request (its creator's reservation, or its SDK lease) keeps the team
   that reservation is charged to.
2. A request that names a team (`xenon:team`, the plugin's `xe:options.team`, or a key limited to
   a team) charges that team for every device it gets, pooled or not. This is the only reading
   under which a group's size can be checked against the limit before it is queued.
3. Otherwise, a device in no pool, or of a pool that lists the creator by name, charges nobody.
   Being listed by name wins over being in a listed team.
4. Otherwise the one team of the pool that admits the creator is charged.
5. When several of the pool's teams admit the creator and the request names none: if any of them
   has a limit, the grant is refused with 400 `team_required`; if none has, nobody is charged.

A team with no limit is still charged, so `inUse` means something before a limit is set.

### Enforced in the grant

The check is part of `LeaseService`'s grant transaction, never a count beforehand:

- The transaction first takes `pg_advisory_xact_lock(hashtext('xenon.team-quota'), hashtext(team))`
  for every team with a limit that it could charge, in id order. Lock order is the organisation's
  group lock (ADR-0022), then team locks, then device rows; team locks come before the overdue
  sweep, which locks device rows too.
- The candidate query works out each device's charged team, the team's limit and its count
  (`teamDevicesInUse`, the same fragment the Teams API answers with) and puts the devices its team
  has room for first. `acquire` throws `TeamQuotaError` when even the first is over the limit
  (nothing is written); `reserve` does the same.
- `acquireGroup` checks the whole assignment: a group over a limit is
  `{ granted: null, quota: true, partial: all null }`, with `feasible` false only when the group
  alone needs more of a team's devices than the limit. It holds no devices, so it never keeps
  others waiting for its team (ADR-0022's hold is for groups that could be served).

A limit set after a grant read which teams to lock is not locked by that grant; the next grant is.
Lowering a limit below what a team holds ends nothing: new grants wait until the team is back under
it.

### What callers do over the limit

- A queued session is passed by and keeps its place; it holds nothing and is served once one of
  its team's devices is given back. A session group likewise, and one whose members naming a team
  outnumber its limit is refused at once (400 `invalid_group`).
- An SDK lease with `waitMs` 0 is 409 `quota_exceeded` with `retryAfterMs`; with a wait it queues.
  One that needs more of a team's devices than the limit is 409 `quota_exceeded` without
  `retryAfterMs`, whatever its wait.
- A reservation is 409 `{ success: false, error: 'quota_exceeded' }`.
- `team_required` is answered before a session is queued when the request names the pool or the
  device, the only cases where the pool is known; otherwise at the grant, which fails the request.

## Consequences

- Leases granted before this change have no team and are not counted until they end.
- A device admitted by name, or a shared device, is never charged unless the request names a team.
  A key limited to a team therefore spends the team's devices even on shared ones.
- Grants of one team serialise on its lock. Teams without a limit take no lock.
- The plugin has no quotas, so nothing is translated (ADR-0027).
- Not built: project quotas (projects wait for executions, XEN-122), fair scheduling across teams
  (SCH-013), and a reason on a waiting session that says it is waiting for its team.
