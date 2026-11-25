// Words for health samples (docs/adr/0023), shared by the device card, device detail and Nodes.
import type { StateTone } from './primitives';

export const HEALTH_WARNING: Record<string, string> = {
  battery_low: 'Battery low',
  battery_hot: 'Battery hot',
  battery_failing: 'Battery failing',
  storage_low: 'Storage low',
  memory_low: 'Memory low',
  thermal_throttling: 'Thermal throttling',
  health_unreadable: 'Health unreadable',
};

export const DEGRADED_REASON: Record<string, string> = {
  host_disk_low: 'Disk almost full',
  host_memory_low: 'Memory low',
  host_overloaded: 'CPU overloaded',
  health_stale: 'No health report for 5 min',
};

/** Android thermal status, worst last; light and below need no attention. */
export const THERMAL: Record<string, { label: string; tone: StateTone }> = {
  none: { label: 'Normal', tone: 'ok' },
  light: { label: 'Light', tone: 'ok' },
  moderate: { label: 'Moderate', tone: 'warn' },
  severe: { label: 'Severe', tone: 'error' },
  critical: { label: 'Critical', tone: 'error' },
  emergency: { label: 'Emergency', tone: 'error' },
  shutdown: { label: 'Shutting down', tone: 'error' },
};

export const warningLabel = (w: string) => HEALTH_WARNING[w] ?? w;
export const degradedLabel = (r: string) => DEGRADED_REASON[r] ?? r;
