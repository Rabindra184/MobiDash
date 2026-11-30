/**
 * Whether a library build can go on a device (ADR-0039): an iOS simulator takes only a
 * simulator build (a zipped .app), an iPhone only a device build. Android is unaffected. The
 * Hub refuses a mismatch with 409 `wrong_target`; the dashboard does not offer it.
 */
export function buildFitsDevice(
  platform: string | null | undefined,
  buildTarget: 'device' | 'simulator',
  deviceType: string | null | undefined,
): boolean {
  if (platform !== 'ios') return true;
  return (deviceType === 'simulator') === (buildTarget === 'simulator');
}
