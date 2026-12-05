// A held device's network (docs/adr/0032): which controls the device's capabilities allow, and
// what to say about the Hub's answer. No React and no network.

export type NetworkProfile = 'Normal' | '4G' | '3G' | 'Edge' | 'Offline';

export const PROFILE_LABEL: Record<NetworkProfile, string> = {
  Normal: 'Normal',
  '4G': '4G',
  '3G': '3G',
  Edge: 'Edge (2G)',
  Offline: 'Offline',
};

/**
 * The profiles worth offering: the slow ones only where the device can be slowed without an app
 * under test, an emulator (`network.shaping` through its console; a real phone's shaping needs
 * the session's app), Offline where it can be taken offline. Empty when only Normal is left.
 */
export function offeredProfiles(
  capabilities: string[] | null,
  deviceType?: 'real' | 'emulator' | 'simulator',
): NetworkProfile[] {
  if (!capabilities) return [];
  const list: NetworkProfile[] = ['Normal'];
  if (deviceType === 'emulator' && capabilities.includes('network.shaping')) {
    list.push('4G', '3G', 'Edge');
  }
  if (capabilities.includes('network.offline')) list.push('Offline');
  return list.length > 1 ? list : [];
}

export const offersAirplane = (capabilities: string[] | null) =>
  !!capabilities?.includes('network.airplane');

export interface NetworkAnswer {
  airplane?: boolean;
  network?: {
    profile: NetworkProfile;
    appTraffic: 'shaped' | 'radios' | 'none';
    notApplied?: { reason: string; message: string };
  };
}

/** One sentence on what the device's network is now, from the Node's read-back. */
export function networkAnswerText(answer: NetworkAnswer): string {
  if (answer.airplane !== undefined) {
    return answer.airplane ? 'Airplane mode is on.' : 'Airplane mode is off.';
  }
  const n = answer.network;
  if (!n) return 'Changed.';
  if (n.profile === 'Normal') return 'Back to the normal network.';
  if (n.profile === 'Offline') return 'The device is offline: Wi-Fi and mobile data are off.';
  if (n.appTraffic === 'shaped')
    return `The device's network is slowed to ${PROFILE_LABEL[n.profile]}.`;
  return `${PROFILE_LABEL[n.profile]} was not applied${
    n.notApplied?.message ? `: ${n.notApplied.message}` : '.'
  }`;
}

/** What to say when the Hub refused; its own sentence otherwise. */
export function networkErrorText(
  code: string | undefined,
  detail: string | undefined,
  outcomeUnknown = false,
): string {
  // A timeout can come after the Node switched the radios: never say nothing changed.
  if (outcomeUnknown) {
    return "The device's Node did not answer in time, so the network may have changed: check the device or apply again.";
  }
  switch (code) {
    case 'airplane_on':
      return 'Airplane mode is on: turn it off first.';
    case 'no_record':
      return 'The device is still being prepared: try again in a moment.';
    case 'lease_not_held':
    case 'lease_not_current':
      return 'Control has ended.';
    case 'node_offline':
      return "The device's Node is not connected.";
    default:
      return detail || 'The network could not be changed.';
  }
}
