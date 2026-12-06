/**
 * What a test says about itself (its id, suite, role, variant) and what a build says about its
 * source. Pure functions: a bad value is dropped and named, never thrown, because a session
 * must not fail to start over a label.
 */
import { messageText, wellFormed } from './text';

export interface TestRef {
  testCase: string;
  suite: string | null;
  role: string | null;
  variant: string | null;
}

export interface BuildInfo {
  commit?: string;
  branch?: string;
  pullRequest?: number;
  repository?: string;
  runUrl?: string;
  provider?: string;
}

export const TEST_ID_MAX = 512;
const SUITE_MAX = 200;
export const VARIANT_MAX = 100;
const ROLE_MAX = 40;
const MESSAGE_MAX = 4000;
const BRANCH_MAX = 200;
const REPOSITORY_MAX = 200;
const RUN_URL_MAX = 2000;
const PROVIDER_MAX = 40;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * A label: a non-empty string within its limit. Surrounding space is not part of an id. One with
 * NUL is not one (Postgres text refuses it, and a stripped id would name another test); a lone
 * surrogate becomes U+FFFD, as the report readers store it.
 */
function label(value: unknown, max: number): string | null {
  if (typeof value !== 'string' || value.includes('\u0000')) return null;
  const text = wellFormed(value.trim());
  return text.length > 0 && text.length <= max ? text : null;
}

/** First value the test set under `name`, options first as Appium lifts them over the top level. */
function ownValue(caps: Record<string, unknown>, name: string): unknown {
  return [caps['appium:options'], caps['xenon:options'], caps]
    .filter(isObject)
    .flatMap((source) => [source[`xenon:${name}`], source[name]])
    .find((value) => value !== undefined && value !== null && value !== '');
}

export function testRefOf(caps: Record<string, unknown>): {
  ref: TestRef | null;
  dropped: string[];
} {
  const dropped: string[] = [];
  const read = (name: string, capability: string, max: number): string | null => {
    const raw = ownValue(caps, name);
    if (raw === undefined) return null;
    const value = label(raw, max);
    if (value === null) dropped.push(capability);
    return value;
  };

  const testCase = read('testCase', 'xenon:testCase', TEST_ID_MAX);
  // Without an id the rest label nothing, so they are not worth reporting on.
  if (testCase === null) return { ref: null, dropped };
  return {
    ref: {
      testCase,
      suite: read('suite', 'xenon:suite', SUITE_MAX),
      role: read('role', 'xenon:role', ROLE_MAX),
      variant: read('testVariant', 'xenon:testVariant', VARIANT_MAX),
    },
    dropped,
  };
}

/** `startTest` arguments; a string result is the refusal message. */
export function testRefFromArgs(arg: unknown): TestRef | string {
  const source = typeof arg === 'string' ? { testCase: arg } : arg;
  if (!isObject(source))
    return 'startTest needs a test id, or { testCase, suite?, role?, variant? }';
  const testCase = label(source.testCase, TEST_ID_MAX);
  if (testCase === null)
    return `testCase must be a non-empty string of at most ${TEST_ID_MAX} characters, without NUL`;

  const optional = (name: 'suite' | 'role' | 'variant', max: number): string | null | undefined => {
    const raw = source[name];
    if (raw === undefined || raw === null || raw === '') return null;
    const value = label(raw, max);
    return value ?? undefined;
  };
  const suite = optional('suite', SUITE_MAX);
  const role = optional('role', ROLE_MAX);
  const variant = optional('variant', VARIANT_MAX);
  if (suite === undefined)
    return `suite must be a string of at most ${SUITE_MAX} characters, without NUL`;
  if (role === undefined)
    return `role must be a string of at most ${ROLE_MAX} characters, without NUL`;
  if (variant === undefined)
    return `variant must be a string of at most ${VARIANT_MAX} characters, without NUL`;
  return { testCase, suite, role, variant };
}

const STATUSES = ['passed', 'failed', 'skipped'] as const;
type Status = (typeof STATUSES)[number];

/** `endTest` arguments; a string result is the refusal message. */
export function endVerdictFromArgs(
  arg: unknown,
): { status: Status; message: string | null } | string {
  const source = typeof arg === 'string' ? { status: arg } : arg;
  const refusal = 'endTest needs a status of passed, failed or skipped, and optionally a message';
  if (!isObject(source)) return refusal;
  const status = STATUSES.find((s) => s === source.status);
  if (!status) return refusal;
  const raw = source.message;
  if (raw === undefined || raw === null) return { status, message: null };
  if (typeof raw !== 'string') return 'message must be a string';
  // As the report readers keep it: a NUL or a split pair must not lose the verdict it explains.
  return { status, message: messageText(raw, MESSAGE_MAX) };
}

/** What a build says about its source; a field that does not fit is left out and named. */
export function buildInfoOf(value: unknown): { info: BuildInfo; refused: string[] } {
  const info: BuildInfo = {};
  const refused: string[] = [];
  if (value === undefined || value === null) return { info, refused };
  if (!isObject(value)) return { info, refused: ['buildInfo'] };

  const take = (name: keyof BuildInfo, accept: (raw: unknown) => unknown): void => {
    const raw = value[name];
    if (raw === undefined || raw === null) return;
    const ok = accept(raw);
    if (ok === undefined) refused.push(name);
    else (info as Record<string, unknown>)[name] = ok;
  };
  const text = (max: number) => (raw: unknown) => label(raw, max) ?? undefined;

  take('commit', (raw) =>
    typeof raw === 'string' && /^[0-9a-f]{7,64}$/i.test(raw) ? raw : undefined,
  );
  take('branch', text(BRANCH_MAX));
  take('pullRequest', (raw) =>
    typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0 ? raw : undefined,
  );
  take('repository', text(REPOSITORY_MAX));
  take('runUrl', (raw) => {
    if (typeof raw !== 'string') return undefined;
    const text = raw.trim();
    if (text.length === 0 || text.length > RUN_URL_MAX) return undefined;
    // `new URL` accepts NUL and a lone surrogate, which Postgres text cannot hold: a link with
    // either is no link, never a 500 or a lost session start.
    if (text.includes('\u0000') || wellFormed(text) !== text) return undefined;
    try {
      const url = new URL(text);
      // It is shown as a link to whoever may see the build: never one that carries a secret.
      if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return undefined;
      return text;
    } catch {
      return undefined;
    }
  });
  take('provider', text(PROVIDER_MAX));
  return { info, refused };
}

/** The `Build` columns a build information sets; a field not given is left out (kept). */
export function buildColumnsOf(info: BuildInfo): Record<string, string | number> {
  return {
    ...(info.commit !== undefined && { commitSha: info.commit }),
    ...(info.branch !== undefined && { branch: info.branch }),
    ...(info.pullRequest !== undefined && { pullRequest: info.pullRequest }),
    ...(info.repository !== undefined && { repository: info.repository }),
    ...(info.runUrl !== undefined && { runUrl: info.runUrl }),
    ...(info.provider !== undefined && { ciProvider: info.provider }),
  };
}

/**
 * What a session's capabilities say about its test and build that cannot be read, by capability
 * name only: `xenon:buildInfo` when it is not an object, else `xenon:buildInfo.<field>`.
 */
export function ignoredCapabilities(caps: Record<string, unknown>): string[] {
  const { refused } = buildInfoOf(caps['xenon:buildInfo']);
  return [
    ...testRefOf(caps).dropped,
    ...refused.map((field) =>
      field === 'buildInfo' ? 'xenon:buildInfo' : `xenon:buildInfo.${field}`,
    ),
  ];
}

/** The variant a test gets when it names none: its device's platform. */
export function defaultVariant(platform: string | null): string {
  const p = platform?.toLowerCase();
  return p === 'android' || p === 'ios' ? p : '';
}
