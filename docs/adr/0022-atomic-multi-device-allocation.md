# ADR-0022: Atomic multi-device allocation

Status: accepted, 2026-11-25

## Context

A test of a call, a chat or a hand-off needs several devices at once, for example one Android
phone and one iPhone. Asked for one at a time, the devices can be granted partly: the test then
holds one device while it waits for the other, and two such tests can each hold what the other
needs. The catalogue asks for atomic multi-device allocation (SCH-008, MLT-001): a request for
several devices gets all of them or none, and competing requests must neither deadlock nor
starve. Ownership stays where ADR-0004 puts it (a `device_leases` row with a fencing token, made
only by `LeaseService`), requests stay in `session_requests` (`SessionQueue`) in priority then
arrival order, pools, reservations and selectors (ADR-0020) apply to every device, and every ended
lease is cleaned (ADR-0013). Roles, barriers and shared data of a multi-device run are XEN-131.

## Decision

### A group is several ordinary sessions that move together

`POST /xenon/api/v1/session-groups` takes `{ devices: [{ role, capabilities }], ttlMs?,
queueTimeoutMs?, priority?, waitMs? }`, 1 to 10 members (constitution 13), each `role` unique in
the group (letters, digits, `_ . -`, up to 64). Every member is validated as a single request is:
selectors parsed, groups and pools checked, `xenon:reservedBy` must be the caller's own.

Each member is stored as its own `session_requests` row (its id is a session id and the owner of
its lease, as for any session); the rows share `group_id`, with `group_index` (0 leads) and
`group_role`. So everything that works on a session works on a member unchanged:
`GET /sessions/:id`, screenshots, history rows, recording, app installs. The group is read,
renewed and ended at `/session-groups/:groupId`; renewing or ending any member at
`/sessions/:id` renews or ends the whole group. There is no `session_groups` table: a group is its
members, and they carry the organisation.

The Node protocol does not change: each device still gets its own `lease.grant` with its own
fencing token.

### LeaseService grants a group in one transaction

`LeaseService.acquireGroup` runs one transaction:

1. `pg_advisory_xact_lock` on the organisation, so two group grants of one organisation run one
   after the other. Without it two overlapping groups can each lock half of the other's
   candidates (`SKIP LOCKED`) and both fail, every time. Single grants do not take it.
2. Expire overdue leases, as `acquire` does.
3. For each member, the candidate query of `acquire` (the same SQL, with the member's own
   selectors, creator and reservation owner), `FOR UPDATE SKIP LOCKED`, up to 32 rows. The rows
   are never waited for, so no lock cycle can form with single grants or the sweep.
4. A maximum assignment of members to distinct devices (augmenting paths), each member trying
   its candidates in `acquire`'s order of preference. A member-by-member grant would give a broad
   member ("any Android") the only device a narrow one ("a Pixel 9") can use. Truncating each
   list to 32 never hides an assignment: a member cut short has more choices than the other nine
   members can take.
5. If every member has a device, one lease per member, each stamped with `device_leases.group_id`.
   Otherwise nothing is written and the caller learns which free device each member would have
   taken.

### The leases of a group start, renew and end together

- `renew` of any member renews every member in one statement, and only if every member is still
  live. Once one has run out, none can be renewed.
- `release` of any member ends every member (locking the group's leases in id order first, so two
  releases of one group never wait on each other crosswise). Every device goes through
  `freeDeviceTx`, so through cleanup.
- The sweep (`expireDueTx`, also run inside every grant) ends a live member whose group has lost a
  member, with `release_reason = 'group_member_ended'`; members share one expiry, so normally all
  are due at once.
- Until the sweep runs, a member whose sibling is gone is already not live to `isCurrent`,
  `getActiveLease`, `findActiveByOwner` and `listActive`.
- A Node changing organisation ends its leases' groups too.

### The queue serves a group as one request and holds devices for it

Only the lead row of a group is ever claimed, and claiming it claims all members in one
statement; unclaim, failed grants, cancel, time-out, expiry and end move every member in one
statement. A group is one place in line: `positionOf` counts it once and orders by
`(priority, queued_at, coalesce(group_id, id))`.

Starvation: the queue lets a request that cannot be served be passed by later ones (a request
nothing can serve must not block the rest). For a group that is not enough. Needing an Android
and an iPhone while the iPhone is busy, it would lose every Android that comes free to later
single requests and might never see both free at once. So when a group finds no full assignment,
the free devices its best partial assignment would take are stored on its rows
(`session_requests.held_device_id`). Every later request, single or group, is refused the
devices held by groups ahead of it in queue order, and only those: a request ahead of the group
(higher priority) still takes them. Holds are rewritten on each attempt and count only while the
group is `QUEUED` or `DISPATCHING` and before its deadline, so a hold ends when the group is
served, cancelled or times out. Because holds follow the one total queue order, the first waiting
group always gets its devices once they come free, and no two groups can hold for each other.

A group holds only if the organisation's devices could serve it at all: the same assignment is run
over every device that matches each member and that the requester may use (pool rules applied),
free or not. A group asking for a device that does not exist, or only for pooled devices its
creator may not use, waits without holding anything, so it never idles devices that requests
behind it could use; it keeps the existing rule that a request nothing can serve blocks no one.
A group whose grant a Node refused also holds the devices it just gave back, until its next
attempt.

Holds are persisted, so they apply across Hub processes. They are written at the group's attempt
and read at each later request's attempt, so a device that comes free between the two (later in
the same pass, or in another process while the group is `DISPATCHING` there) is not yet held and
can go to a request behind the group. The group then waits for that device, or another, to come
free again; its next attempt holds whatever is free by then.

### Grants to Nodes

The Hub sends `lease.grant` to each member's Node in member order. If any Node refuses or does
not answer, the Nodes that accepted are sent `lease.end`, all leases are released without cleanup
(the client never received them), the group's attempt count goes up once, and only a device whose
Node said `failed` counts towards quarantine. Only when every Node accepted are all members marked
`ALLOCATED`, in one statement.

## Consequences

- A request for several devices never holds part of them, and contention between groups ends with
  one group served whole and the others queued with nothing held.
- A group waiting for a busy device keeps the free devices it needs idle until it is served or
  gives up. That is bounded only by the client's `queueTimeoutMs` (5 minutes by default), not by
  the Hub; callers should set it to what they will wait. A group that could never be served
  holds nothing.
- Group grants of one organisation are serialised; single grants are not and never wait for them.
- `/wd/hub` still asks for one device per session; Appium multi-device runs keep opening one
  session per device. Multi-device executions on the native runtime are XEN-131.
- No Node change, no protocol change.
