/* REST client for the Xenon dashboard.
   Wraps `/xenon/api/*` calls, adds the API key header from localStorage,
   and exposes a tiny `useResource` hook for React data fetching.

   Shape adapters normalise backend responses to the flatter shape the
   screens expect (see mockdata.jsx for the canonical shape). */

const API_BASE = '/xenon/api';
const API_KEY_STORAGE_KEY = 'xenon.apiKey';
const POLL_INTERVAL_MS = 5000;

// ───────── Transport ─────────
function getApiKey() {
  try { return localStorage.getItem(API_KEY_STORAGE_KEY) || null; }
  catch { return null; }
}

function setApiKey(key) {
  try {
    if (key) localStorage.setItem(API_KEY_STORAGE_KEY, key);
    else     localStorage.removeItem(API_KEY_STORAGE_KEY);
  } catch { /* no-op in private mode */ }
}

async function apiFetch(path, opts = {}) {
  const key = getApiKey();
  const headers = { Accept: 'application/json', ...(opts.headers || {}) };
  if (key) headers['X-Xenon-API-Key'] = key;
  const res = await fetch(`${API_BASE}${path}`, { ...opts, headers });
  if (!res.ok) {
    const msg = await res.text().catch(() => res.statusText);
    const err = new Error(`${res.status} ${msg || res.statusText}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

// ───────── Shape adapters ─────────
function regionFromHost(host) {
  // farm-04.nyc.xenon → nyc
  if (!host) return null;
  const parts = host.split('.');
  return parts.length >= 2 ? parts[1] : null;
}

function adaptNode(raw) {
  const last = raw.lastHeartbeat ? new Date(raw.lastHeartbeat).getTime() : 0;
  const ageSec = last ? Math.max(0, Math.round((Date.now() - last) / 1000)) : 9999;
  return {
    id:              raw.nodeId,
    host:            raw.host,
    region:          regionFromHost(raw.host),
    heartbeat_age:   ageSec,
    device_count:    raw.deviceCount ?? 0,
    devices_busy:    null,
    uptime_hr:       null,
    version:         null,
    cpu:             null,
    mem:             null,
    status:          raw.isDead ? 'offline' : (ageSec > 30 ? 'degraded' : 'healthy'),
    connected_at:    null,
  };
}

function adaptDevice(raw) {
  const platform = String(raw.platform ?? '').toLowerCase();
  const status   = String(raw.status   ?? 'free').toLowerCase();
  return {
    id:              `${raw.udid}_${raw.nodeId ?? ''}`,
    udid:            raw.udid,
    name:            raw.name ?? raw.udid,
    platform:        platform === 'ios' ? 'ios' : 'android',
    version:         raw.version ?? '',
    status,
    node_id:         raw.nodeId,
    node_host:       raw.nodeHost ?? raw.host ?? null,
    battery:         raw.batteryLevel ?? null,
    thermal:         raw.thermalStatus ?? null,
    tags:            typeof raw.tags === 'string'
                       ? raw.tags.split(',').map((t) => t.trim()).filter(Boolean)
                       : Array.isArray(raw.tags) ? raw.tags : [],
    current_session: raw.sessionId ?? null,
    reserved_by:     raw.reservedBy ?? null,
  };
}

function adaptSession(raw) {
  const started = raw.startTime ? new Date(raw.startTime).getTime() : Date.now();
  const ended   = raw.endTime   ? new Date(raw.endTime).getTime()   : null;
  const duration = ended ? ended - started : Math.max(0, Date.now() - started);
  return {
    id:               raw.id,
    title:            raw.name ?? raw.id,
    status:           String(raw.status ?? 'pending').toLowerCase(),
    build_id:         raw.buildId ?? null,
    build_name:       raw.build?.name ?? null,
    device_id:        raw.deviceUdid ?? null,
    device_name:      raw.deviceName ?? raw.deviceUdid ?? '',
    device_platform:  String(raw.devicePlatform ?? '').toLowerCase() === 'ios' ? 'ios' : 'android',
    device_version:   raw.deviceVersion ?? '',
    node_host:        null,
    duration_ms:      duration,
    started_at:       started,
    healing_count:    0,
    failure_category: raw.failureCategory ?? null,
    commands_count:   0,
    commands_failed:  0,
    author:           null,
    capabilities:     safeJson(raw.desiredCapabilities) ?? {},
    failure_reason:   raw.failureReason ?? null,
    ai_analysis:      raw.aiAnalysis ?? null,
  };
}

function adaptBuild(raw) {
  const total  = raw.sessionCount  ?? raw.total  ?? 0;
  const passed = raw.passedCount   ?? raw.passed ?? 0;
  const failed = raw.failedCount   ?? raw.failed ?? 0;
  return {
    id:          raw.id,
    name:        raw.name ?? raw.id,
    app:         raw.name?.split(' · ')[0] ?? raw.name ?? '',
    branch:      raw.name?.split(' · ')[1] ?? '',
    status:      String(raw.status ?? 'running').toLowerCase(),
    total,
    passed,
    failed,
    running:     Math.max(0, total - passed - failed),
    pass_rate:   total > 0 ? +((passed / total) * 100).toFixed(1) : 0,
    duration_ms: raw.endTime && raw.startTime
                   ? new Date(raw.endTime).getTime() - new Date(raw.startTime).getTime()
                   : null,
    started_at:  raw.startTime ? new Date(raw.startTime).getTime() : null,
    commit:      null,
    author:      null,
    tags:        [],
  };
}

function adaptWebhook(raw) {
  return {
    id:       raw.id,
    url:      raw.url,
    events:   Array.isArray(raw.events) ? raw.events
              : typeof raw.events === 'string' ? safeJson(raw.events) ?? [] : [],
    active:   !!raw.active,
    ok_24h:   raw.ok_24h   ?? 0,
    fail_24h: raw.fail_24h ?? 0,
  };
}

function safeJson(v) {
  if (!v || typeof v !== 'string') return null;
  try { return JSON.parse(v); } catch { return null; }
}

// ───────── Fetchers ─────────
const fetchNodes    = () => apiFetch('/nodes').then((r) => r.map(adaptNode));
const fetchDevices  = () => apiFetch('/devices').then((r) => r.map(adaptDevice));
const fetchSessions = () => apiFetch('/dashboard/session').then((r) => r.map(adaptSession));
const fetchBuilds   = () => apiFetch('/dashboard/build').then((r) => r.map(adaptBuild));
const fetchWebhooks = () => apiFetch('/webhooks').then((r) => r.map(adaptWebhook));

// ───────── Hook: useResource(fn, [deps]) ─────────
// Polls on interval, exposes { data, loading, error, refetch }.
// Falls back to [] on error so screens don't crash.
const { useState: _useState, useEffect: _useEffect, useRef: _useRef, useCallback: _useCallback } = React;

function useResource(fn, { pollMs = POLL_INTERVAL_MS, enabled = true, initial = [] } = {}) {
  const [data, setData] = _useState(initial);
  const [loading, setLoading] = _useState(enabled);
  const [error, setError] = _useState(null);
  const fnRef = _useRef(fn);
  fnRef.current = fn;

  const load = _useCallback(async () => {
    if (!enabled) return;
    try {
      const result = await fnRef.current();
      setData(result);
      setError(null);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, [enabled]);

  _useEffect(() => {
    if (!enabled) return;
    load();
    if (pollMs > 0) {
      const t = setInterval(load, pollMs);
      return () => clearInterval(t);
    }
  }, [load, pollMs, enabled]);

  return { data, loading, error, refetch: load };
}

// ───────── Export ─────────
Object.assign(window, {
  apiFetch, getApiKey, setApiKey,
  fetchNodes, fetchDevices, fetchSessions, fetchBuilds, fetchWebhooks,
  useResource,
});
