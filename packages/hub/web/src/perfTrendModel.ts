// Which app the performance trend shows first (PERF-012, docs/adr/0035). No React here, so the
// rule can be tested on its own (test/dashboard/web-perf-trend.spec.ts).

/**
 * Apps a phone shows when nothing else is open: the home screen, the lock screen and the
 * notification shade. A session that names no app is sampled for whatever is in front (the
 * Node's foreground app), so on an idle phone these collect the most sessions without being
 * anything a person tests. A package segment with "launcher" in it covers most home screens
 * (com.android.launcher3, com.sec.android.app.launcher, com.google.android.apps.nexuslauncher);
 * the rest are named.
 */
const HOME_SCREENS = new Set(['com.android.systemui', 'com.miui.home', 'com.apple.springboard']);

export const isHomeScreen = (appId: string): boolean =>
  HOME_SCREENS.has(appId) || appId.split('.').some((part) => /launcher/i.test(part));

/**
 * The app to show first: the one with the most sessions that is not a home screen, else the
 * first. `apps` comes most sessions first, as the Hub sends it.
 */
export function defaultTrendApp<T extends { appId: string }>(apps: T[]): T | undefined {
  return apps.find((a) => !isHomeScreen(a.appId)) ?? apps[0];
}
