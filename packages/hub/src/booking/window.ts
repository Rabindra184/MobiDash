/** How long before a slot the device is held for its booker, unless the Hub says otherwise. */
export const QUIET_MS_DEFAULT = 15 * 60_000;
/** A booking starting within this counts as "soon" when ordering devices for others. */
export const SOON_MS = 2 * 3_600_000;

const QUIET_MINUTES_MAX = 120;

/**
 * The quiet window from `XENON_BOOKING_QUIET_MINUTES`: whole minutes, 0 to 120. Anything else
 * falls back to the default rather than refusing to start (the caller logs the warning).
 */
export function bookingQuietMsFromEnv(env: NodeJS.ProcessEnv): number {
  const raw = env.XENON_BOOKING_QUIET_MINUTES;
  if (raw === undefined || raw.trim() === '') return QUIET_MS_DEFAULT;
  if (!/^\d+$/.test(raw.trim())) return QUIET_MS_DEFAULT;
  const minutes = Number(raw.trim());
  return minutes <= QUIET_MINUTES_MAX ? minutes * 60_000 : QUIET_MS_DEFAULT;
}

/** Stored timestamps are UTC without a zone, matching what Prisma writes. */
const NOW = `(now() AT TIME ZONE 'utc')`;

/** Which bookings hold a device within a horizon; see `bookedAheadSql`. */
export interface BookedAhead {
  device: string;
  horizonMs: string;
  quietMs: string;
  exceptOwnerType?: string;
  exceptOwnerId?: string;
  /** This booking never counts: the sweep reserving for it must not be blocked by it. */
  exceptBookingId?: string;
}

function bookedAheadFrom(o: BookedAhead): string {
  const owner =
    o.exceptOwnerType !== undefined && o.exceptOwnerId !== undefined
      ? `AND NOT (xbk.owner_type = ${o.exceptOwnerType} AND xbk.owner_id = ${o.exceptOwnerId})`
      : '';
  const booking =
    o.exceptBookingId !== undefined
      ? `AND (${o.exceptBookingId}::text IS NULL OR xbk.id <> ${o.exceptBookingId})`
      : '';
  return `FROM device_bookings xbk
                   WHERE xbk.device_id = ${o.device}
                     AND xbk.state IN ('scheduled', 'delayed')
                     AND xbk.starts_at - (${o.quietMs}::bigint * interval '1 millisecond')
                         < ${NOW} + (${o.horizonMs}::bigint * interval '1 millisecond')
                     AND xbk.ends_at > ${NOW}
                     ${owner}
                     ${booking}`;
}

/**
 * SQL: an open booking (`scheduled` or `delayed`) of `device` is inside its quiet window within
 * `horizonMs` from now and has not ended, owned by anyone but the given owner. A device it is true
 * of is granted to no one else. Each argument is a SQL expression or placeholder, like
 * `poolAllows`; `horizonMs` and `quietMs` are millisecond counts.
 */
export function bookedAheadSql(o: BookedAhead): string {
  return `EXISTS (SELECT 1 ${bookedAheadFrom(o)})`;
}

/** SQL: the start of the first booking `bookedAheadSql` would find, or NULL when there is none. */
export function bookedAheadStartSql(o: BookedAhead): string {
  return `(SELECT min(xbk.starts_at) ${bookedAheadFrom(o)})`;
}

/** SQL for ORDER BY: `device` has an open booking starting within `SOON_MS`, so others take it last. */
export function bookedSoonSql(device: string): string {
  return `EXISTS (SELECT 1 FROM device_bookings xbs
                   WHERE xbs.device_id = ${device}
                     AND xbs.state IN ('scheduled', 'delayed')
                     AND xbs.starts_at < ${NOW} + (${SOON_MS} * interval '1 millisecond')
                     AND xbs.ends_at > ${NOW})`;
}
