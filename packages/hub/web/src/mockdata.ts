// Mock data + fake Socket.io ticker.
// Shape mirrors the backend contract in the brief.

import type {
  ActivityItem,
  Alert,
  CommandLogEntry,
  DashboardBuild,
  DashboardDevice,
  DashboardNode,
  DeviceLogEntry,
  HealingEvent,
  HealingTier,
  KpiSeries,
  NodeStatus,
  Platform,
  Session,
  SessionStatus,
  Webhook,
} from './types';

const PLATFORMS: Platform[] = ['android', 'ios'];
void PLATFORMS;

export const FAILURE_CATEGORIES: string[] = [
  'ELEMENT_NOT_FOUND',
  'APP_CRASH',
  'TIMEOUT',
  'PERMISSION_BLOCKED',
  'WDA_FAILURE',
  'XENON_COMMAND_FAILURE',
  'SYSTEM_OVERLOAD',
  'UNKNOWN',
];

export const HEALING_TIERS: HealingTier[] = [
  { tier: 1, name: 'Native', color: 'var(--chart-4)', desc: 'Native selector retry' },
  { tier: 2, name: 'Fuzzy XML', color: 'var(--chart-1)', desc: 'XML fuzzy match' },
  { tier: 3, name: 'OCR', color: 'var(--chart-5)', desc: 'Text from screenshot' },
  { tier: 4, name: 'Visual AI', color: 'var(--chart-3)', desc: 'Visual match' },
  { tier: 5, name: 'LLM Reasoning', color: 'var(--chart-2)', desc: 'Model picks element' },
];

// ============ Deterministic-ish RNG ============
let seed = 0xa11ce;
const rng = (): number => {
  seed = (seed * 1664525 + 1013904223) % 2 ** 32;
  return seed / 2 ** 32;
};
const pick = <T>(arr: readonly T[]): T => arr[Math.floor(rng() * arr.length)];
const rand = (min: number, max: number): number => Math.floor(min + rng() * (max - min));
const uuid = (): string => {
  const h = '0123456789abcdef';
  let s = '';
  for (let i = 0; i < 12; i++) s += h[Math.floor(rng() * 16)];
  return s;
};

// ============ NODES ============
const nodeHosts: string[] = [
  'farm-01.sfo.xenon',
  'farm-02.sfo.xenon',
  'farm-03.sfo.xenon',
  'farm-04.nyc.xenon',
  'farm-05.nyc.xenon',
  'farm-06.dub.xenon',
  'farm-07.fra.xenon',
  'farm-08.sin.xenon',
  'farm-09.blr.xenon',
  'farm-dev-01.local',
  'farm-dev-02.local',
];
export const MOCK_NODES: DashboardNode[] = nodeHosts.map((host, i) => ({
  id: `node_${uuid()}`,
  host,
  region: host.split('.')[1] ?? null,
  heartbeat_age: i === 6 ? 47 : i === 4 ? 12 : rand(0, 4),
  device_count: rand(8, 32),
  devices_busy: rand(2, 20),
  uptime_hr: rand(2, 720),
  version: `2.4.${rand(0, 12)}`,
  cpu: rand(15, 85),
  mem: rand(30, 78),
  status: (i === 6 ? 'offline' : i === 4 ? 'degraded' : 'healthy') as NodeStatus,
  connected_at: Date.now() - rand(10, 1000) * 60_000,
}));

// ============ DEVICES ============
const androidModels: Array<[string, string]> = [
  ['Pixel 8 Pro', '14'],
  ['Pixel 8', '14'],
  ['Pixel 7a', '14'],
  ['Pixel 7', '13'],
  ['Galaxy S24 Ultra', '14'],
  ['Galaxy S24', '14'],
  ['Galaxy S23', '13'],
  ['Galaxy A54', '13'],
  ['OnePlus 12', '14'],
  ['Xiaomi 14', '14'],
  ['Pixel 6a', '13'],
  ['Galaxy Fold 5', '14'],
];
const iosModels: Array<[string, string]> = [
  ['iPhone 15 Pro Max', '17.3'],
  ['iPhone 15 Pro', '17.3'],
  ['iPhone 15', '17.2'],
  ['iPhone 14 Pro', '17.1'],
  ['iPhone 14', '16.6'],
  ['iPhone 13', '16.3'],
  ['iPhone SE (3rd)', '16.5'],
  ['iPad Pro 12.9', '17.3'],
  ['iPad Air', '17.2'],
  ['iPhone 12', '15.7'],
];

type MockDevice = DashboardDevice & { idx: number };
export const MOCK_DEVICES: MockDevice[] = [];
let devIdx = 0;
MOCK_NODES.forEach((node) => {
  if (node.status === 'offline') return;
  const count = node.device_count;
  for (let i = 0; i < count; i++) {
    const os: Platform = rng() > 0.5 ? 'android' : 'ios';
    const [name, version] = os === 'android' ? pick(androidModels) : pick(iosModels);
    const r = rng();
    const status: DashboardDevice['status'] =
      r < 0.35
        ? 'free'
        : r < 0.75
          ? 'busy'
          : r < 0.85
            ? 'offline'
            : r < 0.93
              ? 'reserved'
              : 'blocked';
    const udid =
      os === 'ios'
        ? Array(8)
            .fill(0)
            .map(() => uuid().slice(0, 5))
            .join('')
            .slice(0, 40)
        : `R${rand(10, 99)}W${uuid().toUpperCase().slice(0, 8)}`;
    MOCK_DEVICES.push({
      id: `dev_${uuid()}`,
      udid,
      name,
      platform: os,
      version,
      status,
      node_id: node.id,
      node_host: node.host,
      battery: rand(15, 100),
      thermal: pick(['normal', 'normal', 'normal', 'fair', 'serious']),
      tags: [
        pick(['prod', 'staging', 'dev']),
        ...(rng() > 0.7 ? [pick(['smoke', 'regression', 'perf', 'e2e'])] : []),
        ...(rng() > 0.85 ? ['flagship'] : []),
      ],
      current_session: status === 'busy' ? `sess_${uuid()}` : null,
      reserved_by: status === 'reserved' ? pick(['@priya', '@marcus', '@liu', 'qa-bot']) : null,
      idx: devIdx++,
    });
  }
});

// ============ BUILDS ============
const buildNames: Array<[string, string]> = [
  ['checkout-flow', 'feat/apple-pay-v3'],
  ['onboarding', 'main'],
  ['payments', 'fix/3ds-timeout'],
  ['search', 'main'],
  ['notifications', 'release/2.8'],
  ['profile', 'feat/avatar-upload'],
  ['checkout-flow', 'main'],
  ['auth', 'main'],
  ['deeplinks', 'release/2.8'],
  ['checkout-flow', 'hotfix/cart-nil'],
];
export const MOCK_BUILDS: DashboardBuild[] = buildNames.map(([app, branch], i) => {
  const total = rand(40, 180);
  const failed = rand(0, Math.floor(total * 0.2));
  const pass = total - failed;
  const status = i === 0 ? 'running' : i === 2 ? 'failed' : i === 1 ? 'running' : 'passed';
  return {
    id: `build_${uuid()}`,
    name: `${app} · ${branch}`,
    app,
    branch,
    status,
    total,
    passed: pass,
    failed,
    running: 0,
    pass_rate: +((pass / total) * 100).toFixed(1),
    duration_ms: rand(180_000, 1_800_000),
    started_at: Date.now() - i * 600_000 - rand(0, 3_600_000),
    commit: uuid().slice(0, 7),
    author: pick(['priya.r', 'marcus.c', 'liu.z', 'devon.m', 'sam.k', 'jules.w']),
    tags: [pick(['ios', 'android', 'both'])],
  };
});

// ============ SESSIONS ============
const sessionTitles: string[] = [
  'checkout.happyPath',
  'checkout.applePayDeclined',
  'onboarding.signupEmail',
  'onboarding.signupGoogle',
  'payments.saveCard',
  'payments.recurring',
  'search.emptyState',
  'search.filterPrice',
  'notifications.push.opt-in',
  'notifications.pull-refresh',
  'profile.uploadAvatar',
  'profile.logout',
  'deeplinks.promo',
  'auth.biometric',
  'checkout.giftCard',
];

const generateSessions = (n = 60): Session[] => {
  const sessions: Session[] = [];
  for (let i = 0; i < n; i++) {
    const device = pick(MOCK_DEVICES);
    const build = pick(MOCK_BUILDS);
    const title = pick(sessionTitles);
    let status: SessionStatus;
    if (i < 5) status = 'running';
    else if (i === 6)
      status = 'failed'; // featured failure
    else {
      const r = rng();
      status = r < 0.78 ? 'success' : r < 0.9 ? 'failed' : r < 0.96 ? 'running' : 'pending';
    }
    const durMs = status === 'running' ? rand(12_000, 180_000) : rand(14_000, 420_000);
    const healingCount = rng() < 0.35 ? rand(1, 6) : 0;
    sessions.push({
      id: `sess_${uuid()}`,
      title,
      status,
      build_id: build.id,
      build_name: build.name,
      device_id: device.id,
      device_name: device.name,
      device_platform: device.platform,
      device_version: device.version,
      node_host: device.node_host,
      duration_ms: durMs,
      started_at: Date.now() - rand(60_000, 14_400_000),
      healing_count: healingCount,
      failure_category: status === 'failed' ? pick(FAILURE_CATEGORIES) : null,
      commands_count: rand(24, 420),
      commands_failed: status === 'failed' ? rand(1, 3) : 0,
      author: build.author,
      capabilities: {
        platformName: device.platform === 'ios' ? 'iOS' : 'Android',
        deviceName: device.name,
        platformVersion: device.version,
        automationName: device.platform === 'ios' ? 'XCUITest' : 'UiAutomator2',
        app: `/apps/${build.app}-${build.commit}.${device.platform === 'ios' ? 'ipa' : 'apk'}`,
        noReset: false,
        newCommandTimeout: 120,
        ...(device.platform === 'ios'
          ? { wdaLaunchTimeout: 60000, useNewWDA: true }
          : { appPackage: `com.acme.${build.app}`, appActivity: '.MainActivity' }),
      },
    });
  }
  return sessions;
};

export const MOCK_SESSIONS: Session[] = generateSessions(68);

// Build-level aggregation rollups
MOCK_BUILDS.forEach((b) => {
  const own = MOCK_SESSIONS.filter((s) => s.build_id === b.id);
  if (own.length) {
    b.passed = own.filter((s) => s.status === 'success').length;
    b.failed = own.filter((s) => s.status === 'failed').length;
    b.running = own.filter((s) => s.status === 'running').length;
    b.total = own.length;
    b.pass_rate = b.total ? +((b.passed / b.total) * 100).toFixed(1) : 0;
  }
});

// ============ FEATURED FAILED SESSION (for Session Detail) ============
const FEATURED: Session = MOCK_SESSIONS.find((s) => s.status === 'failed') ?? MOCK_SESSIONS[0];
FEATURED.title = 'checkout.applePayDeclined';
FEATURED.status = 'failed';
FEATURED.failure_category = 'ELEMENT_NOT_FOUND';
FEATURED.duration_ms = 187_420;
FEATURED.commands_count = 247;
FEATURED.commands_failed = 1;
FEATURED.healing_count = 3;
FEATURED.started_at = Date.now() - 12 * 60_000;
FEATURED.ai_analysis = `Test failed attempting to tap the Apple Pay button after the shipping step. The selector \`//XCUIElementTypeButton[@name="Pay with Apple Pay"]\` did not match any element after 30s. Self-healing attempted Tiers 1-4, each falling back. Tier 5 (LLM) located a replacement selector identifying the button via its sibling text "Apple Pay" but the tap occurred after the 3DS modal had already dismissed. Likely cause: race condition with the recently-added SCAChallengeOverlay component. Suggest adding an explicit wait for \`.sca-overlay[hidden]\` before the Apple Pay tap, or rolling back commit \`a4f2c91\`.`;

export const FEATURED_SESSION: Session = FEATURED;

// ============ COMMAND LOG (featured session) ============
type CommandTuple =
  | [string, string, string, number, number]
  | [string, string, string, number, number, string]
  | [string, string, string, number, number, string, string];

const genCommands = (): CommandLogEntry[] => {
  const base = Date.now() - FEATURED.duration_ms;
  const methods: CommandTuple[] = [
    ['POST', '/session', 'createSession', 200, 840],
    [
      'POST',
      '/session/:id/element',
      'findElement',
      200,
      34,
      '//XCUIElementTypeButton[@name="Sign In"]',
    ],
    ['POST', '/session/:id/element/:el/click', 'click', 200, 18],
    [
      'POST',
      '/session/:id/element',
      'findElement',
      200,
      28,
      '//XCUIElementTypeTextField[@name="Email"]',
    ],
    ['POST', '/session/:id/element/:el/value', 'sendKeys', 200, 124, 'priya@acme.test'],
    ['POST', '/session/:id/element', 'findElement', 200, 22, '//XCUIElementTypeSecureTextField'],
    ['POST', '/session/:id/element/:el/value', 'sendKeys', 200, 98, '••••••••'],
    ['POST', '/session/:id/element/:el/click', 'click', 200, 20],
    ['GET', '/session/:id/screenshot', 'screenshot', 200, 220],
    [
      'POST',
      '/session/:id/element',
      'findElement',
      200,
      30,
      '//XCUIElementTypeButton[@name="Add to Cart"]',
    ],
    ['POST', '/session/:id/element/:el/click', 'click', 200, 24],
    [
      'POST',
      '/session/:id/element',
      'findElement',
      200,
      180,
      '//XCUIElementTypeButton[@name="Checkout"]',
    ],
    ['POST', '/session/:id/element/:el/click', 'click', 200, 22],
    [
      'POST',
      '/session/:id/element',
      'findElement',
      200,
      76,
      '//XCUIElementTypeTextField[@name="Address"]',
    ],
    ['POST', '/session/:id/element/:el/value', 'sendKeys', 200, 280, '1 Infinite Loop'],
    [
      'POST',
      '/session/:id/element',
      'findElement',
      200,
      40,
      '//XCUIElementTypeButton[@name="Next"]',
    ],
    ['POST', '/session/:id/element/:el/click', 'click', 200, 26],
    [
      'POST',
      '/session/:id/element',
      'findElement',
      404,
      30_000,
      '//XCUIElementTypeButton[@name="Pay with Apple Pay"]',
      'healing_start',
    ],
    ['HEAL', '', 'tier_1_native', 404, 4200, 'retry with same selector'],
    ['HEAL', '', 'tier_2_fuzzy_xml', 404, 5100, 'match 67% similar'],
    ['HEAL', '', 'tier_3_ocr', 404, 3800, 'no OCR match for "Apple Pay"'],
    ['HEAL', '', 'tier_4_visual_ai', 404, 7200, 'confidence 0.42 < 0.6 threshold'],
    ['HEAL', '', 'tier_5_llm_reasoning', 200, 9400, 'LLM resolved via sibling text'],
    [
      'POST',
      '/session/:id/element/:el/click',
      'click',
      500,
      120,
      'StaleElementReferenceException',
      'fail',
    ],
    ['POST', '/session/:id/source', 'source', 200, 520],
    ['GET', '/session/:id/screenshot', 'screenshot', 200, 240],
    ['POST', '/session/:id/log', 'log', 200, 18],
    ['DELETE', '/session/:id', 'deleteSession', 200, 380],
  ];
  let t = 0;
  return methods.map((m, i) => {
    t += m[4] + rand(100, 1800);
    const isHeal = m[0] === 'HEAL';
    const status = m[3];
    const tierMatch = isHeal ? m[2].match(/tier_(\d)/) : null;
    return {
      idx: i,
      ts: new Date(base + t).toISOString().slice(11, 23),
      method: m[0],
      path: m[1].replace(':id', FEATURED.id.slice(5, 11)).replace(':el', uuid().slice(0, 6)),
      name: m[2],
      status,
      duration_ms: m[4],
      arg: m[5] ?? null,
      note: m[6] ?? null,
      kind: (isHeal
        ? 'heal'
        : status >= 500 || status === 404
          ? 'error'
          : 'ok') as CommandLogEntry['kind'],
      tier: tierMatch ? tierMatch[1] : null,
    };
  });
};
export const MOCK_COMMANDS: CommandLogEntry[] = genCommands();

// ============ DEVICE LOG (featured session) ============
export const MOCK_DEVICE_LOGS: DeviceLogEntry[] = [
  {
    ts: '12:14:02.110',
    lvl: 'I',
    tag: 'SpringBoard',
    msg: 'Active: com.acme.checkout-flow (0x10a2c)',
  },
  { ts: '12:14:02.482', lvl: 'I', tag: 'CheckoutVC', msg: 'viewDidLoad step=shipping' },
  {
    ts: '12:14:03.901',
    lvl: 'D',
    tag: 'Networking',
    msg: 'POST /api/v2/cart/validate 200 in 342ms',
  },
  { ts: '12:14:04.220', lvl: 'I', tag: 'ApplePayVM', msg: 'merchantIdentifier=merchant.com.acme' },
  { ts: '12:14:04.511', lvl: 'W', tag: 'FeatureFlags', msg: 'sca_overlay_v2 = true (override)' },
  { ts: '12:14:04.702', lvl: 'I', tag: 'SCAChallengeVC', msg: 'presented overlay (modal)' },
  { ts: '12:14:04.888', lvl: 'D', tag: 'PKPaymentAuth', msg: 'setPaymentRequest: GBP 49.99' },
  {
    ts: '12:14:05.001',
    lvl: 'W',
    tag: 'Animations',
    msg: 'CALayer transaction discarded (fadeOut)',
  },
  { ts: '12:14:05.430', lvl: 'I', tag: 'SCAChallengeVC', msg: 'dismissed (reason=cancel)' },
  {
    ts: '12:14:05.622',
    lvl: 'E',
    tag: 'AppiumServer',
    msg: 'WDA element query timed out after 30s',
  },
  { ts: '12:14:35.780', lvl: 'I', tag: 'HealingAgent', msg: 'tier=1 start: native retry' },
  { ts: '12:14:39.981', lvl: 'W', tag: 'HealingAgent', msg: 'tier=1 no match' },
  { ts: '12:14:40.010', lvl: 'I', tag: 'HealingAgent', msg: 'tier=2 start: fuzzy xml' },
  { ts: '12:14:45.140', lvl: 'W', tag: 'HealingAgent', msg: 'tier=2 best similarity=0.67 < 0.80' },
  { ts: '12:14:45.180', lvl: 'I', tag: 'HealingAgent', msg: 'tier=3 start: ocr' },
  {
    ts: '12:14:48.990',
    lvl: 'W',
    tag: 'HealingAgent',
    msg: 'tier=3 no text match for "Apple Pay"',
  },
  { ts: '12:14:49.012', lvl: 'I', tag: 'HealingAgent', msg: 'tier=4 start: visual ai' },
  { ts: '12:14:56.210', lvl: 'W', tag: 'HealingAgent', msg: 'tier=4 confidence=0.42 below 0.60' },
  { ts: '12:14:56.300', lvl: 'I', tag: 'HealingAgent', msg: 'tier=5 start: llm reasoning' },
  {
    ts: '12:15:05.722',
    lvl: 'I',
    tag: 'HealingAgent',
    msg: 'tier=5 resolved: sibling-text selector',
  },
  {
    ts: '12:15:05.910',
    lvl: 'E',
    tag: 'WebDriverAgent',
    msg: 'StaleElementReferenceException on click',
  },
  {
    ts: '12:15:06.044',
    lvl: 'E',
    tag: 'Session',
    msg: 'Marking session failed: ELEMENT_NOT_FOUND',
  },
];

// ============ HEALING EVENTS (featured) ============
export const MOCK_HEALING: HealingEvent[] = [
  {
    tier: 1,
    status: 'failed',
    at_ms: 147000,
    duration_ms: 4200,
    summary: 'Native retry — selector unchanged, no match',
  },
  {
    tier: 2,
    status: 'failed',
    at_ms: 151300,
    duration_ms: 5130,
    summary: 'Fuzzy XML — best similarity 0.67 below threshold 0.80',
  },
  {
    tier: 3,
    status: 'failed',
    at_ms: 156450,
    duration_ms: 3810,
    summary: 'OCR scan — no rendered text matched "Apple Pay"',
  },
  {
    tier: 4,
    status: 'failed',
    at_ms: 160280,
    duration_ms: 7190,
    summary: 'Visual AI — confidence 0.42 < threshold 0.60',
  },
  {
    tier: 5,
    status: 'success',
    at_ms: 167480,
    duration_ms: 9410,
    summary: 'LLM resolved via sibling text → new selector',
    resolved_selector: '//XCUIElementTypeOther[@name="Apple Pay"]/..',
  },
];

// ============ RECENT ACTIVITY ============
export const MOCK_ACTIVITY: ActivityItem[] = [
  {
    at: 2,
    kind: 'fail',
    msg: 'checkout.applePayDeclined failed',
    sub: 'iPhone 15 Pro · node farm-01',
    sess: FEATURED.id,
  },
  {
    at: 14,
    kind: 'heal',
    msg: 'Healing tier 5 resolved selector',
    sub: 'checkout.applePayDeclined · sess_' + FEATURED.id.slice(5, 11),
  },
  {
    at: 47,
    kind: 'node',
    msg: 'Node farm-07.fra.xenon went offline',
    sub: 'Lost heartbeat · 24 devices affected',
    level: 'warn',
  },
  {
    at: 112,
    kind: 'pass',
    msg: 'Build payments · fix/3ds-timeout passed',
    sub: '118 / 118 sessions · 4m 12s',
  },
  {
    at: 180,
    kind: 'start',
    msg: 'Session onboarding.signupGoogle started',
    sub: 'Pixel 8 Pro · node farm-03',
  },
  {
    at: 245,
    kind: 'reserve',
    msg: '@priya reserved 4 iPhone 15 devices',
    sub: 'until 17:00 UTC · reason: perf-audit',
  },
  { at: 340, kind: 'pass', msg: 'Build search · main passed', sub: '62 / 62 sessions · 1m 48s' },
  {
    at: 501,
    kind: 'fail',
    msg: 'notifications.push.opt-in failed',
    sub: 'Galaxy S24 · PERMISSION_BLOCKED',
  },
  {
    at: 720,
    kind: 'device',
    msg: 'Device Pixel 8 Pro unblocked',
    sub: 'Was blocked 12m · unblock by @marcus',
  },
  {
    at: 1080,
    kind: 'start',
    msg: 'Build checkout-flow · main started',
    sub: '160 sessions queued',
  },
];

// ============ WEBHOOKS ============
export const MOCK_WEBHOOKS: Webhook[] = [
  {
    id: 'wh_1',
    url: 'https://hooks.slack.com/…/T0A/B1C/xxxx',
    type: 'generic',
    events: ['session_stopped', 'healing_success'],
    active: true,
    ok_24h: 142,
    fail_24h: 3,
  },
  {
    id: 'wh_2',
    url: 'https://ci.acme.corp/xenon/callback',
    type: 'generic',
    events: ['build_completed'],
    active: true,
    ok_24h: 87,
    fail_24h: 0,
  },
  {
    id: 'wh_3',
    url: 'https://eng.acme.corp/pagerduty',
    type: 'generic',
    events: ['node_disconnected', 'session_stopped'],
    active: true,
    ok_24h: 18,
    fail_24h: 1,
  },
  {
    id: 'wh_4',
    url: 'https://datadog.acme.corp/events',
    type: 'generic',
    events: ['*'],
    active: false,
    ok_24h: 0,
    fail_24h: 0,
  },
];

// ============ KPI time-series (fleet pulse) ============
const randomWalk = (n: number, start = 50, vol = 4): number[] => {
  const out: number[] = [start];
  for (let i = 1; i < n; i++) {
    out.push(Math.max(0, out[i - 1] + (rng() - 0.5) * vol * 2));
  }
  return out.map((v) => Math.round(v));
};

export const MOCK_KPI_SERIES: KpiSeries = {
  active_sessions: randomWalk(48, 38, 6),
  queue_depth: randomWalk(48, 4, 3).map((v) => Math.max(0, v)),
  pass_rate_24h: randomWalk(48, 94, 2).map((v) => Math.min(100, Math.max(80, v))),
  free_devices: randomWalk(48, 72, 5),
  healing_rate: randomWalk(48, 12, 2).map((v) => Math.max(0, v)),
};

// ============ Health alerts ============
export const MOCK_ALERTS: Alert[] = [
  {
    id: 'al1',
    level: 'error',
    title: 'Node farm-07.fra.xenon offline',
    sub: 'Heartbeat lost 47s ago · 24 devices dropped from pool',
    age: 47,
  },
  {
    id: 'al2',
    level: 'warn',
    title: 'Pixel 8 thermal pressure rising',
    sub: '3 devices reporting "serious" thermal state on farm-02.sfo',
    age: 410,
  },
  {
    id: 'al3',
    level: 'warn',
    title: 'Queue depth elevated',
    sub: '24 pending sessions awaiting iOS 17.3 capacity',
    age: 720,
  },
  {
    id: 'al4',
    level: 'info',
    title: 'Healing rate spiked on checkout-flow',
    sub: '17% of sessions needed healing · +9% vs 24h avg',
    age: 900,
  },
];
