import { asksAppInstall } from './pluginCompat';
/**
 * Network profiles for Appium sessions (docs/adr/0032). The Hub delays every forwarded command by
 * the profile's latency; the Node applies what the device can take (`device.network`): radios
 * off for `Offline`, and for the others an emulator's throttling or, on a real Android phone, the
 * agent's VPN (docs/adr/0049). Every answer says what was really shaped, in the plugin's words.
 */

export const NETWORK_COMMAND = 'device.network';
/** The device capability `Offline` needs: Android over USB. */
export const OFFLINE_CAPABILITY = 'network.offline';

export const NETWORK_PROFILES = ['Normal', '4G', '3G', 'Edge', 'Offline'] as const;
export type NetworkProfile = (typeof NETWORK_PROFILES)[number];

/** The plugin's latencies: each forwarded command waits this long. */
const LATENCY_MS: Record<NetworkProfile, number> = {
  Normal: 0,
  '4G': 20,
  '3G': 100,
  Edge: 400,
  Offline: 0,
};

export const commandDelayMs = (profile: NetworkProfile) => LATENCY_MS[profile];

/**
 * A Node that lists this applies `automation.start`'s `network_profile` before Appium starts
 * (docs/adr/0049), so the app's first traffic is already shaped.
 */
export { NETWORK_AT_START_CAPABILITY as NETWORK_AT_START } from '../node-gateway/NodeGateway';

/**
 * A Node that lists this takes `loss_ppm` on `device.network` (and `network_loss_ppm` on
 * `automation.start`): UDP loss on the agent's VPN (docs/adr/0049).
 */
export { NETWORK_LOSS_CAPABILITY as NETWORK_LOSS } from '../node-gateway/NodeGateway';

/** The most packet loss a session may ask for, in percent: the agent's own limit. */
export const MAX_PACKET_LOSS_PERCENT = 50;

/** Profiles that shape app traffic, and so may carry packet loss. */
export const shapes = (profile: NetworkProfile) =>
  profile === '4G' || profile === '3G' || profile === 'Edge';

/**
 * A packet loss as asked (`xenon:packetLoss`, or `packetLoss` of `xenon: setNetworkProfile`): a
 * percent above 0 and at most 50, as parts per million; 0 for none (absent, null or 0); or a
 * refusal. A number, or a string of one, as capabilities often arrive.
 */
export function lossPpmOf(value: unknown, name: string): number | { refusal: string } {
  if (value === undefined || value === null) return 0;
  const percent =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^\s*\d+(\.\d+)?\s*$/.test(value)
        ? Number(value)
        : NaN;
  if (!Number.isFinite(percent) || percent < 0 || percent > MAX_PACKET_LOSS_PERCENT) {
    return {
      refusal: `${name} must be a percent from 0 to ${MAX_PACKET_LOSS_PERCENT} (got ${String(value).slice(0, 40)})`,
    };
  }
  const ppm = Math.round(percent * 10_000);
  // A loss asked for is never taken as none: the smallest the agent takes is 1 ppm.
  return percent > 0 && ppm === 0 ? 1 : ppm;
}

/**
 * The packet loss a session asked for (`xenon:packetLoss`, Xenon's own), in parts per million,
 * or a refusal. Only beside a profile that shapes (4G, 3G, Edge): on Normal nothing runs to drop
 * packets, and Offline has none to drop.
 */
export function requestedLoss(
  caps: Record<string, unknown>,
  profile: NetworkProfile | null,
): number | { refusal: string } {
  const loss = lossPpmOf(caps['xenon:packetLoss'], 'xenon:packetLoss');
  if (typeof loss === 'object' || loss === 0) return loss;
  if (!profile || !shapes(profile)) {
    return {
      refusal:
        'xenon:packetLoss needs xenon:networkProfile 4G, 3G or Edge: loss is added to a shaped network',
    };
  }
  return loss;
}

/**
 * The profile to send with `automation.start`, or null to apply it with `device.network` once
 * Appium is up (an older Node, iOS, Normal). Not when Appium installs the app during the create
 * (`appium:app`, `appium:fullReset`): a fresh install can get another uid than the one the VPN
 * was built for, and the app would run unshaped while the session said shaped.
 */
export function profileAtStart(
  profile: NetworkProfile | null,
  caps: Record<string, unknown>,
  platform: unknown,
  nodeAppliesAtStart: boolean,
): NetworkProfile | null {
  if (!profile || profile === 'Normal' || !nodeAppliesAtStart) return null;
  if (String(platform ?? '').toLowerCase() !== 'android') return null;
  // Every spelling Appium takes: prefixed or not, top level or inside appium:options.
  const fullReset = [caps, caps['appium:options'], caps['options']].some((source) => {
    if (!source || typeof source !== 'object' || Array.isArray(source)) return false;
    const s = source as Record<string, unknown>;
    return [s['appium:fullReset'], s.fullReset].some((v) => v === true || v === 'true');
  });
  return asksAppInstall(caps) || fullReset ? null : profile;
}

/**
 * Whether the start's answer settles the session's network: a Node that applied the profile
 * before Appium, unless the app was not installed yet then (Appium may have installed it since).
 */
export function settledAtStart(answer: { not_applied?: { reason?: string } } | undefined) {
  return !!answer && answer.not_applied?.reason !== 'app_not_installed';
}

export const isNetworkProfile = (value: unknown): value is NetworkProfile =>
  typeof value === 'string' && (NETWORK_PROFILES as readonly string[]).includes(value);

export const PROFILE_LIST = NETWORK_PROFILES.join(', ');

/** What a session's network is now, as `xenon: getNetworkProfile` answers it. */
export interface NetworkState {
  profile: NetworkProfile;
  appTraffic: 'shaped' | 'radios' | 'none';
  /** How app traffic is shaped, when it is: an emulator's console or the agent's VPN. */
  via?: 'console' | 'vpn';
  commandDelayMs: number;
  notApplied?: { reason: string; message: string };
  /**
   * The packet loss running, as the Node read it back from the agent (docs/adr/0049): UDP only,
   * each way. Absent when none runs.
   */
  packetLoss?: { percent: number; protocol: 'udp' };
  /** Why the packet loss the session asked for is not running. */
  packetLossNotApplied?: { reason: string; message: string };
}

export const NORMAL: NetworkState = { profile: 'Normal', appTraffic: 'none', commandDelayMs: 0 };

/**
 * The profile a session asked for (`xenon:networkProfile`, which pluginCompat fills from the
 * plugin's spellings): null when none, or a refusal for a name that is not one of the five.
 */
export function requestedProfile(
  caps: Record<string, unknown>,
): NetworkProfile | null | { refusal: string } {
  const value = caps['xenon:networkProfile'];
  if (value === undefined || value === null) return null;
  if (!isNetworkProfile(value)) {
    return {
      refusal: `xenon:networkProfile must be one of ${PROFILE_LIST} (got ${String(value).slice(0, 40)})`,
    };
  }
  return value;
}

/** Why `Offline` cannot be had here, or null when it can be asked of the device. */
export function offlineRefusal(platformName: unknown, networkTunnel: unknown): string | null {
  if (String(platformName ?? '').toLowerCase() === 'ios') {
    return 'The Offline network profile needs an Android device: an iPhone cannot be taken offline';
  }
  if (networkTunnel !== undefined && networkTunnel !== null) {
    return 'The Offline network profile cannot be used with xenon:networkTunnel';
  }
  return null;
}

/** The Node's answer to `device.network` as the plugin's outcome, with the loss asked for. */
export function stateOf(profile: NetworkProfile, result: any, lossAsked = 0): NetworkState {
  const traffic = result?.app_traffic;
  const state: NetworkState = {
    profile,
    appTraffic: traffic === 'shaped' || traffic === 'radios' ? traffic : 'none',
    commandDelayMs: commandDelayMs(profile),
  };
  // Only the Node says how, and only for traffic it says it shaped.
  if (state.appTraffic === 'shaped' && (result?.via === 'console' || result?.via === 'vpn')) {
    state.via = result.via;
  }
  const missing = result?.not_applied;
  if (missing && typeof missing.reason === 'string') {
    state.notApplied = { reason: missing.reason, message: String(missing.message ?? '') };
  }
  // Only what the Node read back runs; never the request.
  const running = result?.loss_ppm;
  if (state.appTraffic === 'shaped' && Number.isInteger(running) && running > 0) {
    state.packetLoss = { percent: running / 10_000, protocol: 'udp' };
  }
  if (lossAsked > 0 && running !== lossAsked) {
    const why = result?.loss_not_applied;
    state.packetLossNotApplied =
      why && typeof why.reason === 'string'
        ? { reason: why.reason, message: String(why.message ?? '') }
        : (state.notApplied ?? {
            reason: 'not_confirmed',
            message: "the device's Node did not report the packet loss running",
          });
  }
  return state;
}

/** A state whose packet loss, asked for, cannot run: says why beside the profile's own answer. */
export function lossNotApplied(
  state: NetworkState,
  lossAsked: number,
  reason: string,
  message: string,
): NetworkState {
  if (lossAsked === 0) return state;
  const { packetLoss: _dropped, ...rest } = state;
  return { ...rest, packetLossNotApplied: { reason, message } };
}

/** The loss part of a timeline note: what runs, or why what was asked does not. */
export function lossNote(n: NetworkState): string {
  if (n.packetLoss) return `, UDP loss ${n.packetLoss.percent}%`;
  if (n.packetLossNotApplied) return `, packet loss not applied (${n.packetLossNotApplied.reason})`;
  return '';
}

/** A profile only the Hub's delay can give: nothing on the device to change. */
export function delayOnly(profile: NetworkProfile, reason: string, message: string): NetworkState {
  return {
    profile,
    appTraffic: 'none',
    commandDelayMs: commandDelayMs(profile),
    ...(profile === 'Normal' ? {} : { notApplied: { reason, message } }),
  };
}

/**
 * The session's network once airplane mode went on (docs/adr/0049): the Node stops the agent's
 * VPN first and says so (`shaping_stopped`), and then app traffic is no longer shaped, whatever
 * the profile. Only the Node's word changes it; console throttling is not affected.
 */
export function afterAirplaneOn(state: NetworkState, answer: any): NetworkState {
  if (answer?.shaping_stopped !== true || state.appTraffic !== 'shaped' || state.via !== 'vpn') {
    return state;
  }
  return delayOnly(
    state.profile,
    'airplane_on',
    'airplane mode is on: the on-phone VPN that shaped app traffic was stopped, so commands are delayed only',
  );
}

/**
 * Whether the profile is asked of the device again once the session's airplane mode goes off:
 * nothing on the phone shapes again by itself. Not Normal (nothing to shape) and not Offline,
 * whose radios airplane mode leaves as they were.
 */
export const reshapesAfterAirplane = (state: NetworkState) =>
  state.profile !== 'Normal' && state.profile !== 'Offline';

/** The device capability airplane mode needs: Android 11 or later over USB (docs/adr/0032). */
export const AIRPLANE_CAPABILITY = 'network.airplane';

/**
 * Whether a session asked to start in airplane mode (`xenon:airplaneMode`, Xenon's own): true,
 * false (also when absent; false asks for nothing), or a refusal for anything but a boolean.
 */
export function requestedAirplane(caps: Record<string, unknown>): boolean | { refusal: string } {
  const value = caps['xenon:airplaneMode'];
  if (value === undefined || value === null || value === false || value === 'false') return false;
  if (value === true || value === 'true') return true;
  return { refusal: 'xenon:airplaneMode must be true or false' };
}

/** Why airplane mode cannot be had here, or null when it can be asked of the device. */
export function airplaneRefusal(platformName: unknown, networkTunnel: unknown): string | null {
  if (String(platformName ?? '').toLowerCase() === 'ios') {
    return "Airplane mode needs an Android device: nothing a Mac reaches switches an iPhone's";
  }
  if (networkTunnel !== undefined && networkTunnel !== null) {
    return 'Airplane mode cannot be used with xenon:networkTunnel: the tunnel would lose the phone';
  }
  return null;
}

/**
 * `xenon: setAirplaneMode`'s argument: `{ enabled }` or a bare value, a boolean or `'true'` /
 * `'false'` as the capability takes; null for anything else.
 */
export function airplaneArgument(args: unknown[]): boolean | null {
  const first: any = args[0];
  const value = first !== null && typeof first === 'object' ? first.enabled : first;
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  return null;
}
