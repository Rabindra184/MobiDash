# Reservation calendar (XEN-132, SCH-011) — design

Status: draft for approval, 2026-12-02. Becomes ADR-0057 when built.

## Intent

People in the lab want to book a named phone for a slot ahead of time ("the Pixel 8 tomorrow
09:00–11:00") and find it waiting for them when the slot starts. Today a reservation can only
start now (1, 2, 4 or 8 hours, or a number of milliseconds), so a person who needs a phone at
09:00 has to grab it at 09:00 and hope a test is not on it.

Bookings are made by people, not by CI: few and long (an hour, a morning). Being able to rely on
the slot matters more than squeezing every minute out of the device.

## Goals

- Book a named device for a future slot; see who has booked what, on a calendar.
- At the slot's start the booker holds the device as an ordinary reservation.
- Automation is never interrupted: a running test is never ended, failed or taken over by a
  booking.
- CI keeps flowing: a request that could use a device about to be booked gets another one that
  matches.

## Non-goals

- Booking "any iPhone 15" (by spec instead of by device): that is capacity planning.
- Recurring bookings.
- Ending running sessions at a slot's start (option B below; may come later as an admin choice).
- Email or chat notifications.
- Booking through MCP or the `xenon` CLI beyond what the OpenAPI document gives for free.
- Project quotas (SCH-012 half; there are no projects).

## Anti-goals (would make this a failure even if it works)

- A test fails because someone booked its device.
- A booker silently gets no device: a late or missed slot must always say so, and why.
- A booking changes who owns a device by any path other than `LeaseService`, or writes
  `lifecycle_state` outside `DeviceStateMachine`.
- Future-dated rows in `device_leases`.

## Approaches

| | How | Trade-off |
|---|---|---|
| **A. Bookings table + quiet window (chosen)** | New `device_bookings` table. From 15 minutes before a slot the device is granted to no one but the booker. At the start, a sweep turns the booking into a `RESERVATION` lease. A test still running then delays the slot. | Each slot costs others up to 15 idle minutes; a very long test can delay a slot. |
| B. Bookings table, slot ends what is running | Same, but sessions on the device are ended `device_booked` at the start. | Guaranteed slot, no idle window; someone's test fails unexpectedly. Rejected: anti-goal. |
| C. Future-dated rows in `device_leases` | A `starts_at` column on leases. | Every lease query, the expiry sweep, fencing and backup/restore assume a lease is live now. Too risky in load-bearing code. Dropped. |

Chosen in conversation: A, with the rules under "Behaviour".

## Behaviour

Times are stored in UTC (`timestamptz`) and shown in the viewer's time zone.

### Making a booking

`POST /xenon/api/v1/bookings { deviceId, startsAt, endsAt, note?, team? }`, permission
`reservations:own`, owner = the caller (user or service account; the bootstrap key may not book,
since a booking needs an actor to belong to).

Refused (all checked in one transaction holding the device row `FOR UPDATE`):

- **400** `endsAt <= startsAt`; shorter than 15 minutes; longer than 8 hours; `startsAt` more than
  14 days ahead; `endsAt` in the past. *(Limits: my call.)*
- **404** unknown device, another organisation's, or hidden by `TeamVisibility`.
- **403** a pooled device whose pool does not admit the caller (`poolAllows`, the team rule of
  ADR-0038; `team` checked like `xenon:team`).
- **409 `overlaps_booking`** overlaps another *booking* of the device, the quiet window included:
  `[startsAt − 15 min, endsAt)` against each other booking's `[starts_at − 15 min, ends_at)`.
  Two bookings by the same person may not overlap either (simpler, nothing gained).
- **409 `busy`** the slot starts within 15 minutes (so the quiet window is already open) and the
  device is not grantable to the booker right now (a test, someone else's reservation or SDK lease,
  cleanup, maintenance, quarantine, disconnected). Same answer as today's reservation.
- **409 `booked`** a live plain reservation or SDK/MCP lease of someone else's on the device
  reaches past `startsAt − 15 min`: for a reservation its `expires_at`, for an SDK lease its
  `ends_at` (the lease's own end, not the heartbeat-bounded row). Their end is known, so the
  booker is told now rather than finding the slot missed. *(My call; review question 1.)*
- **409 `too_many_bookings`** the caller already has 10 upcoming bookings in the organisation.
  *(Anti-hoarding cap: my call.)*

Not refused: a later slot on a device a *test* (an ownership lease, whose end is not known) is
using now. Nothing about the device's state now
matters for a slot that starts later.

A team over its device limit (ADR-0046) is **not** refused at booking time; the answer carries
`warnings: ['team_limit']` when the team's limit is already reached. The limit is enforced at
the slot's start by the normal grant.

### The quiet window

From `starts_at − 15 min` until the booking ends, cancels or is missed, the device is granted to
no one except the booker:

- `LeaseService.candidatesTx` (sessions, groups, waiting groups' holds) and
  `reserveForSdkLeaseTx` (SDK and MCP leases) gain one condition: no booking of the device whose
  quiet window is open, **the booker's own included**. In the window only the sweep (or the
  booker's plain reservation, below) may take the device, so the booker's own CI cannot make
  their slot late. *(My call; review question 3.)*
- `reserve` (plain reservations) refuses a device in someone else's open window; the booker may
  reserve it, and the sweep then extends that reservation (step 1).
- Plain reservations and SDK leases also refuse to be **made or extended** so that they would
  reach into someone else's window: `reserve` with `ttlMs`, `ReservationManager` extend (it calls
  `renew`), `SdkLeaseService.extend`; an SDK lease is also created with an `ends_at` that may not reach
  into a window. Answer 409 `booked` naming the slot's start. SDK heartbeats renew the
  reservation rows only up to the lease's `ends_at` (check in the code; cap there if not), so with
  these checks a heartbeating lease never reaches a window and heartbeats need no other change. Session
  ownership leases are renewed as today: a running test is never cut short.
- Ordering, so CI keeps flowing: in `candidatesTx`'s `ORDER BY`, a device with a booking (by
  someone else) starting within the next 2 hours sorts after one without. *(2 hours: my call.)*
- `xenon:udids` / `xenon:udid` naming only a device in someone else's quiet window: the request
  waits like any request for a busy device (no new error).

The 15 minutes is `XENON_BOOKING_QUIET_MINUTES` (default 15, 0..120). *(Env name: my call.)*

### At the slot's start

A sweep (every 30 s, on every Hub, `FOR UPDATE SKIP LOCKED` over due bookings, like
`ArtifactRetentionSweeper`) takes each booking in `scheduled` or `delayed` whose `starts_at` has
passed:

1. If the booker already holds a reservation on the device: extend it to the later of its own
   expiry and `ends_at` (`renew` sets `now + ttl`, so never shorten it), mark `active`, link the
   lease.
2. Else `LeaseService.reserve({ deviceId, reservedBy: booker, reservedByType, team, ttlMs: ends_at − now,
   note })`. On success mark `active`, link `lease_id`. The device goes `AVAILABLE → RESERVED`
   through the existing transition and `deviceCauseTx` cause `reservation.created` with the
   booking's id in the reason.
3. On failure, mark `delayed` with a reason, re-tried every sweep until `ends_at`:
   `in_use` (a test or cleanup), `offline` (not connected), `maintenance`, `quarantined`,
   `team_limit` (`TeamQuotaError`), `not_allowed` (taken off the pool since).
4. At `ends_at` a booking still `delayed` becomes `missed`.

The reservation lease expires at `ends_at` like any reservation (the existing sweep ends it and
cleanup follows); a delay never moves `ends_at`.

`active → ended` is worked out by the same sweep, not by LeaseService's free paths: an `active`
booking whose `lease_id` is no longer an ACTIVE lease (released, expired, ended by
`endOutsideOrgTx`) becomes `ended`, with its audit, live event and webhook, at most one sweep
late. LeaseService is not changed to know about bookings beyond the window condition.
*(My call; review question 4.)*

**Atomicity.** `LeaseService.reserve`/`renew` open their own transactions, so the sweep needs a
`LeaseService` method that takes a callback (or `*Tx` variants) to mark the booking and queue its
webhook in the grant's transaction, keeping `lockTeamsTx` before any device-row lock. `reserve`
gains a `deviceId` target: a booking names `Device.id`, and two rows may share a udid (XEN-104).
Step 1 makes a re-run after a crash harmless either way.

### Cancelling

`DELETE /xenon/api/v1/bookings/:id`: the booker, or anyone with `devices:maintain` (the release
rule of today's reservations). A `scheduled`/`delayed` booking becomes `cancelled`; an `active`
one also releases its reservation by `lease_id` (not by udid, so it never releases a different
reservation), through `ReservationManager`, so audit and cleanup are the usual ones.

### Reading

- `GET /xenon/api/v1/bookings?from&to&deviceId&mine` (`devices:read`): bookings overlapping the
  range (at most 31 days), for devices the caller may see (`TeamVisibility`; a booking on a hidden
  device is never listed, its booker always sees their own). Each item: id, device (id, udid,
  host, name, platform), booker id and display name, team, `startsAt`, `endsAt`, `state`,
  `delayReason`, `note`, `leaseId`.
- `GET /xenon/api/v1/bookings/:id`.
- `GET /xenon/api/v1/devices` items gain `nextBooking { id, startsAt, endsAt, bookedBy }` when one
  starts within 24 hours, so the Devices page can say "Booked 14:00".

### Telling people

Every state change of a booking (`scheduled → active | delayed | missed | cancelled | ended`) is:

- audited (`booking.create`, `booking.cancel`, `booking.start`, `booking.delay`, `booking.miss`);
- a live event on `GET /xenon/api/v1/events` (`booking.started`, `booking.delayed`,
  `booking.missed`), read by the existing poll;
- a webhook event (`booking_started`, `booking_delayed`, `booking_missed`) queued through
  `xenon_webhook_enqueue` in the same transaction;
- shown on the Reservations page (a delayed booking shows its reason in words).

## Data

```
device_bookings
  id               text pk
  organization_id  text not null
  device_id        text not null references "Device"(id) on delete cascade
  owner_type       text not null      -- user | service_account
  owner_id         text not null
  team_id          text null          -- the team named or resolved at booking, as for xenon:team
  starts_at        timestamptz not null
  ends_at          timestamptz not null
  state            text not null      -- scheduled | delayed | active | ended | missed | cancelled
  delay_reason     text null
  note             text null          -- ≤ 200 chars
  lease_id         text null          -- the RESERVATION lease while active
  created_at, updated_at timestamptz
  index (organization_id, starts_at)
  index (device_id, starts_at) where state in ('scheduled','delayed','active')
  index (state, starts_at)            -- the sweep
```

Overlap is enforced by checking under the device row lock, not by an exclusion constraint (no
`btree_gist` extension to add). *(My call.)* Finished bookings are kept; no retention for now
(small rows). Backup/restore needs nothing (ADR-0050: a new table needs nothing).

## Dashboard

The Reservations page (`web/src/screens/Reservations.tsx`) gains a **Calendar** view next to
today's list. Rows are devices the viewer can see (filter by platform, pool, search); columns are
hours of one day, or days of one week; a booking is a bar with the booker's name and its state in
words. Selecting an empty stretch opens the booking dialog with the times filled in; selecting a
bar shows it with Cancel when allowed. The Devices page's reserve dialog gets "Later…" to book a
slot instead.

```
 Calendar   Tue 3 Dec  ‹ ›   Day | Week          [ Platform ▾ ] [ Search ]
              08    09    10    11    12    13    14    15
 Pixel 8      ·     [ Asha ──────── ]     ·     ·     ·     ·
 Galaxy S9    ·     ·     ·     [ Tom · delayed: in use ]   ·
 iPhone 15    ·     ·     ·     ·     ·     [ Lee ─────── ]
```

Follows `docs/spec/design-system.md`: state colour only beside a word, tokens only, works at 375
and 768 px (the calendar scrolls inside its own box, never the page).

## Constraints from the repository

- Only `LeaseService` creates, renews or ends leases; lifecycle through `DeviceStateMachine`.
- New `/v1` routes: OpenAPI document, isolation-matrix row, route inventory.
- Lease and queue changes: `*.pg.spec.ts` against a real Postgres.
- Schema: migration + empty drift check.
- Docs: ADR-0057, feature catalogue (SCH-011 ✅), tasks (XEN-132 done), CHANGELOG, AGENTS.md
  (a short paragraph under Ownership/Sessions), api-contracts.

## Left to the builder

- Exact SQL of the quiet-window condition and where the ORDER BY term sits.
- Sweep class name and where it starts in `createHubServer` (lazy import, like the others).
- Calendar component structure; whether week view ships in the first cut if day view is solid.
- Test layout.

## Calls I made (for checking)

Limits (15 min – 8 h, 14 days ahead, 10 upcoming per person); quiet window 15 min with
`XENON_BOOKING_QUIET_MINUTES`; 2-hour "about to be booked" ordering; bootstrap key cannot book;
own bookings may not overlap; overlap by row lock; team limit warned at booking, enforced at
start; webhook and live events added; no retention for finished bookings. From the review:
booking refused when a known-end reservation or SDK lease reaches the window; the window
keeps the booker's own sessions off too; `ended` detected by the sweep; reserve by `Device.id`.
