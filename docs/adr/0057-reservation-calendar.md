# ADR-0057: Reservation calendar (XEN-132, SCH-011)

Status: accepted, 2026-12-02. Related: ADR-0020 (pools), ADR-0038 (teams), ADR-0046 (team device
limits), ADR-0030 (SDK leases), ADR-0056 (fair scheduling).

## Context

A reservation could only start now (1, 2, 4 or 8 hours, or a number of milliseconds), so a person
who needs a phone at 09:00 had to grab it at 09:00 and hope a test was not on it. SCH-011 asks for
a calendar. Bookings are made by people, not by CI: few and long (an hour, a morning), so being
able to rely on the slot matters more than squeezing every minute out of the device.

Three things must hold: a running test is never ended, failed or taken over by a booking; a booker
never silently gets no device (a late or missed slot says so, and why); and ownership still changes
only through `LeaseService`, lifecycle only through `DeviceStateMachine`.

## Decision

A new table, `device_bookings` (`scheduled`, `delayed`, `active`, `ended`, `missed`, `cancelled`),
holds a named `Device.id`, its owner (user or service account), an optional team, `starts_at`,
`ends_at`, a note of up to 200 characters and, while active, the `lease_id` of the reservation. No
row of `device_leases` is future-dated.

- **Making one** (`POST /xenon/api/v1/bookings`, `reservations:own`; the bootstrap key cannot book,
  it has no actor). Checked in one transaction holding the device row: length 15 minutes to 8 hours,
  start at most 14 days ahead, at most 10 upcoming per owner per organisation, pool and team rules
  as for a reservation, no overlap with another booking including its quiet window
  (`overlaps_booking`). A slot already inside the quiet window needs a device grantable now
  (`busy`); a plain reservation or SDK lease of someone else's that reaches the window is `booked`.
  A team at its device limit is warned (`warnings: ['team_limit']`), not refused; the grant at the
  start enforces it.
- **The quiet window** (`XENON_BOOKING_QUIET_MINUTES`, default 15, 0 to 120): from
  `starts_at - quiet` until the booking ends, is cancelled or is missed, no session, group,
  waiting-group hold or SDK lease is granted the device, the booker's own included, so their CI
  cannot make their slot late. A plain reservation by someone else is refused; the booker may reserve
  it and the sweep extends that. Reservations and SDK leases are also refused when made or extended
  so as to reach into a window (`booked`). Session ownership leases are renewed as before: a
  running test is never cut short. For CI to keep flowing, `candidatesTx` sorts a device booked by
  someone else within the next 2 hours after one that is not.
  Every Hub must run with the same value: the window is checked by each Hub's own setting, so
  Hubs that differ grant or refuse the same device differently around a slot.
- **The start** is a sweep (`BookingSweeper`, every 30 s on every Hub, `FOR UPDATE SKIP LOCKED`).
  A due booking takes the booker's own reservation, extended to its end, or a new `RESERVATION` from
  `LeaseService.reserve` by `Device.id`; the booking is marked in the grant's transaction. If it
  cannot be granted it becomes `delayed` with a reason (`in_use`, `offline`, `maintenance`,
  `quarantined`, `team_limit`, `not_allowed`) and is retried every sweep; at `ends_at` it is `missed`.
  A booker who has left the organisation or been disabled (no membership, or a disabled user or
  service account; the rule API keys follow) is never started for: the booking is `missed` at
  once with reason `not_allowed`, since `LeaseService` checks pools, not membership.
  A delay never moves `ends_at`. The same sweep turns an `active` booking whose lease is no longer
  active into `ended`; `LeaseService` knows bookings only through the window condition.
- **Cancelling** (`DELETE /:id`): the booker, or anyone with `devices:maintain`. An active booking
  releases its reservation by lease id, never by udid, through `ReservationManager`.
- **Telling people**: audit `booking.create|cancel|start|delay|miss|end`; live events
  `booking.started|delayed|missed|ended|cancelled` on `/xenon/api/v1/events`; webhooks
  `booking_started|booking_delayed|booking_missed` queued in the changing transaction; `GET /devices`
  items carry `nextBooking` when one starts within 24 hours. Reading
  (`GET /bookings?from&to&deviceId&mine`, range at most 31 days) goes through `TeamVisibility`; a
  booker always sees their own.
- **Dashboard**: the Reservations page has a Calendar view (day and week) and the Devices page's
  reserve dialog has "Later...".

### Why not the alternatives

- **Slot ends what is running** (sessions ended `device_booked` at the start): a guaranteed slot
  with no idle window, but someone's test fails unexpectedly. Rejected: it breaks the first goal.
  It may return as an admin choice.
- **Future-dated rows in `device_leases`**: every lease query, the expiry sweep, fencing and
  backup/restore assume a lease is live now. Too risky in load-bearing code.

## Consequences

- Each slot costs others up to the quiet window of idle time, and a test still running at the start
  delays the slot (visibly, with a reason) rather than being interrupted.
- Overlap is enforced under the device row lock, not by an exclusion constraint (no `btree_gist`).
- `ended` is detected by the sweep, at most one sweep late.
- Finished bookings are kept; no retention for now. Backup and restore need nothing (ADR-0050).
- Known and left: a few milliseconds' race between the extend check and the renew can leave a rare
  late slot (shown as `delayed`); the sweep allows 1 s of slack against the strict window compare.
- Deleting a device removes its bookings (the foreign key cascades) with no booking event,
  webhook or audit record of its own; the device's removal is the record.
- The calendar filters by platform and searches by name only; it has no pool filter (left out of
  this change).
- Not built: booking by spec ("any iPhone 15"), recurring bookings, notifications by email or
  chat, booking through MCP or the CLI beyond what the OpenAPI document gives, project quotas (they
  stay with SCH-012: there are no projects).
