/* REST client for the Xenon dashboard.
   Wraps `/xenon/api/*` calls, adds the API key header from localStorage,
   and exposes a tiny `useResource` hook for React data fetching.

   Shape adapters normalise backend responses to the flatter shape the
   screens expect (see mockdata.ts for the canonical shape). */

import { useCallback, useEffect, useRef, useState } from 'react';

import type {
  AppRecord,
  DashboardBuild,
  DashboardDevice,
  DashboardNode,
  NodeStatus,
  Platform,
  Reservation,
  Session,
  SessionStatus,
  Webhook,
} from './types';

const API_BASE = '/xenon/api';
const API_KEY_STORAGE_KEY = 'xenon.apiKey';
const POLL_INTERVAL_MS = 5000;

// ───────── Transport ─────────
export function getApiKey(): string | null {
  try {
    return localStorage.getItem(API_KEY_STORAGE_KEY) || null;
  } catch {
    return null;
  }
}

export function setApiKey(key: string | null | undefined): void {
  try {
    if (key) localStorage.setItem(API_KEY_STORAGE_KEY, key);
    else localStorage.removeItem(API_KEY_STORAGE_KEY);
  } catch {
    /* no-op in private mode */
  }
}

// Event name the LoginGate listens for to return to the login screen when
// the stored key has been rejected (REST 401 or socket UNAUTHORIZED).
export const UNAUTH_EVENT = 'xenon:unauthorized';

export function clearApiKeyAndSignalUnauth(): void {
  setApiKey(null);
  try {
    window.dispatchEvent(new Event(UNAUTH_EVENT));
  } catch {
    /* ssr */
  }
}

export interface ApiError extends Error {
  status?: number;
}

export async function apiFetch<T = unknown>(path: string, opts: RequestInit = {}): Promise<T> {
  const key = getApiKey();
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...((opts.headers as Record<string, string> | undefined) || {}),
  };
  if (key) headers['X-Xenon-API-Key'] = key;
  const res = await fetch(`${API_BASE}${path}`, { ...opts, headers });
  if (!res.ok) {
    if (res.status === 401) clearApiKeyAndSignalUnauth();
    const msg = await res.text().catch(() => res.statusText);
    const err: ApiError = new Error(`${res.status} ${msg || res.statusText}`);
    err.status = res.status;
    throw err;
  }
  return res.json() as Promise<T>;
}

// ───────── Shape adapters ─────────
function regionFromHost(host: string | null | undefined): string | null {
  // farm-04.nyc.xenon → nyc
  if (!host) return null;
  const parts = host.split('.');
  return parts.length >= 2 ? parts[1] : null;
}

interface RawNode {
  nodeId: string;
  host: string;
  lastHeartbeat?: string | number | null;
  deviceCount?: number | null;
  isDead?: boolean;
}

function adaptNode(raw: RawNode): DashboardNode {
  const last = raw.lastHeartbeat ? new Date(raw.lastHeartbeat).getTime() : 0;
  const ageSec = last ? Math.max(0, Math.round((Date.now() - last) / 1000)) : 9999;
  const status: NodeStatus = raw.isDead ? 'offline' : ageSec > 30 ? 'degraded' : 'healthy';
  return {
    id: raw.nodeId,
    host: raw.host,
    region: regionFromHost(raw.host),
    heartbeat_age: ageSec,
    device_count: raw.deviceCount ?? 0,
    devices_busy: null,
    uptime_hr: null,
    version: null,
    cpu: null,
    mem: null,
    status,
    connected_at: null,
  };
}

interface RawDevice {
  udid: string;
  nodeId?: string | null;
  name?: string | null;
  platform?: string | null;
  version?: string | null;
  status?: string | null;
  nodeHost?: string | null;
  host?: string | null;
  batteryLevel?: number | null;
  thermalStatus?: string | null;
  tags?: string | string[] | null;
  sessionId?: string | null;
  reservedBy?: string | null;
}

function adaptDevice(raw: RawDevice): DashboardDevice {
  const platform = String(raw.platform ?? '').toLowerCase();
  const statusStr = String(raw.status ?? 'free').toLowerCase();
  const status = statusStr as DashboardDevice['status'];
  const tags: string[] =
    typeof raw.tags === 'string'
      ? raw.tags
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean)
      : Array.isArray(raw.tags)
        ? raw.tags
        : [];
  return {
    id: `${raw.udid}_${raw.nodeId ?? ''}`,
    udid: raw.udid,
    name: raw.name ?? raw.udid,
    platform: (platform === 'ios' ? 'ios' : 'android') as Platform,
    version: raw.version ?? '',
    status,
    node_id: raw.nodeId ?? null,
    node_host: raw.nodeHost ?? raw.host ?? null,
    battery: raw.batteryLevel ?? null,
    thermal: raw.thermalStatus ?? null,
    tags,
    current_session: raw.sessionId ?? null,
    reserved_by: raw.reservedBy ?? null,
  };
}

interface RawSession {
  id: string;
  name?: string | null;
  status?: string | null;
  buildId?: string | null;
  build?: { name?: string | null } | null;
  deviceUdid?: string | null;
  deviceName?: string | null;
  devicePlatform?: string | null;
  deviceVersion?: string | null;
  startTime?: string | number | null;
  endTime?: string | number | null;
  failureCategory?: string | null;
  desiredCapabilities?: string | null;
  failureReason?: string | null;
  aiAnalysis?: string | null;
}

function adaptSession(raw: RawSession): Session {
  const started = raw.startTime ? new Date(raw.startTime).getTime() : Date.now();
  const ended = raw.endTime ? new Date(raw.endTime).getTime() : null;
  const duration = ended ? ended - started : Math.max(0, Date.now() - started);
  const statusStr = String(raw.status ?? 'pending').toLowerCase();
  const status = statusStr as SessionStatus;
  const platformStr = String(raw.devicePlatform ?? '').toLowerCase();
  const device_platform: Platform = platformStr === 'ios' ? 'ios' : 'android';
  return {
    id: raw.id,
    title: raw.name ?? raw.id,
    status,
    build_id: raw.buildId ?? null,
    build_name: raw.build?.name ?? null,
    device_id: raw.deviceUdid ?? null,
    device_name: raw.deviceName ?? raw.deviceUdid ?? '',
    device_platform,
    device_version: raw.deviceVersion ?? '',
    node_host: null,
    duration_ms: duration,
    started_at: started,
    healing_count: 0,
    failure_category: raw.failureCategory ?? null,
    commands_count: 0,
    commands_failed: 0,
    author: null,
    capabilities: (safeJson(raw.desiredCapabilities) as Record<string, unknown> | null) ?? {},
    failure_reason: raw.failureReason ?? null,
    ai_analysis: raw.aiAnalysis ?? null,
  };
}

interface RawBuild {
  id: string;
  name?: string | null;
  status?: string | null;
  sessionCount?: number | null;
  total?: number | null;
  passedCount?: number | null;
  passed?: number | null;
  failedCount?: number | null;
  failed?: number | null;
  startTime?: string | number | null;
  endTime?: string | number | null;
}

function adaptBuild(raw: RawBuild): DashboardBuild {
  const total = raw.sessionCount ?? raw.total ?? 0;
  const passed = raw.passedCount ?? raw.passed ?? 0;
  const failed = raw.failedCount ?? raw.failed ?? 0;
  return {
    id: raw.id,
    name: raw.name ?? raw.id,
    app: raw.name?.split(' · ')[0] ?? raw.name ?? '',
    branch: raw.name?.split(' · ')[1] ?? '',
    status: String(raw.status ?? 'running').toLowerCase(),
    total,
    passed,
    failed,
    running: Math.max(0, total - passed - failed),
    pass_rate: total > 0 ? +((passed / total) * 100).toFixed(1) : 0,
    duration_ms:
      raw.endTime && raw.startTime
        ? new Date(raw.endTime).getTime() - new Date(raw.startTime).getTime()
        : null,
    started_at: raw.startTime ? new Date(raw.startTime).getTime() : null,
    commit: null,
    author: null,
    tags: [],
  };
}

interface RawWebhook {
  id: string;
  url: string;
  events?: string[] | string | null;
  active?: boolean | null;
  ok_24h?: number | null;
  fail_24h?: number | null;
}

function adaptWebhook(raw: RawWebhook): Webhook {
  const events: string[] = Array.isArray(raw.events)
    ? raw.events
    : typeof raw.events === 'string'
      ? ((safeJson(raw.events) as string[] | null) ?? [])
      : [];
  return {
    id: raw.id,
    url: raw.url,
    events,
    active: !!raw.active,
    ok_24h: raw.ok_24h ?? 0,
    fail_24h: raw.fail_24h ?? 0,
  };
}

function safeJson(v: unknown): unknown {
  if (!v || typeof v !== 'string') return null;
  try {
    return JSON.parse(v);
  } catch {
    return null;
  }
}

interface RawReservation {
  udid: string;
  name?: string | null;
  platform?: string | null;
  version?: string | null;
  reservedBy: string;
  reservedUntil: number;
  reservationReason?: string | null;
  remainingMs?: number | null;
}

function adaptReservation(raw: RawReservation): Reservation {
  const platformStr = String(raw.platform ?? '').toLowerCase();
  const platform: Platform | null =
    platformStr === 'ios' ? 'ios' : platformStr === 'android' ? 'android' : null;
  const remainingMs = raw.remainingMs ?? Math.max(0, raw.reservedUntil - Date.now());
  return {
    udid: raw.udid,
    name: raw.name ?? raw.udid,
    platform,
    version: raw.version ?? null,
    reservedBy: raw.reservedBy,
    reservedUntil: raw.reservedUntil,
    remainingMs,
    reservationReason: raw.reservationReason ?? null,
  };
}

interface RawAppRecord {
  id: string;
  name: string;
  filename: string;
  platform?: string | null;
  version?: string | null;
  packageName?: string | null;
  size: number;
  md5?: string | null;
  createdAt: string | number;
}

function adaptApp(raw: RawAppRecord): AppRecord {
  const platformStr = String(raw.platform ?? '').toLowerCase();
  const platform: Platform | null =
    platformStr === 'ios' ? 'ios' : platformStr === 'android' ? 'android' : null;
  return {
    id: raw.id,
    name: raw.name,
    filename: raw.filename,
    platform,
    version: raw.version ?? null,
    packageName: raw.packageName ?? null,
    size: raw.size,
    md5: raw.md5 ?? null,
    createdAt: new Date(raw.createdAt).getTime(),
  };
}

// ───────── Fetchers ─────────
export const fetchNodes = (): Promise<DashboardNode[]> =>
  apiFetch<RawNode[]>('/nodes').then((r) => r.map(adaptNode));
export const fetchDevices = (): Promise<DashboardDevice[]> =>
  apiFetch<RawDevice[]>('/devices').then((r) => r.map(adaptDevice));
export const fetchSessions = (): Promise<Session[]> =>
  apiFetch<RawSession[]>('/dashboard/session').then((r) => r.map(adaptSession));
export const fetchBuilds = (): Promise<DashboardBuild[]> =>
  apiFetch<RawBuild[]>('/dashboard/build').then((r) => r.map(adaptBuild));
export const fetchWebhooks = (): Promise<Webhook[]> =>
  apiFetch<RawWebhook[]>('/webhooks').then((r) => r.map(adaptWebhook));

export const fetchReservations = (): Promise<Reservation[]> =>
  apiFetch<{ reservations: RawReservation[] }>('/reservation').then((r) =>
    (r.reservations ?? []).map(adaptReservation),
  );

export const fetchApps = (): Promise<AppRecord[]> =>
  apiFetch<RawAppRecord[]>('/apps').then((r) => r.map(adaptApp));

interface RawSessionLog {
  id: string;
  commandName?: string | null;
  url: string;
  method: string;
  title?: string | null;
  subtitle?: string | null;
  body?: string | null;
  response?: string | null;
  isSuccess?: boolean | null;
  isError?: boolean;
  isHealed?: boolean;
  originalSelector?: string | null;
  healedSelector?: string | null;
  duration?: number | null;
  createdAt: string | number;
}

function adaptSessionLog(raw: RawSessionLog, idx: number): import('./types').CommandLogEntry {
  const kind: 'ok' | 'error' | 'heal' = raw.isError ? 'error' : raw.isHealed ? 'heal' : 'ok';
  const ts = new Date(raw.createdAt).toISOString().slice(11, 23);
  let status = 200;
  if (raw.response) {
    const m = raw.response.match(/"status"\s*:\s*(\d+)/);
    if (m) status = Number(m[1]);
  }
  if (raw.isError && status === 200) status = 500;
  return {
    idx,
    ts,
    method: raw.method,
    path: raw.url,
    name: raw.commandName ?? raw.title ?? '?',
    status,
    duration_ms: raw.duration ?? 0,
    arg: raw.originalSelector ?? raw.subtitle ?? null,
    note: raw.healedSelector ?? null,
    kind,
    tier: null,
  };
}

export const fetchSessionCommandLog = (
  sessionId: string,
): Promise<import('./types').CommandLogEntry[]> =>
  apiFetch<RawSessionLog[]>(`/dashboard/session/${encodeURIComponent(sessionId)}/session_log`).then(
    (r) => r.map(adaptSessionLog),
  );

// ───────── Global sidebar counts ─────────
// Polls every 5s. Endpoints that 4xx/5xx silently become null so the sidebar
// stays stable; a single failed fetch never crashes the shell.
export interface SidebarCounts {
  sessions: number | null;
  builds: number | null;
  devices: number | null;
  nodes: number | null;
  reservations: number | null;
  apps: number | null;
  webhooks: number | null;
}

const EMPTY_COUNTS: SidebarCounts = {
  sessions: null,
  builds: null,
  devices: null,
  nodes: null,
  reservations: null,
  apps: null,
  webhooks: null,
};

async function countOf<T>(fetcher: () => Promise<T[]>): Promise<number | null> {
  try {
    return (await fetcher()).length;
  } catch {
    return null;
  }
}

export function useSidebarCounts(pollMs = POLL_INTERVAL_MS): SidebarCounts {
  const [counts, setCounts] = useState<SidebarCounts>(EMPTY_COUNTS);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      const [sessions, builds, devices, nodes, reservations, apps, webhooks] = await Promise.all([
        countOf(fetchSessions),
        countOf(fetchBuilds),
        countOf(fetchDevices),
        countOf(fetchNodes),
        countOf(fetchReservations),
        countOf(fetchApps),
        countOf(fetchWebhooks),
      ]);
      if (!cancelled) setCounts({ sessions, builds, devices, nodes, reservations, apps, webhooks });
    };
    load();
    const t = pollMs > 0 ? setInterval(load, pollMs) : null;
    return () => {
      cancelled = true;
      if (t) clearInterval(t);
    };
  }, [pollMs]);

  return counts;
}

// ───────── Mutations ─────────
export const reserveDevice = (
  udid: string,
  body: { reservedBy: string; duration: number; reason?: string | null },
): Promise<void> =>
  apiFetch(`/reservation/${encodeURIComponent(udid)}/reserve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).then(() => undefined);

export const releaseReservation = (udid: string): Promise<void> =>
  apiFetch(`/reservation/${encodeURIComponent(udid)}/release`, {
    method: 'POST',
  }).then(() => undefined);

export const deleteApp = (id: string): Promise<void> =>
  apiFetch(`/apps/${encodeURIComponent(id)}`, { method: 'DELETE' }).then(() => undefined);

export async function uploadApp(file: File): Promise<AppRecord> {
  const key = getApiKey();
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (key) headers['X-Xenon-API-Key'] = key;
  const body = new FormData();
  body.append('app', file);
  const res = await fetch(`${API_BASE}/apps`, { method: 'POST', headers, body });
  if (!res.ok) {
    if (res.status === 401) clearApiKeyAndSignalUnauth();
    throw new Error(`Upload failed: ${res.status} ${res.statusText}`);
  }
  return adaptApp((await res.json()) as RawAppRecord);
}

// ───────── Hook: useResource(fn, opts) ─────────
// Polls on interval, exposes { data, loading, error, refetch }.
// Falls back to [] on error so screens don't crash.

export interface UseResourceOptions<T> {
  pollMs?: number;
  enabled?: boolean;
  initial?: T[];
}

export interface UseResourceResult<T> {
  data: T[];
  loading: boolean;
  error: Error | null;
  refetch: () => void;
}

export function useResource<T>(
  fn: () => Promise<T[]>,
  { pollMs = POLL_INTERVAL_MS, enabled = true, initial = [] as T[] }: UseResourceOptions<T> = {},
): UseResourceResult<T> {
  const [data, setData] = useState<T[]>(initial);
  const [loading, setLoading] = useState<boolean>(enabled);
  const [error, setError] = useState<Error | null>(null);
  const fnRef = useRef(fn);
  fnRef.current = fn;

  const load = useCallback(async () => {
    if (!enabled) return;
    try {
      const result = await fnRef.current();
      setData(result);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      setLoading(false);
    }
  }, [enabled]);

  useEffect(() => {
    if (!enabled) return;
    load();
    if (pollMs > 0) {
      const t = setInterval(load, pollMs);
      return () => clearInterval(t);
    }
    return undefined;
  }, [load, pollMs, enabled]);

  return { data, loading, error, refetch: load };
}

// ───────── Remote control (v1 path) ─────────
export interface FarmDevice {
  id: string;
  udid: string;
  name: string | null;
  platform: string | null;
  osVersion: string | null;
  /** Device lifecycle state, e.g. AVAILABLE, LEASED, DISCONNECTED. */
  state: string;
  stateReason: string | null;
  nodeName: string | null;
  nodeOnline: boolean;
  viewers: number;
}

export const fetchFarmDevices = (): Promise<FarmDevice[]> => apiFetch<FarmDevice[]>('/v1/devices');

export type ControlOutcome =
  | { ok: true; sessionId: string; expiresAt: string }
  | { ok: false; reason: string };

/** Lease one device for manual control. Gives up at once if it is in use. */
export async function takeControl(udid: string): Promise<ControlOutcome> {
  const outcome = await apiFetch<any>('/v1/sessions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      capabilities: { 'appium:udid': udid, 'xenon:name': 'Manual control' },
      ttlMs: 120_000,
      queueTimeoutMs: 1_000,
    }),
  }).catch((err: ApiError) => ({ status: 'FAILED', reason: err.message }));
  if (outcome.status === 'ALLOCATED') {
    return { ok: true, sessionId: outcome.sessionId, expiresAt: outcome.expiresAt };
  }
  if (outcome.status === 'QUEUED') await releaseControl(outcome.sessionId);
  return {
    ok: false,
    reason:
      outcome.status === 'QUEUED' ? 'The device is in use' : (outcome.reason ?? outcome.status),
  };
}

export const renewControl = (sessionId: string): Promise<unknown> =>
  apiFetch(`/v1/sessions/${encodeURIComponent(sessionId)}/renew`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ttlMs: 120_000 }),
  });

export async function releaseControl(sessionId: string): Promise<void> {
  const key = getApiKey();
  await fetch(`${API_BASE}/v1/sessions/${encodeURIComponent(sessionId)}`, {
    method: 'DELETE',
    headers: key ? { 'X-Xenon-API-Key': key } : {},
    keepalive: true, // also sent when the tab is closing
  }).catch(() => undefined);
}

/** WebSocket URL of a device's live screen. `session` makes the viewer able to send input. */
export function screenUrl(udid: string, session: string | null): string {
  const scheme = window.location.protocol === 'https:' ? 'wss' : 'ws';
  const params = new URLSearchParams();
  const key = getApiKey();
  if (key) params.set('apiKey', key);
  if (session) params.set('session', session);
  return `${scheme}://${window.location.host}${API_BASE}/v1/devices/${encodeURIComponent(udid)}/screen?${params}`;
}
