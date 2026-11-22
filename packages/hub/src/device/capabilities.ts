/**
 * Device capabilities (ADR-0019): what a device's Node will attempt on it. The Node reports them
 * per device; a Node too old to report any leaves them unknown (`null`), which is not the same as
 * none.
 */

/** Touches and keys on a live stream: the one capability with no command of its own. */
export const INPUT_CAPABILITY = 'screen.input';

/** The stored list, or null when the Node did not report one (or it cannot be read). */
export function parseCapabilities(stored: string | null | undefined): string[] | null {
  if (!stored) return null;
  try {
    const value = JSON.parse(stored);
    return Array.isArray(value) && value.every((v) => typeof v === 'string') ? value : null;
  } catch {
    return null;
  }
}

/**
 * Whether the device may be asked for `capability`. The Node must run it (`nodeRuns`, from its
 * `supported_commands`), and the device's list must be unknown or contain it.
 */
export function deviceSupports(
  stored: string | null | undefined,
  capability: string,
  nodeRuns = true,
): boolean {
  if (!nodeRuns) return false;
  const list = parseCapabilities(stored);
  return list === null || list.includes(capability);
}

/** Reads a device's stored list by its `id`; null when unknown. */
export type CapabilitiesOf = (deviceId: string) => Promise<string | null>;

export function capabilitiesReader(db: any): CapabilitiesOf {
  return async (deviceId) =>
    (
      await db.device.findUnique({
        where: { id: deviceId },
        select: { reportedCapabilities: true },
      })
    )?.reportedCapabilities ?? null;
}
