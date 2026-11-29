// Sessions and builds of the v1 history (`GET /v1/sessions`, `GET /v1/builds`) as the Overview
// shows them. No React and no network here, so the rules can be tested on their own
// (test/dashboard/web-runs.spec.ts).

import type { DashboardBuild, Platform, Session } from './types';

/** One session of `GET /v1/sessions` (the Hub's `SessionSummary`). */
export interface RawRunSession {
  id: string;
  name: string | null;
  status: string;
  build: string | null;
  startedAt: string;
  endedAt: string | null;
  failureReason: string | null;
  failureCategory?: string | null;
  device: { udid: string; name: string | null; platform: string; version?: string | null };
  recording: boolean;
  tags?: string[];
}

/** One build of `GET /v1/builds` (the Hub's `BuildSummary`). */
export interface RawRunBuild {
  name: string;
  status: 'running' | 'failed' | 'passed' | 'other';
  total: number;
  passed: number;
  failed: number;
  running: number;
  other: number;
  startedAt: string;
  lastActivityAt: string;
}

/**
 * The Hub's status buckets (`STATUS_BUCKETS` in session/RunHistory.ts): the legacy path wrote more
 * words than `success`, `failed` and `running`. A status with no verdict keeps its own word.
 */
const PASSED = ['success', 'passed', 'ended'];
const FAILED = ['failed', 'error', 'timeout'];

function sessionStatus(raw: string): Session['status'] {
  const s = String(raw ?? '').toLowerCase();
  if (PASSED.includes(s)) return 'success';
  if (FAILED.includes(s)) return 'failed';
  return s;
}

const platformOf = (raw: string | null | undefined): Platform =>
  String(raw ?? '').toLowerCase() === 'ios' ? 'ios' : 'android';

export function sessionOfRun(raw: RawRunSession, now = Date.now()): Session {
  const started = Date.parse(raw.startedAt);
  const ended = raw.endedAt ? Date.parse(raw.endedAt) : null;
  return {
    id: raw.id,
    title: raw.name ?? raw.id,
    status: sessionStatus(raw.status),
    build_id: raw.build ?? null,
    build_name: raw.build ?? null,
    device_id: raw.device.udid,
    device_name: raw.device.name ?? raw.device.udid,
    device_platform: platformOf(raw.device.platform),
    device_version: raw.device.version ?? '',
    node_host: null,
    duration_ms: Math.max(0, (ended ?? now) - started),
    started_at: started,
    // v1 keeps heals per selector (Selector health), not per session.
    healing_count: 0,
    failure_category: raw.failureCategory ?? null,
    commands_count: 0,
    commands_failed: 0,
    author: null,
    capabilities: {},
    failure_reason: raw.failureReason ?? null,
    ai_analysis: null,
  };
}

/** A v1 build is known by its name only: no id, commit or author. */
export function buildOfRun(raw: RawRunBuild): DashboardBuild {
  const started = Date.parse(raw.startedAt);
  return {
    id: raw.name,
    name: raw.name,
    app: raw.name.split(' · ')[0] ?? raw.name,
    branch: raw.name.split(' · ')[1] ?? '',
    status: raw.status,
    total: raw.total,
    passed: raw.passed,
    failed: raw.failed,
    running: raw.running,
    pass_rate: raw.total > 0 ? +((raw.passed / raw.total) * 100).toFixed(1) : 0,
    duration_ms: raw.status === 'running' ? null : Date.parse(raw.lastActivityAt) - started,
    started_at: started,
    commit: null,
    author: null,
    tags: [],
  };
}
