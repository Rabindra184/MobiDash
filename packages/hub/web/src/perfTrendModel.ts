// Which app the performance trend shows first (PERF-012, docs/adr/0035). No React here, so the
// rule can be tested on its own (test/dashboard/web-perf-trend.spec.ts).

/**
 * Apps a phone shows when nothing else is open: the home screen, the lock screen and the
 * notification shade. A session that names no app is sampled for whatever is in front (the
 * Node's foreground app), so on an idle phone these collect the most sessions without being
 * anything a person tests. A phone maker's own launcher is a package of theirs with a part
 * ending in "launcher" (com.android.launcher3, com.sec.android.app.launcher,
 * com.google.android.apps.nexuslauncher, com.bbk.launcher2); the rest are named. Only makers'
 * packages count, so a team's own app called com.acme.launcher is still shown.
 */
const HOME_SCREENS = new Set(['com.android.systemui', 'com.miui.home', 'com.apple.springboard']);
const PHONE_MAKERS = [
  'com.android.',
  'com.google.android.',
  'com.sec.android.',
  'com.samsung.',
  'com.miui.',
  'com.mi.android.',
  'com.huawei.',
  'com.hihonor.',
  'com.oppo.',
  'com.coloros.',
  'com.realme.',
  'com.oneplus.',
  'net.oneplus.',
  'com.bbk.',
  'com.vivo.',
  'com.motorola.',
  'com.lge.',
  'com.sonymobile.',
  'com.transsion.',
  'com.nothing.',
];

export const isHomeScreen = (appId: string): boolean =>
  HOME_SCREENS.has(appId) ||
  (PHONE_MAKERS.some((prefix) => appId.startsWith(prefix)) &&
    appId.split('.').some((part) => /launcher\d*$/i.test(part)));

/**
 * The app to show first: the one with the most sessions that is not a home screen, else the
 * first. `apps` comes most sessions first, as the Hub sends it.
 */
export function defaultTrendApp<T extends { appId: string }>(apps: T[]): T | undefined {
  return apps.find((a) => !isHomeScreen(a.appId)) ?? apps[0];
}

type TrendApp = { appId: string; platform: string | null };

/** A trend's app and kind of phone as one key, the form the app picker keeps. */
export const trendAppKey = (a: TrendApp): string => JSON.stringify([a.appId, a.platform]);

/**
 * The app a trend shows after its figures arrive: the one already chosen while this filter
 * still has figures for it, else the build's own (`preferred`), else `defaultTrendApp`, else
 * none (''). Keys are `trendAppKey`s.
 */
export function chooseTrendApp(chosen: string, preferred: string, apps: TrendApp[]): string {
  const keys = apps.map(trendAppKey);
  if (keys.includes(chosen)) return chosen;
  if (keys.includes(preferred)) return preferred;
  const first = defaultTrendApp(apps);
  return first ? trendAppKey(first) : '';
}
