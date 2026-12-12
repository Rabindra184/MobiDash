/**
 * Health monitoring (XEN-105, docs/adr/0023): what the Hub keeps of a Node's health samples, and
 * the rules that turn them into a Node's `degraded` state and a device's warnings. Pure, so the
 * thresholds are tested without a database; the gateway stores, the routers read.
 */
import type { nodeProtocol } from '@xenon-device-management/core';

/** A Node is offline when its row says so, or when it has not heartbeated for this long. */
export const NODE_STALE_MS = 2 * 60_000;

/**
 * The one rule for "this Node is up", for the lab page, the metrics, the alerts and the gateway's
 * sweep of silent Nodes (docs/adr/0033). Good for several Hubs: every heartbeat is written.
 */
export function nodeIsUp(
  node: { status: string; lastHeartbeatAt: Date | null },
  now = Date.now(),
): boolean {
  return (
    node.status === 'ONLINE' &&
    node.lastHeartbeatAt !== null &&
    now - node.lastHeartbeatAt.getTime() <= NODE_STALE_MS
  );
}

/** As stored in `nodes.host_health` and served by GET /v1/nodes. */
export interface HostHealth {
  cpu_count?: number;
  load_1m?: number;
  memory_total_bytes?: number;
  memory_available_bytes?: number;
  disk_total_bytes?: number;
  disk_free_bytes?: number;
}

/** As stored in `Device.health` and served by GET /v1/devices: protocol v1's, minus the udid. */
export interface DeviceHealth {
  /** When the Node read it (its clock). */
  sampledAt: string;
  battery?: {
    level_percent: number;
    charging?: boolean;
    powered?: boolean;
    temperature_c?: number;
    condition?: NonNullable<nodeProtocol.BatteryHealth['condition']>;
  };
  storage?: { total_bytes: number; free_bytes: number };
  memory?: { total_bytes: number; available_bytes: number };
  thermal?: NonNullable<nodeProtocol.DeviceHealth['thermal']>;
  unsupported?: string[];
  error?: string;
}

/** Below this much free disk on its state volume a Node cannot take a recording or an app. */
export const HOST_DISK_FREE_MIN_BYTES = 5 * 1024 ** 3;
/** Below this share of memory available, the host swaps or kills processes (Appium, scrcpy). */
export const HOST_MEMORY_AVAILABLE_MIN_RATIO = 0.05;
/** One-minute load per CPU above this: the host cannot keep up with its streams. */
export const HOST_LOAD_PER_CPU_MAX = 2;
/**
 * A connected Node whose last sample is older than this has stopped sampling (a stuck `adb`, a
 * crashed task). Several Node sampling intervals, so one slow round is not reported.
 */
export const HEALTH_STALE_MS = 5 * 60_000;

export const DEVICE_BATTERY_LOW_PERCENT = 20;
export const DEVICE_STORAGE_FREE_MIN_BYTES = 1024 ** 3;
export const DEVICE_MEMORY_AVAILABLE_MIN_RATIO = 0.05;
export const DEVICE_BATTERY_HOT_C = 45;

export type NodeStatus = 'online' | 'degraded' | 'offline';

/** Why a Node is degraded; the dashboard words them. */
export type NodeDegradedReason =
  | 'host_disk_low'
  | 'host_memory_low'
  | 'host_overloaded'
  | 'health_stale';

/** Why a device's health deserves a look; shown beside the numbers, never used to pick devices. */
export type DeviceHealthWarning =
  | 'battery_low'
  | 'battery_hot'
  | 'battery_failing'
  | 'storage_low'
  | 'memory_low'
  | 'thermal_throttling'
  | 'health_unreadable';

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
const nonNegative = (n: unknown): number | undefined =>
  finite(n) && n >= 0 ? Math.floor(n) : undefined;

/** Keep only well-formed, in-range values, so a bad Node cannot store nonsense. */
export function sanitizeHost(host: nodeProtocol.HostHealth | undefined): HostHealth | null {
  if (!host) return null;
  const out: HostHealth = {};
  if (finite(host.cpu_count) && host.cpu_count >= 1) out.cpu_count = Math.floor(host.cpu_count);
  if (finite(host.load_1m) && host.load_1m >= 0) out.load_1m = host.load_1m;
  for (const key of [
    'memory_total_bytes',
    'memory_available_bytes',
    'disk_total_bytes',
    'disk_free_bytes',
  ] as const) {
    const v = nonNegative(host[key]);
    if (v !== undefined) out[key] = v;
  }
  return out;
}

export function sanitizeDevice(device: nodeProtocol.DeviceHealth, sampledAt: string): DeviceHealth {
  const rest = device;
  const out: DeviceHealth = { sampledAt };
  if (rest.battery && finite(rest.battery.level_percent)) {
    const b = rest.battery;
    out.battery = { level_percent: Math.min(100, Math.max(0, Math.round(b.level_percent))) };
    if (typeof b.charging === 'boolean') out.battery.charging = b.charging;
    if (typeof b.powered === 'boolean') out.battery.powered = b.powered;
    if (finite(b.temperature_c)) out.battery.temperature_c = b.temperature_c;
    if (b.condition) out.battery.condition = b.condition;
  }
  const pair = <T extends 'storage' | 'memory'>(key: T, a: string, b: string) => {
    const v = rest[key] as Record<string, unknown> | undefined;
    const total = nonNegative(v?.[a]);
    const part = nonNegative(v?.[b]);
    if (total !== undefined && part !== undefined) {
      (out as any)[key] = { [a]: total, [b]: Math.min(part, total) };
    }
  };
  pair('storage', 'total_bytes', 'free_bytes');
  pair('memory', 'total_bytes', 'available_bytes');
  if (rest.thermal) out.thermal = rest.thermal;
  if (rest.unsupported?.length) out.unsupported = rest.unsupported.slice(0, 8);
  if (rest.error) out.error = rest.error.slice(0, 200);
  return out;
}

/**
 * A Node's status: `offline` without a live connection on this Hub; `degraded` when it is
 * connected but its host is short of disk, memory or CPU, or it stopped sending samples. A Node
 * that never sent a sample (an older agent, sampling off) is `online`: no news is not bad news.
 */
export function nodeStatus(input: {
  connected: boolean;
  hostHealth: HostHealth | null | undefined;
  healthReportedAt: Date | null | undefined;
  now?: number;
}): { status: NodeStatus; reasons: NodeDegradedReason[] } {
  if (!input.connected) return { status: 'offline', reasons: [] };
  const reasons: NodeDegradedReason[] = [];
  const host = input.hostHealth;
  const now = input.now ?? Date.now();
  if (input.healthReportedAt && now - input.healthReportedAt.getTime() > HEALTH_STALE_MS) {
    reasons.push('health_stale');
  } else if (host) {
    if (finite(host.disk_free_bytes) && host.disk_free_bytes < HOST_DISK_FREE_MIN_BYTES) {
      reasons.push('host_disk_low');
    }
    if (
      finite(host.memory_total_bytes) &&
      finite(host.memory_available_bytes) &&
      host.memory_total_bytes > 0 &&
      host.memory_available_bytes / host.memory_total_bytes < HOST_MEMORY_AVAILABLE_MIN_RATIO
    ) {
      reasons.push('host_memory_low');
    }
    if (
      finite(host.load_1m) &&
      finite(host.cpu_count) &&
      host.cpu_count > 0 &&
      host.load_1m / host.cpu_count > HOST_LOAD_PER_CPU_MAX
    ) {
      reasons.push('host_overloaded');
    }
  }
  return { status: reasons.length ? 'degraded' : 'online', reasons };
}

export function deviceHealthWarnings(
  health: DeviceHealth | null | undefined,
): DeviceHealthWarning[] {
  if (!health) return [];
  const warnings: DeviceHealthWarning[] = [];
  const b = health.battery;
  if (b) {
    // A phone on a powered hub that still drains is the case worth flagging; one charging is not.
    if (b.level_percent < DEVICE_BATTERY_LOW_PERCENT && b.charging !== true) {
      warnings.push('battery_low');
    }
    if (finite(b.temperature_c) && b.temperature_c >= DEVICE_BATTERY_HOT_C) {
      warnings.push('battery_hot');
    }
    if (b.condition && b.condition !== 'good') warnings.push('battery_failing');
  }
  if (health.storage && health.storage.free_bytes < DEVICE_STORAGE_FREE_MIN_BYTES) {
    warnings.push('storage_low');
  }
  const m = health.memory;
  if (
    m &&
    m.total_bytes > 0 &&
    m.available_bytes / m.total_bytes < DEVICE_MEMORY_AVAILABLE_MIN_RATIO
  ) {
    warnings.push('memory_low');
  }
  if (health.thermal && !['none', 'light'].includes(health.thermal)) {
    warnings.push('thermal_throttling');
  }
  if (health.error && !b && !health.storage && !m) warnings.push('health_unreadable');
  return warnings;
}
