/**
 * Retention (docs/adr/0051): which artifact kinds expire, the Hub's defaults from the
 * environment, and the constants of the artifact lifecycle.
 */

/** Artifact kinds an organisation sets retention for. `app` is not one: builds never expire by age. */
export const RETAINED_KINDS = [
  'screenshot',
  'video',
  'device_log',
  'network_capture',
  'other',
] as const;
export type RetainedKind = (typeof RETAINED_KINDS)[number];

export const isRetainedKind = (kind: string): kind is RetainedKind =>
  (RETAINED_KINDS as readonly string[]).includes(kind);

/** Days per kind; 0 keeps forever. */
export type ArtifactRetention = Record<RetainedKind, number>;

/** The longest an organisation may keep an artifact kind, in days (ten years). */
export const MAX_ARTIFACT_DAYS = 3650;
/** The longest an organisation may name for its audit trail, in days (a hundred years). */
export const MAX_AUDIT_DAYS = 36500;

/** How long a FAILED row (rejected or abandoned upload) is kept, so its reason can be read. */
export const FAILED_KEEP_DAYS = 7;
/** After an upload URL expires, how long a PENDING row waits for `upload_complete` before it is abandoned. */
export const PENDING_GRACE_MS = 60 * 60_000;

export const DAY_MS = 86_400_000;

/** The kind's suffix in `XENON_ARTIFACT_RETENTION_<KIND>_DAYS`. */
const envName = (kind: RetainedKind) => `XENON_ARTIFACT_RETENTION_${kind.toUpperCase()}_DAYS`;

function days(name: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > MAX_ARTIFACT_DAYS) {
    throw new Error(
      `${name} must be a whole number of days from 0 (keep forever) to ${MAX_ARTIFACT_DAYS}`,
    );
  }
  return n;
}

/**
 * The Hub's default retention per kind: `XENON_ARTIFACT_RETENTION_<KIND>_DAYS`, else
 * `XENON_ARTIFACT_RETENTION_DAYS`, else 0 (keep forever, so an upgrade deletes nothing). A bad
 * value refuses to start.
 */
export function parseArtifactRetention(env: Record<string, string | undefined>): ArtifactRetention {
  const all = days('XENON_ARTIFACT_RETENTION_DAYS', env.XENON_ARTIFACT_RETENTION_DAYS, 0);
  const out = {} as ArtifactRetention;
  for (const kind of RETAINED_KINDS) out[kind] = days(envName(kind), env[envName(kind)], all);
  return out;
}

/** When something completed at `from` and kept `days` days expires; null keeps it. */
export function expiryAfter(from: Date, days: number): Date | null {
  return days > 0 ? new Date(from.getTime() + days * DAY_MS) : null;
}
