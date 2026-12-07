// The reservation calendar's rules (XEN-132): where a booking's bar sits on a day or a week, what a
// selected stretch books, and the words for states and refusals. No React and no `./api`, so it is
// tested on its own (test/dashboard/web-bookings.spec.ts).

export const BOOKING_STATES = [
  'scheduled',
  'delayed',
  'active',
  'ended',
  'missed',
  'cancelled',
] as const;
export type BookingState = (typeof BOOKING_STATES)[number];

export const DELAY_REASONS = [
  'in_use',
  'offline',
  'draining',
  'maintenance',
  'quarantined',
  'team_limit',
  'not_allowed',
] as const;

/** `GET /v1/bookings` item; times in epoch milliseconds. */
export interface Booking {
  id: string;
  deviceId: string;
  udid: string;
  host: string;
  deviceName: string | null;
  platform: string | null;
  ownerType: string;
  ownerId: string;
  /** Null when the booker is no longer in the organisation. */
  ownerName: string | null;
  teamId: string | null;
  startsAt: number;
  endsAt: number;
  state: BookingState;
  delayReason: string | null;
  note: string | null;
  leaseId: string | null;
}

const MIN = 60_000;
const HOUR = 60 * MIN;
export const DAY_MS = 24 * HOUR;
// The Hub's limits (BookingService); checked here only to say so before asking.
export const MIN_SLOT_MS = 15 * MIN;
export const MAX_SLOT_MS = 8 * HOUR;
export const MAX_AHEAD_MS = 14 * DAY_MS;
export const MAX_UPCOMING = 10;
/** States a booking can still be cancelled in (the Hub's CANCELLABLE). */
const OPEN: readonly BookingState[] = ['scheduled', 'delayed', 'active'];

export const localZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone;

const formatters = new Map<string, Intl.DateTimeFormat>();
function wallClock(t: number, tz: string) {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formatters.set(tz, f);
  }
  const p: Record<string, number> = {};
  for (const part of f.formatToParts(t)) {
    if (part.type !== 'literal') p[part.type] = Number(part.value);
  }
  return { y: p.year, mo: p.month, d: p.day, h: p.hour % 24, mi: p.minute, s: p.second };
}

/** How far the zone's wall clock is ahead of UTC at `t`. */
function offsetAt(t: number, tz: string): number {
  const w = wallClock(t, tz);
  return Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s) - Math.floor(t / 1000) * 1000;
}

/** The local midnight that begins the day `t` falls in, in `tz` (the viewer's zone by default). */
export function startOfDay(t: number, tz: string = localZone()): number {
  const w = wallClock(t, tz);
  const midnight = Date.UTC(w.y, w.mo - 1, w.d);
  // The offset at midnight can differ from the one at `t` on a day the clocks change.
  const guess = midnight - offsetAt(t, tz);
  return midnight - offsetAt(guess, tz);
}

/** The local midnight `n` days after `dayStart`; a day the clocks change is 23 or 25 hours. */
export function addDays(dayStart: number, n: number, tz: string = localZone()): number {
  return startOfDay(dayStart + n * DAY_MS + 12 * HOUR, tz);
}

export interface Bar {
  id: string;
  leftPct: number;
  widthPct: number;
  /** The booker, and the state in words unless it is simply booked. */
  label: string;
  state: BookingState;
  /** The booking began before, or runs past, the range shown. */
  continuesBefore: boolean;
  continuesAfter: boolean;
  booking: Booking;
}

export interface DeviceBars {
  deviceId: string;
  bars: Bar[];
}

export const bookerName = (b: Booking): string => b.ownerName ?? 'Former member';

/**
 * The bars of the bookings that touch [from, to), by device, each clipped to the range. A
 * cancelled booking freed its slot, so it is not drawn.
 */
export function layoutRange(bookings: Booking[], from: number, to: number): DeviceBars[] {
  const span = to - from;
  const rows = new Map<string, Bar[]>();
  const sorted = [...bookings].sort((a, b) => a.startsAt - b.startsAt || a.id.localeCompare(b.id));
  for (const b of sorted) {
    if (b.state === 'cancelled' || b.endsAt <= from || b.startsAt >= to) continue;
    const s = Math.max(b.startsAt, from);
    const e = Math.min(b.endsAt, to);
    const words = b.state === 'scheduled' ? '' : ` · ${stateLabel(b.state, b.delayReason)}`;
    const bar: Bar = {
      id: b.id,
      leftPct: ((s - from) / span) * 100,
      widthPct: ((e - s) / span) * 100,
      label: `${bookerName(b)}${words}`,
      state: b.state,
      continuesBefore: b.startsAt < from,
      continuesAfter: b.endsAt > to,
      booking: b,
    };
    const list = rows.get(b.deviceId);
    if (list) list.push(bar);
    else rows.set(b.deviceId, [bar]);
  }
  return [...rows].map(([deviceId, bars]) => ({ deviceId, bars }));
}

/** One day from `dayStart` (a local midnight) to the next, in the viewer's zone. */
export function layoutDay(
  bookings: Booking[],
  dayStart: number,
  tz: string = localZone(),
): DeviceBars[] {
  return layoutRange(bookings, dayStart, addDays(dayStart, 1, tz));
}

/**
 * The slot a selected stretch of a row asks for: snapped outward to `stepMin`, at least one step,
 * at most eight hours, inside the range. Percentages are of `spanMs` from `dayStart`.
 */
export function slotFromSelection(
  dayStart: number,
  x0Pct: number,
  x1Pct: number,
  stepMin = 15,
  spanMs = DAY_MS,
): { startsAt: number; endsAt: number } {
  const step = stepMin * MIN;
  const clamp = (p: number) => Math.min(100, Math.max(0, p));
  // Rounded to the millisecond first, so 12:00 exactly never ceils to 12:15.
  const at = (p: number) => Math.round((clamp(p) / 100) * spanMs);
  let a = Math.floor(at(Math.min(x0Pct, x1Pct)) / step) * step;
  let b = Math.ceil(at(Math.max(x0Pct, x1Pct)) / step) * step;
  if (b - a < step) {
    if (a + step <= spanMs) b = a + step;
    else a = b - step;
  }
  b = Math.min(b, a + MAX_SLOT_MS);
  return { startsAt: dayStart + a, endsAt: dayStart + b };
}

const REASON_WORDS: Record<string, string> = {
  in_use: 'device in use',
  offline: 'device offline',
  draining: 'Node draining',
  maintenance: 'device in maintenance',
  quarantined: 'device quarantined',
  team_limit: 'team at its device limit',
  not_allowed: 'booker no longer allowed',
};

const STATE_WORDS: Record<BookingState, string> = {
  scheduled: 'Booked',
  active: 'Started',
  delayed: 'Late',
  missed: 'Missed',
  ended: 'Ended',
  cancelled: 'Cancelled',
};

/** A state in words, with the reason it waited (or was missed) when there is one. */
export function stateLabel(state: BookingState, reason: string | null | undefined): string {
  const word = STATE_WORDS[state] ?? 'Unknown';
  const why = reason ? REASON_WORDS[reason] : undefined;
  return (state === 'delayed' || state === 'missed') && why ? `${word} — ${why}` : word;
}

/** The state colour a booking's bar and dot take; always drawn beside its words. */
export function stateTone(state: BookingState): 'held' | 'busy' | 'warn' | 'error' | 'off' {
  switch (state) {
    case 'scheduled':
      return 'held';
    case 'active':
      return 'busy';
    case 'delayed':
      return 'warn';
    case 'missed':
      return 'error';
    default:
      return 'off';
  }
}

/** What a refusal names (the dashboard's ApiError fields). */
export interface RefusalLike {
  status?: number;
  code?: string;
  detail?: string;
  permission?: string;
}

const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/;

export const shortWhen = (ms: number): string => {
  const d = new Date(ms);
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString()
    ? time
    : `${d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })} ${time}`;
};

const sentence = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

const PERMISSION_WORDS: Record<string, string> = {
  'reservations:own': 'to book devices',
  'devices:maintain': 'to cancel other people’s bookings',
  'devices:read': 'to see bookings',
};

function needsPermission(perm: string): string {
  const what = PERMISSION_WORDS[perm];
  return what ? `You need permission ${what} (${perm})` : `You need permission ${perm}`;
}

/**
 * A refused booking, reservation or cancel in words. `booked` means two things: from the
 * reserve-now route, someone's booking starts before the reservation would end; from a booking,
 * a known hold runs into the new slot's quiet window. Both carry the time only in the message.
 */
export function bookingErrorText(
  err: RefusalLike,
  fmt: (ms: number) => string = shortWhen,
): string {
  const detail = err.detail ?? '';
  const iso = detail.match(ISO)?.[0];
  switch (err.code) {
    case 'overlaps_booking': {
      // The Hub says whose booking and the quiet window only in its message.
      const who = /you have booked/i.test(detail)
        ? 'You have booked that device then'
        : 'Someone has booked that device then';
      const quiet = detail.match(/at least (\d+) minutes after/)?.[1];
      return quiet
        ? `${who}; a slot must start at least ${quiet} minutes after the previous booking ends`
        : who;
    }
    case 'busy':
      return 'The device is in use right now';
    case 'too_many_bookings':
      return `You already have ${MAX_UPCOMING} upcoming bookings`;
    case 'booked':
      if (iso && /held until/.test(detail)) {
        return `The device is held until ${fmt(Date.parse(iso))}, too close to the start`;
      }
      return iso
        ? `Someone has booked that device from ${fmt(Date.parse(iso))}`
        : 'Someone has booked that device';
    case 'bad_state': {
      const was = detail.match(/already (\w+)/)?.[1];
      return was
        ? `That booking has already ${was}`
        : 'That booking changed meanwhile; look again and retry';
    }
    case 'not_found':
      return 'That booking or device is gone, or hidden from you';
    case 'not_allowed': {
      if (/bootstrap/.test(detail))
        return 'You are signed in with the bootstrap key, which cannot book';
      const perm = detail.match(/needs permission ([\w:]+)/)?.[1];
      if (perm) return needsPermission(perm);
      return detail ? `You may not do that: ${detail}` : 'You may not do that';
    }
  }
  if (err.status === 403 && err.permission) return needsPermission(err.permission);
  if (detail) return sentence(detail);
  return 'The Hub refused the booking';
}

/** A booking's warning (201 `warnings`) in words; empty for one the dashboard does not know. */
export function warningText(w: string): string {
  return w === 'team_limit'
    ? 'Your team is at its device limit now, so the slot may start late'
    : '';
}

const pad = (n: number) => String(n).padStart(2, '0');
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

/**
 * The slot the dialog's date, start and end fields name, on the viewer's clock. An end at or
 * before the start is the next day (23:00 to 01:00).
 */
export function slotFromInputs(
  date: string,
  start: string,
  end: string,
): { startsAt: number; endsAt: number } | null {
  const d = DATE.exec(date);
  const s = TIME.exec(start);
  const e = TIME.exec(end);
  if (!d || !s || !e) return null;
  const [y, mo, day] = [Number(d[1]), Number(d[2]) - 1, Number(d[3])];
  const startsAt = new Date(y, mo, day, Number(s[1]), Number(s[2])).getTime();
  let endsAt = new Date(y, mo, day, Number(e[1]), Number(e[2])).getTime();
  if (endsAt <= startsAt) endsAt = new Date(y, mo, day + 1, Number(e[1]), Number(e[2])).getTime();
  return { startsAt, endsAt };
}

/** The dialog's fields for a slot, on the viewer's clock. */
export function inputsOf(startsAt: number, endsAt: number) {
  const s = new Date(startsAt);
  const e = new Date(endsAt);
  return {
    date: `${s.getFullYear()}-${pad(s.getMonth() + 1)}-${pad(s.getDate())}`,
    start: `${pad(s.getHours())}:${pad(s.getMinutes())}`,
    end: `${pad(e.getHours())}:${pad(e.getMinutes())}`,
  };
}

/** The Hub's limit a slot breaks, in words, or null. */
export function slotProblem(startsAt: number, endsAt: number, now: number): string | null {
  if (endsAt <= now) return 'That time has passed';
  if (endsAt - startsAt < MIN_SLOT_MS) return 'A booking is at least 15 minutes long';
  if (endsAt - startsAt > MAX_SLOT_MS) return 'A booking is at most 8 hours long';
  if (startsAt > now + MAX_AHEAD_MS) return 'Book at most 14 days ahead';
  return null;
}

/**
 * Whether to offer Cancel: an open booking, the viewer may book, and it is theirs or they may
 * maintain devices. The Hub decides again.
 */
export function mayCancel(
  b: Booking,
  actor: { type: string; id: string },
  can: (perm: string) => boolean,
): boolean {
  if (!OPEN.includes(b.state) || !can('reservations:own')) return false;
  const own = b.ownerType === actor.type && b.ownerId === actor.id;
  return own || can('devices:maintain');
}
