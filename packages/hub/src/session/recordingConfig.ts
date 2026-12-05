import type { RecordingLimits } from './LeasedSessionService';

const MIB = 1024 * 1024;
/** The Node writes MP4 files with 32-bit offsets; stay well under 4 GiB (ADR-0018). */
export const RECORDING_BYTES_LIMIT = 3500 * MIB;

function whole(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${name} must be a whole number from ${min} to ${max}`);
  }
  return n;
}

/**
 * Limits sent to a Node with a recorded lease. A recording is an artifact, so it is never larger
 * than `artifactMaxBytes`.
 */
export function parseRecordingLimits(
  env: Record<string, string | undefined>,
  artifactMaxBytes: number,
): RecordingLimits {
  const ceiling = Math.min(artifactMaxBytes, RECORDING_BYTES_LIMIT);
  return {
    maxBytes: Math.min(
      whole(env, 'XENON_RECORDING_MAX_BYTES', 1024 * MIB, MIB, RECORDING_BYTES_LIMIT),
      ceiling,
    ),
    maxSeconds: whole(env, 'XENON_RECORDING_MAX_SECONDS', 3600, 1, 24 * 3600),
    maxSize: whole(env, 'XENON_RECORDING_MAX_SIZE', 1280, 320, 4096),
    // scrcpy's own 8 Mbps filled the default 1 GiB in under 15 minutes (ADR-0018); 2 Mbps keeps
    // an hour, the default length, under it. Android only: an iPhone's recording joins the
    // lease's held capture and does not set its encoder.
    bitRate: whole(env, 'XENON_RECORDING_BIT_RATE', 2_000_000, 250_000, 20_000_000),
  };
}
