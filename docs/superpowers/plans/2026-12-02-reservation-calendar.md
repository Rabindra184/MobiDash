# Reservation Calendar Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** People book a named device for a future slot; at the slot's start they hold it as an ordinary reservation, and no running test is ever interrupted.

**Architecture:** A `device_bookings` table plus an append-only `device_booking_events` log. `LeaseService` learns one rule (the quiet window: a booked device is granted to nobody whose hold would reach `starts_at − quiet`), expressed as a SQL fragment shared by every grant path. A `BookingSweeper` on every Hub turns due bookings into `RESERVATION` leases through `LeaseService.reserve`, records delays and misses, and notices ended ones. `/xenon/api/v1/bookings` and a Calendar view on the Reservations page sit on top.

**Tech Stack:** TypeScript, Express, Prisma schema + raw SQL on Postgres 16, mocha + chai + supertest (`*.pg.spec.ts` on a real Postgres), React dashboard (`packages/hub/web`).

**Spec:** `docs/superpowers/specs/2026-12-02-reservation-calendar-design.md` (read it; this plan argues from it).

## Global Constraints

- Only `LeaseService` creates, renews or ends leases; `lifecycle_state` changes only through `transition(...)`, with `deviceCauseTx`.
- Timestamps follow the schema's convention: Prisma `DateTime` (`timestamp(3)`, UTC), database clock `(now() AT TIME ZONE 'utc')`. The API speaks epoch milliseconds, like reservations.
- Limits: slot 15 min ≤ length ≤ 8 h; `startsAt` ≤ now + 14 days; `endsAt` > now; ≤ 10 upcoming (`scheduled`/`delayed`/`active`) bookings per owner per organisation; note ≤ 200 chars; list range ≤ 31 days.
- Quiet window: `XENON_BOOKING_QUIET_MINUTES`, default 15, accepted 0..120 (else default, with a warning log).
- "About to be booked" ordering horizon: 2 hours.
- Booking states: `scheduled | delayed | active | ended | missed | cancelled`. Delay reasons: `in_use | offline | maintenance | quarantined | team_limit | not_allowed`.
- Error codes: 400 `bad_request`; 403 `not_allowed`; 404 `not_found`; 409 `overlaps_booking`, `busy`, `booked`, `too_many_bookings`. Plain reservations and SDK leases refused for a window answer 409 with `booked` in the message / code.
- The bootstrap principal cannot book (403 `not_allowed`, "a booking needs a user or service account").
- Audit actions: `booking.create`, `booking.cancel`, `booking.start`, `booking.delay`, `booking.miss`, `booking.end`. Live event types: `booking.started`, `booking.delayed`, `booking.missed`, `booking.ended`, `booking.cancelled`. Webhook events (add, never rename): `booking_started`, `booking_delayed`, `booking_missed`.
- Every new `/xenon/api/v1` route: OpenAPI operation in `packages/cli/openapi/xenon-v1.yaml`, a row in `test/integration/isolation-matrix.pg.spec.ts`, route inventory green.
- UI: `docs/spec/design-system.md` checklist; tokens only; state colour only beside a word; no page-level sideways scroll at 375 and 768 px.
- Commit messages `type(scope): summary` with a body; no attribution lines.

## Review Focus

1. **A session already running when its device's quiet window opens** must keep its lease renewing to the end; the slot goes `delayed: in_use`, then `active` once cleanup returns the device. → Task 4 test `a test still running at the start delays the slot and is never ended`.
2. **The booker's reservation made by hand shortly before the slot** must be extended to `ends_at`, never shortened, and the booking becomes `active` on it. → Task 4 test `the booker's own earlier reservation is extended, not replaced`.
3. **Two Hubs sweeping at once** must start a booking exactly once (one lease, one `booking.start` audit, one webhook). → Task 4 test `two sweeps at once start a booking once`.
4. **Two people booking overlapping slots at the same moment**: exactly one succeeds, the other gets 409 `overlaps_booking`. → Task 2 test `concurrent overlapping bookings: one wins`.
5. **A device with two rows sharing a udid** (XEN-104): the sweep reserves the booked `Device.id`, not the other row. → Task 3 test `reserve by deviceId takes that row, not a twin`.

---

### Task 1: Schema and the quiet-window SQL fragment

**Files:**
- Modify: `packages/core/prisma/schema.prisma` (new models `DeviceBooking`, `DeviceBookingEvent`)
- Create: `packages/core/prisma/migrations/20261202120000_device_bookings/migration.sql`
- Create: `packages/hub/src/booking/window.ts`
- Test: `packages/hub/test/booking/window.spec.ts`

**Interfaces:**
- Produces:
  - Table `device_bookings` with the columns in the spec's Data section (`created_at`, `updated_at` too), FK `device_id → "Device"(id) ON DELETE CASCADE`; indexes `(organization_id, starts_at)`, `(device_id, starts_at) WHERE state IN ('scheduled','delayed','active')`, `(state, starts_at)`.
  - Table `device_booking_events (id bigserial pk, organization_id text, booking_id text references device_bookings on delete cascade, kind text, reason text null, at timestamp(3) default now-utc)`, index `(organization_id, id)`. Append-only by convention (no trigger needed).
  - `export const QUIET_MS_DEFAULT = 15 * 60_000; export const SOON_MS = 2 * 3_600_000;`
  - `export function bookingQuietMsFromEnv(env: NodeJS.ProcessEnv): number`
  - `export function bookedAheadSql(o: { device: string; horizonMs: string; quietMs: string; exceptOwnerType?: string; exceptOwnerId?: string }): string` — SQL boolean: an open (`scheduled`/`delayed`) booking of `device` whose `starts_at − quiet` is before `now + horizon` and whose `ends_at` is after now, owned by anyone except the given owner (when given). Arguments are SQL expressions/placeholders, like `poolAllows`.
  - `export function bookedSoonSql(device: string): string` — SQL boolean for the ORDER BY: an open booking starting within `SOON_MS`.

- [ ] **Step 1: Write failing unit tests** — `bookingQuietMsFromEnv` returns 900000 for unset, `'30'` → 1800000, `'0'` → 0, `'121'` / `'x'` → 900000; `bookedAheadSql({device:'d.id',horizonMs:'$2',quietMs:'$3'})` contains `device_bookings`, `d.id`, `$2`, `$3` and no owner clause; with `exceptOwnerType:'$4', exceptOwnerId:'$5'` it contains both.
- [ ] **Step 2: Run** `pnpm --filter @xenon/hub exec mocha --no-config -r ts-node/register test/booking/window.spec.ts` → FAIL (module not found).
- [ ] **Step 3: Add models, migration, `window.ts`.** Migration written by hand to match `prisma migrate diff`; the fragment mirrors `poolAllows` in `teams/access.ts` (string builder, placeholders passed in).
- [ ] **Step 4: Run** the spec → PASS; `pnpm --filter @xenon/core exec prisma generate`; with the test Postgres up, `SHADOW_DATABASE_URL=… pnpm --filter @xenon/core run prisma:drift-check` → empty.
- [ ] **Step 5: Commit** `feat(booking): device_bookings schema and quiet-window SQL (XEN-132)`.

### Task 2: BookingService — create, list, get, cancel (before the slot)

**Files:**
- Create: `packages/hub/src/booking/BookingService.ts`
- Test: `packages/hub/test/integration/bookings.pg.spec.ts`

**Interfaces:**
- Consumes: Task 1 tables and `bookedAheadSql`; `poolAllows` / `DeviceSetService.check` (team), `TeamVisibility.hiddenDeviceIds`, `audited`.
- Produces:
  - `export type BookingState = 'scheduled' | 'delayed' | 'active' | 'ended' | 'missed' | 'cancelled';`
  - `export interface Booking { id; deviceId; udid; host; deviceName: string | null; platform: string | null; ownerType; ownerId; ownerName: string | null; teamId: string | null; startsAt: number; endsAt: number; state: BookingState; delayReason: string | null; note: string | null; leaseId: string | null }`
  - `export class BookingError extends Error { constructor(readonly status: number, readonly code: string, message: string, readonly extra?: Record<string, unknown>) }`
  - `class BookingService { constructor(o: { db: any; visibility: TeamVisibility; audit?: AuditSink; quietMs: number; releaseLease: (orgId: string, leaseId: string, actor: Principal) => Promise<void> })`
  - `create(p: Principal, input: { deviceId: unknown; startsAt: unknown; endsAt: unknown; note?: unknown; team?: unknown }): Promise<{ booking: Booking; warnings: string[] }>`
  - `list(p: Principal, q: { from: number; to: number; deviceId?: string; mine?: boolean }): Promise<Booking[]>`
  - `get(p: Principal, id: string): Promise<Booking>` (404 when hidden or another organisation's)
  - `cancel(p: Principal, id: string): Promise<Booking>` — booker or `devices:maintain`; `scheduled`/`delayed` → `cancelled`; `active` → calls `releaseLease(orgId, leaseId, p)` then `cancelled`; finished states → 409 `bad_state`.
  - `nextBookings(orgId: string, deviceIds: string[], withinMs: number): Promise<Map<string, { id: string; startsAt: number; endsAt: number; bookedBy: string }>>`
  - `recordEvent(tx, booking: { id; organizationId }, kind: string, reason?: string | null): Promise<void>` (exported helper used by Task 4 too).

- [ ] **Step 1: Write failing tests** (FakeNode-free; seed devices with the helpers the reservations spec uses):
  - `books a free device for a later slot` → 201-shaped result, state `scheduled`, one `booking.create` audit, one `device_booking_events` row `created`.
  - `refuses bad slots` → each of: end ≤ start, 14 min, 8 h 1 min, start 14 days + 1 min ahead, end in the past → `BookingError` 400.
  - `hides another organisation's and a team-hidden device` → 404 for both.
  - `refuses a pooled device the caller is not in` → 403 `not_allowed`.
  - `refuses overlap including the quiet window` → booking A 10:00–11:00; B 11:10–12:00 → 409 `overlaps_booking` (B's window starts 10:55); B 11:15–12:00 → ok; same owner overlapping → 409.
  - `concurrent overlapping bookings: one wins` → `Promise.allSettled` of two overlapping creates by different users → exactly one fulfilled, the other 409 `overlaps_booking`.
  - `a slot starting within the window on a device in use is busy` → device with an OWNERSHIP lease, slot starting in 10 min → 409 `busy`; starting in 2 h → ok.
  - `a known-end hold reaching the window refuses the booking` → someone's reservation until now+3 h, slot at now+2 h → 409 `booked`; SDK lease (`sdk_leases.ends_at` now+3 h, its reservation row expiring in 90 s) → 409 `booked`; the booker's own reservation → ok.
  - `caps upcoming bookings` → 10 ok, 11th → 409 `too_many_bookings`.
  - `warns, does not refuse, a team at its limit` → `warnings` = `['team_limit']`.
  - `the bootstrap key cannot book` → 403.
  - `cancel` → owner ok; another engineer 403; an org_admin (`devices:maintain`) ok; cancelling `cancelled` → 409.
  - `list` → range overlap filter, `mine`, hidden devices left out, range > 31 days → 400.
- [ ] **Step 2: Run** with `XENON_TEST_DATABASE_URL` set → FAIL.
- [ ] **Step 3: Implement.** `create` runs one transaction: `SELECT … FROM "Device" WHERE id = $1 AND organization_id = $2 FOR UPDATE`, then the overlap query, the known-end-hold query (`device_leases` RESERVATION `ACTIVE` not owned by the caller with `expires_at`, and `sdk_leases` `GRANTED` members on the device with `ends_at`, against `startsAt − quiet`), the busy check (only when `startsAt − quiet ≤ now`: the device must be `AVAILABLE`/`CONNECTED`/no cleanup, or `RESERVED` by the caller), the upcoming count, the insert and `recordEvent(…,'created')`. Team resolution exactly as `ReservationManager.reserve` (`DeviceSetService.check`).
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(booking): book, list and cancel device slots (XEN-132)`.

### Task 3: The quiet window in every grant path

**Files:**
- Modify: `packages/hub/src/lease/LeaseService.ts` (`AcquireRequest`, `ReserveRequest`, `candidatesTx`, `reserve`, `reserveForSdkLeaseTx`, constructor)
- Modify: `packages/hub/src/reservation/ReservationManager.ts` (extend path)
- Modify: `packages/hub/src/lease/SdkLeaseService.ts` (`acquire` passes horizon; `extend` check)
- Modify: `packages/hub/src/server.ts` (`new LeaseService(db, { bookingQuietMs })`)
- Test: `packages/hub/test/integration/booking-window.pg.spec.ts`

**Interfaces:**
- Consumes: `bookedAheadSql`, `bookedSoonSql`, `QUIET_MS_DEFAULT`.
- Produces:
  - `constructor(db: LeaseDb, opts: { bookingQuietMs?: number } = {})` (default `QUIET_MS_DEFAULT`; every existing `new LeaseService(db)` keeps working).
  - `AcquireRequest.holdMs?: number` and `AcquireGroupRequest.holdMs?: number` — how long the grant is known to last (0 for sessions; the SDK lease's `durationMs`).
  - `ReserveRequest.deviceId?: string` (when set, used instead of `udid` to pick the row); `ReserveRequest.ignoreBookingId?: string` (the sweep's own booking does not block itself); `ReserveRequest.onReserved?: (tx: LeaseTx, r: AcquireResult) => Promise<void>` (runs inside the grant's transaction).
  - `export class BookedError extends Error { constructor(readonly deviceId: string, readonly startsAt: Date) }` thrown by `reserve` when only a booking blocks it (so `ReservationManager` can answer 409 `booked`).
  - `LeaseService.bookingBlocks(orgId: string, deviceId: string, untilMs: number, owner: { type: string; id: string }): Promise<Date | null>` — the start of the first other-owner booking whose window opens before now+untilMs; used by the extend paths.

- [ ] **Step 1: Write failing tests:**
  - `a session is not granted a device in someone's quiet window` → booking starting in 10 min; `acquire` for that udid → null; for the booker too → null.
  - `a session is granted another matching device before one booked soon` → two matching devices, one booked in 1 h → the other is granted; only the booked one free → it is granted (1 h > window).
  - `an SDK lease may not be granted into a window` → booking in 1 h; acquireGroup with `holdMs` 2 h → not that device; `holdMs` 30 min → granted.
  - `a plain reservation may not reach into someone's window` → booking in 1 h; `ReservationManager.reserve` 2 h → 409 message contains `booked`; 30 min → ok; the booker 2 h → ok.
  - `extending a reservation into a window is refused` → reserve 30 min, booking (other) in 1 h, extend to 2 h → `booked`; existing reservation unchanged.
  - `extending an SDK lease into a window is refused` → `SdkLeaseService.extend` → `SdkLeaseError` 409 `booked`; heartbeat still renews up to `ends_at`.
  - `a running session keeps renewing inside a window` → session lease granted; a booking created 2 h ahead, then its `starts_at` set to now+5 min (window open) → `renew` of the session lease succeeds.
  - `reserve by deviceId takes that row, not a twin` → two `Device` rows with one udid in the org, `reserve({ deviceId: second })` → lease on the second.
  - `onReserved runs in the grant's transaction` → callback throws → no lease, device still `AVAILABLE`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.** `candidatesTx`: `AND NOT ${bookedAheadSql({ device: 'd.id', horizonMs: $holdMs, quietMs: $quiet })}` inside the "free now" block (skipped with `$18` anyState), and `${bookedSoonSql('d.id')} ASC` in ORDER BY right after `OVER_QUOTA`. `reserve`: same fragment with the reserving owner excepted and `ignoreBookingId` excluded, horizon `ttlMs`; when the plain query finds nothing, a second probe tells "booked" from other reasons and throws `BookedError`. `reserveForSdkLeaseTx`: horizon from the request. `ReservationManager.reserveOrExtend`: before `renew`, `bookingBlocks(…, ttlMs)` → throw `Error('Device … is booked from <iso>')` (the router maps `booked` to 409); `BookedError` from `reserve` → same. `SdkLeaseService.extend`: before the UPDATE, `bookingBlocks` per member device with the new end → `SdkLeaseError(409, 'booked', …)`. Pass `holdMs: durationMs` from `SdkLeaseService` acquire paths.
- [ ] **Step 4: Run** this spec, then `reservations.pg.spec.ts`, `sdk-leases.pg.spec.ts`, `fair-queue.pg.spec.ts`, `team-device-limits.pg.spec.ts`, `lease*.pg.spec.ts` → PASS.
- [ ] **Step 5: Commit** `feat(lease): keep booked devices free in the quiet window (XEN-132)`.

### Task 4: BookingSweeper — start, delay, miss, end

**Files:**
- Create: `packages/hub/src/booking/BookingSweeper.ts`
- Modify: `packages/hub/src/webhooks/v1/events.ts` (three events, fields, samples)
- Modify: `packages/hub/src/server.ts` (lazy import, `start()` after `reservationManager.startSweep()`)
- Test: `packages/hub/test/integration/booking-sweeper.pg.spec.ts`

**Interfaces:**
- Consumes: `LeaseService.reserve({ deviceId, ignoreBookingId, onReserved })`, `LeaseService.renew`, `listActive`, `TeamQuotaError`, `recordEvent`, `enqueueWebhook`, `audited`/`AuditSink`, `SYSTEM_ACTOR`.
- Produces:
  - `class BookingSweeper { constructor(o: { db: any; leases: LeaseService; audit?: AuditSink; intervalMs?: number /* 30_000 */ }); start(): void; stop(): void; sweepOnce(): Promise<{ started: number; delayed: number; missed: number; ended: number }> }`
  - Webhook payload `BOOKING_FIELDS`: `bookingId, udid, deviceName, platform, bookedBy, startsAt, endsAt, state, reason` (ISO times).

- [ ] **Step 1: Write failing tests** (move time by writing `starts_at` in the past):
  - `a due booking on a free device starts` → state `active`, `lease_id` set to an ACTIVE RESERVATION owned by the booker with `expires_at` ≈ `ends_at`, device `RESERVED`, `device_events` cause `reservation.created`, audit `booking.start`, webhook row `booking_started`, event row `started`.
  - `a test still running at the start delays the slot and is never ended` → OWNERSHIP lease on the device → `delayed`/`in_use`, webhook `booking_delayed` once (a second sweep with the same reason adds nothing), session lease still ACTIVE and renewable; release it, device goes through cleanup to AVAILABLE, next sweep → `active`.
  - `delay reasons` → disconnected → `offline`; `MAINTENANCE` → `maintenance`; `QUARANTINED` → `quarantined`; team at limit → `team_limit`; booker removed from the pool → `not_allowed`.
  - `a booking still delayed at its end is missed` → `ends_at` past → `missed`, `booking_missed` webhook, audit `booking.miss`.
  - `the booker's own earlier reservation is extended, not replaced` → booker reserved by hand until `ends_at + 1 h` → `active` on that lease, `expires_at` unchanged; reserved until before `ends_at` → extended to `ends_at`.
  - `an active booking whose reservation went away ends` → release the lease → next sweep `ended`, audit `booking.end`, event `ended`.
  - `two sweeps at once start a booking once` → `Promise.all([a.sweepOnce(), b.sweepOnce()])` on two sweepers → one lease, one `booking.start`, one `booking_started` row.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.** Per run: claim due open bookings in a short transaction (`state IN ('scheduled','delayed') AND starts_at <= now … ORDER BY starts_at LIMIT 50 FOR UPDATE SKIP LOCKED`), then handle each one in its own work: (a) `ends_at <= now` → `missed`; (b) booker already holds a reservation on the device → `renew` to `max(own expiry, ends_at) − now`, mark `active`; (c) else `leases.reserve({ deviceId, reservedBy, reservedByType, team, ttlMs: ends_at − now, note, ignoreBookingId, onReserved: (tx) => mark active + recordEvent + enqueue webhook, guarded by `WHERE id=$1 AND state IN ('scheduled','delayed')` so a second sweeper's grant rolls back by throwing }`); `null`/`TeamQuotaError`/pool refusal → read the device and set `delayed` with the mapped reason (event + webhook only when the reason changed). Then: `active` bookings whose `lease_id` is not an ACTIVE lease → `ended`. Audit with `SYSTEM_ACTOR` like the retention sweeper.
- [ ] **Step 4: Run** → PASS; `test/webhooks` unit specs still PASS (events list).
- [ ] **Step 5: Commit** `feat(booking): start, delay, miss and end bookings on a sweep (XEN-132)`.

### Task 5: Routes, OpenAPI, isolation, live events, `nextBooking`

**Files:**
- Create: `packages/hub/src/routers/v1-booking.router.ts`
- Modify: `packages/hub/src/server.ts` (mount at `/xenon/api/v1/bookings`, lazy import)
- Modify: `packages/hub/src/routers/v1-device.router.ts` (items gain `nextBooking`, 24 h)
- Modify: `packages/hub/src/events/LiveEvents.ts` (read `device_booking_events` by id cursor like `device_events`; hidden devices left out)
- Modify: `packages/hub/src/routers/reservation.router.ts` (a `booked` refusal → 409 with `error: 'booked'`)
- Modify: `packages/cli/openapi/xenon-v1.yaml`
- Modify: `packages/hub/test/integration/isolation-matrix.pg.spec.ts`
- Test: `packages/hub/test/integration/bookings-api.pg.spec.ts`

**Interfaces:**
- Consumes: `BookingService`, `BookingError`.
- Produces (HTTP):
  - `GET /xenon/api/v1/bookings?from&to&deviceId&mine` (`devices:read`) → `{ bookings: Booking[] }`
  - `POST /xenon/api/v1/bookings` (`reservations:own`) → 201 `{ booking, warnings }`
  - `GET /xenon/api/v1/bookings/:id` (`devices:read`) → `{ booking }`
  - `DELETE /xenon/api/v1/bookings/:id` (`reservations:own`) → `{ booking }`
  - errors `{ error: code, message }`.
  - `GET /xenon/api/v1/devices` item: `nextBooking: { id, startsAt, endsAt, bookedBy } | null`.

- [ ] **Step 1: Write failing tests:** status codes for each route and error (201, 400, 403 viewer POST, 404 other org, 409 codes); CSRF needed with the cookie; `nextBooking` present within 24 h and null beyond; a live-events stream receives `booking.cancelled` after a DELETE; `/xenon/api/reservation/:udid/reserve` into a window → 409 `booked`; isolation-matrix rows for all four routes.
- [ ] **Step 2: Run** the new spec and `test/openapi/openapi-routes.spec.ts`, `test/auth/route-inventory.spec.ts` → FAIL.
- [ ] **Step 3: Implement** the router in the shape of `v1-sdk-lease.router.ts` (`fail` maps `BookingError`); OpenAPI operations with `x-xenon-permissions`, schemas `Booking`, `BookingCreate`; LiveEvents type union gains `{ type: 'booking.started' | 'booking.delayed' | 'booking.missed' | 'booking.ended' | 'booking.cancelled'; at; bookingId; deviceId; udid; deviceName; bookedBy; startsAt; endsAt; reason }`.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(api): /v1/bookings, nextBooking and booking live events (XEN-132)`.

### Task 6: Dashboard — Calendar view and "Later…"

**Files:**
- Create: `packages/hub/web/src/screens/BookingCalendar.tsx`, `packages/hub/web/src/bookingModel.ts`
- Modify: `packages/hub/web/src/screens/Reservations.tsx` (List | Calendar switch), `ReserveDialog` ("Now" | "Later…" with date, start, end), `packages/hub/web/src/screens/Devices.tsx` ("Booked 14:00" beside the state word from `nextBooking`)
- Test: `packages/hub/web/test/bookingModel.spec.ts` (or the web package's existing test location)

**Interfaces:**
- Consumes: Task 5 HTTP.
- Produces: `bookingModel.ts` pure functions — `layoutDay(bookings, dayStart: number, tz?: string): { deviceId; bars: { id; leftPct; widthPct; label; state }[] }[]`, `slotFromSelection(dayStart, x0Pct, x1Pct, stepMin = 15): { startsAt; endsAt }`, `stateLabel(state, reason): string` (e.g. `delayed: in_use` → "Late — device in use").

- [ ] **Step 1: Write failing unit tests** for `layoutDay` (a booking crossing midnight is clipped to the day; bars in the viewer's time zone), `slotFromSelection` (snaps to 15 min; minimum 15 min), `stateLabel` (every state and reason has words).
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** the model, then the Calendar (day and week; rows = visible devices with platform filter and search; the grid scrolls inside its own box; selecting an empty stretch opens `ReserveDialog` in "Later…" with the times; selecting a bar shows details and Cancel when the viewer is the booker or has `devices:maintain`; refresh on the live events stream's `booking.*`).
- [ ] **Step 4: Verify** — `pnpm --filter @xenon/hub build`; run the dashboard (`pnpm --filter @xenon/hub dev:web` against a local Hub), book a slot, see it on the Calendar, cancel it; light and dark; `document.documentElement.scrollWidth` equals the viewport at 375 and 768 px; screenshot for the PR.
- [ ] **Step 5: Commit** `feat(web): reservation calendar and booking later (XEN-132)`.

### Task 7: Documents and the full checks

**Files:**
- Create: `docs/adr/0057-reservation-calendar.md` (from the spec: context, decision A, rejected B and C, consequences)
- Modify: `docs/spec/feature-catalogue.md` (SCH-011 ✅ with ADR-0057; Scheduling and Total counts), `docs/spec/tasks.md` (XEN-132 done; project quotas noted as left with SCH-012), `docs/spec/api-contracts.md` (Bookings section, webhook events, live events), `CHANGELOG.md`, `AGENTS.md` (one paragraph after **Ownership**: bookings, quiet window, the sweep, `XENON_BOOKING_QUIET_MINUTES` in the Hub environment list)

- [ ] **Step 1: Write the documents.**
- [ ] **Step 2: Run the checks:** `pnpm lint`; `pnpm test`; the Postgres suites for leases, queue, reservations, SDK leases, bookings and the isolation matrix with `XENON_TEST_DATABASE_URL`; drift check → all PASS (the two known `lease-session-tracing` clock-skew specs excepted, named in the PR).
- [ ] **Step 3: Stop the test containers** (`docker stop xenon-test-pg`).
- [ ] **Step 4: Commit** `docs: reservation calendar (ADR-0057, SCH-011) (XEN-132)`.
