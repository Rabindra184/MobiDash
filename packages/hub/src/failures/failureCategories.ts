/**
 * What a failed v1 session is filed under (`Session.failure_category`, docs/adr/0036): the Xenon
 * plugin's rules, ported unchanged so the two agree on every text the drivers, Appium and a test
 * send, and before them the Hub's own end reasons, matched whole.
 *
 * Plugin source: services/dashboard/failureCategories.ts (2.39). A rule matches a W3C error code
 * exactly (`codes`), or a phrase anywhere in the reason or a command's error or message
 * (`phrases`), ignoring case. Rules are tried in this order.
 */

/** A session the server's restart or shutdown ended. SessionManager also writes it at boot. */
export const HUB_RESTART_CATEGORY = 'HUB_RESTART';

/** What a failure that matches no rule is filed as. */
export const UNMATCHED_CATEGORY = 'UNKNOWN';

export interface FailureRule {
  category: string;
  /**
   * W3C error codes (`value.error` of a WebDriver answer), matched whole.
   * A reason Xenon wrote whole is matched the same way ('Hub shutdown').
   */
  codes: readonly string[];
  /** Text matched anywhere in a reason, error or message, ignoring case. */
  phrases: readonly string[];
}

/** A session the Hub could not start on the device it was given (new here; the plugin has none). */
export const NOT_STARTED_CATEGORY = 'SESSION_NOT_STARTED';

/**
 * The reasons this Hub itself ends a failed session with, each filed on purpose
 * (`AutomationService.finish`, `LeasedSessionService`). Matched whole, before every rule.
 */
export const HUB_REASONS: Readonly<Record<string, string>> = {
  'hub shutting down': HUB_RESTART_CATEGORY,
  // Found running at startup without a live lease (`SessionHistory.recoverOrphans`, `HUB_RESTART`).
  hub_restart: HUB_RESTART_CATEGORY,
  // The Node or the phone went away mid-session, or another grant took the device.
  'device connection lost': 'SESSION_LOST',
  'lease lost': 'SESSION_LOST',
  // The client stopped sending commands: the Hub's own new-command timeout.
  'lease expired': 'TIMEOUT',
  appium_start_failed: NOT_STARTED_CATEGORY,
  appium_session_failed: NOT_STARTED_CATEGORY,
  network_tunnel_unsupported: NOT_STARTED_CATEGORY,
  network_capture_unsupported: NOT_STARTED_CATEGORY,
  'network profile not applied': NOT_STARTED_CATEGORY,
  // A library app (ADR-0060): the build failed the Node's fetch or checks, or the Hub refused it
  // after the grant (deleted, hidden, an older Node).
  library_app_failed: NOT_STARTED_CATEGORY,
  library_app_unavailable: NOT_STARTED_CATEGORY,
  app_install_not_allowed: NOT_STARTED_CATEGORY,
  performance_thresholds_unsupported: NOT_STARTED_CATEGORY,
  no_device: NOT_STARTED_CATEGORY,
  // A test of the session said it failed (`xenon: endTest`, a test-case end over REST). Filed as
  // a test's own verdict is (`failed_by_test`): no rule names a failed assertion.
  test_failed: UNMATCHED_CATEGORY,
};

export const FAILURE_RULES: readonly FailureRule[] = [
  {
    // The plugin's ShutdownCoordinator: the whole reason, never a phrase in one.
    category: HUB_RESTART_CATEGORY,
    codes: ['Hub shutdown'],
    phrases: [],
  },
  {
    // Before SESSION_LOST: a proxied connect that fails with EMFILE ("Could
    // not proxy command ... connect EMFILE") is the server out of files, not
    // the helper gone. Not a bare "EMFILE": that is a substring of a locator
    // such as "systemFileList".
    category: 'SYSTEM_OVERLOAD',
    codes: [],
    phrases: ['OutOfMemory', 'too many open files', 'connect EMFILE'],
  },
  {
    // The phone's automation helper (WebDriverAgent, the UiAutomator2
    // server, Chromedriver) or the session itself went away during the run.
    category: 'SESSION_LOST',
    codes: ['invalid session id'],
    phrases: [
      // base-driver's proxy, when the helper doesn't answer at all (socket
      // hang up, ECONNREFUSED, a read time-out).
      'Could not proxy command to the remote server',
      // UiAutomator2: its server's instrumentation exited ("probably crashed"
      // is the helper, not the app), or the phone went away.
      'instrumentation process is not running',
      // WebDriverAgent restarted and lost the session.
      'Session does not exist',
      'A session is either terminated or not started',
      // Appium's own, when a command races the session's end.
      'The session with id',
      // Appium ended the session itself (onUnexpectedShutdown).
      'unexpectedly shut down',
      'Driver shut down unexpectedly',
      'Chromedriver quit unexpectedly',
      // XCUITest's commandTimeouts, which then ends the session.
      'Appium did not get any response from',
      // Xenon lost the session: OrphanSweeper, SessionHeartbeatService, and
      // the hub's answer for a node it can't reach (forwardToNode).
      'Session heartbeat timeout',
      'Session terminal failure',
      'The node no longer has this session',
      'Node session status failed',
      'could not reach the node running this session',
    ],
  },
  {
    category: 'APP_CRASH',
    codes: [],
    phrases: [
      // WebDriverAgent, when the app under test is gone.
      'is not running, possibly crashed',
      // A test's own words.
      'The application has crashed',
      'Application not responding',
      'process has died',
      'activity has died',
    ],
  },
  {
    category: 'STALE_ELEMENT',
    codes: ['stale element reference'],
    phrases: [
      // base-driver's and WebDriverAgent's default, and the UiAutomator2
      // server's.
      'no longer attached to the DOM',
      // The UiAutomator2 server's cache. "not present in the cache or has
      // expired" is answered as "no such element", hence this rule first.
      'does not exist in DOM anymore',
      'do not exist in DOM anymore',
      'is not linked to the same object in DOM anymore',
      'is not present in the cache or has expired',
      'StaleObjectException',
      // WebDriverAgent's cache and snapshots.
      'expired from the internal cache',
      'is not present in the current view anymore',
      // Safari and web views on an iPhone.
      'Element does not exist in cache',
    ],
  },
  {
    // Specific phrases only: a bare "timeout" also matched Xenon's own
    // autowait misses, a hung helper, heartbeat reasons and command titles.
    category: 'TIMEOUT',
    codes: ['timeout', 'script timeout'],
    phrases: [
      'New Command Timeout of',
      'timed out due to inactivity',
      // base-driver's defaults for `timeout` and `script timeout`.
      'did not complete before its timeout expired',
      'Timed out waiting for asynchronous script result',
      // XCUITest and WebDriverAgent.
      'waiting for XCTest to complete',
      'cannot be launched within',
      'Timed out while waiting until the screen gets locked',
      'Did not receive any expected',
      // UiAutomator2, when the app never lets the screen go idle (an endless
      // animation, a video, a busy main thread) and it can't be read.
      'hogging the main UI thread',
      // A test's own words (Selenium's exception).
      'TimeoutException',
    ],
  },
  {
    category: 'ELEMENT_NOT_FOUND',
    codes: ['no such element'],
    phrases: [
      'An element could not be located',
      // WebDriverAgent's identifier and predicate lookups.
      "didn't match any elements",
      // A test's own words (NoSuchElementException).
      'NoSuchElement',
    ],
  },
  {
    // No native driver reports a blocking prompt: it shows up as Element not
    // found. Only web pages on an iPhone, and a test's own words.
    category: 'PERMISSION_BLOCKED',
    codes: ['unexpected alert open'],
    phrases: [
      'A modal dialog was open',
      'Permission alert',
      'Security alert',
      'Always Allow',
      'Allow while using app',
    ],
  },
];

/** The app under test crashed: a rule above, or a crash the Node saw (docs/adr/0058). */
export const APP_CRASH_CATEGORY = 'APP_CRASH';
/**
 * The app under test stopped answering (an Android ANR, an iPhone watchdog kill), as the Node saw
 * it (docs/adr/0058). New here; the plugin has none, and no text rule files under it.
 */
export const APP_NOT_RESPONDING_CATEGORY = 'APP_NOT_RESPONDING';

/** Every category the failure analysis writes, upper case as stored. */
export const ANALYSIS_CATEGORIES: readonly string[] = [
  ...new Set([
    NOT_STARTED_CATEGORY,
    ...FAILURE_RULES.map((r) => r.category),
    APP_NOT_RESPONDING_CATEGORY,
    UNMATCHED_CATEGORY,
  ]),
];

/**
 * Categories no longer written, which sessions filed through 2.15 still hold.
 * Their runbooks stay. WDA_FAILURE's live cases are SESSION_LOST now, and
 * XENON_COMMAND_FAILURE matched nothing real but base-driver's default
 * stale-element text, which is STALE_ELEMENT.
 */
export const RETIRED_CATEGORIES: readonly string[] = ['WDA_FAILURE', 'XENON_COMMAND_FAILURE'];

/**
 * The category of a message Xenon itself throws, by how it starts. These
 * quote the test's selector, which may hold any rule's phrase ("Allow
 * notifications to be enabled"), so they are read before the rules.
 */
export function xenonOwnCategory(text: string): string | undefined {
  const t = text.trim();
  // CommandInterceptor's autowait: an element that never became enabled, or
  // one that was never found.
  if (t.startsWith('Autowait timed out after ')) {
    return t.endsWith(' to be enabled') ? 'TIMEOUT' : 'ELEMENT_NOT_FOUND';
  }
  // OmniVision's miss, and an element id Xenon doesn't hold.
  if (t.startsWith('Xenon found nothing on the screen matching ')) return 'ELEMENT_NOT_FOUND';
  if (t.startsWith('Xenon has no element ')) return 'ELEMENT_NOT_FOUND';
  return undefined;
}

/** What a failed command said: its W3C code (on a hub's rows) and its message. */
export interface CommandError {
  /** `value.error`: a W3C code in a full WebDriver answer, the message itself in this server's own rows. */
  error?: string;
  /** `value.message`, when the answer has one. */
  message?: string;
}

const norm = (s: string) => s.trim().toLowerCase();

function ruleFor(texts: string[], codes: string[]): string | undefined {
  for (const t of texts) {
    const own = xenonOwnCategory(t);
    if (own) return own;
  }
  const haystack = texts.map(norm);
  const codeSet = new Set(codes.map(norm));
  for (const rule of FAILURE_RULES) {
    if (rule.codes.some((c) => codeSet.has(norm(c)))) return rule.category;
    if (rule.phrases.some((p) => haystack.some((t) => t.includes(norm(p))))) return rule.category;
  }
  return undefined;
}

/**
 * A failed session's category, from its failure reason and its failed
 * commands (newest first).
 *
 * The failure that ended the session decides alone: the reason, read with the
 * newest failed command when the reason was taken from it (for a session on
 * a node's phone the reason is that command's bare code, "no such element",
 * and its message says more). A reason no rule matches is UNKNOWN: an earlier
 * failure the test recovered from, or a find it expected to fail, doesn't
 * decide. Only a session with no reason at all is read from its failed
 * commands, newest first.
 */
export function categorizeFailure(reason: string, failedCommands: CommandError[]): string {
  const said = (c: CommandError) => [c.error, c.message].filter((s): s is string => !!s);
  const codesOf = (c: CommandError) => (c.error ? [c.error] : []);
  const r = reason.trim();
  const hub = HUB_REASONS[r.toLowerCase()];
  if (hub) return hub;

  if (r) {
    const newest = failedCommands[0];
    const fromNewest = !!newest && said(newest).some((s) => norm(s) === norm(r));
    const category = fromNewest
      ? ruleFor([r, ...said(newest)], codesOf(newest))
      : ruleFor([r], [r]);
    return category ?? UNMATCHED_CATEGORY;
  }

  for (const c of failedCommands) {
    const category = ruleFor(said(c), codesOf(c));
    if (category) return category;
  }
  return UNMATCHED_CATEGORY;
}

/**
 * The category of a reason this Hub itself ended the session with ('Hub shutdown' too), else
 * undefined. A crash never re-files such a session: the Hub knows why it ended it.
 */
export function hubReasonCategory(reason: string | null | undefined): string | undefined {
  const r = (reason ?? '').trim().toLowerCase();
  if (!r) return undefined;
  if (r === 'hub shutdown') return HUB_RESTART_CATEGORY;
  return HUB_REASONS[r];
}

/**
 * The Hub's own end reasons a crash of the session's app may still re-file (docs/adr/0058): the
 * Hub ended the session on the test's word, not knowing why the test failed, so the crash says
 * more.
 */
const CRASH_MAY_REFILE: ReadonlySet<string> = new Set(['test_failed']);

/**
 * Whether a session's category stays as its end reason filed it whatever crashed: one of the
 * Hub's own reasons, except those a crash may still re-file. Both crash-filing sites ask this.
 */
export function keepsHubCategory(reason: string | null | undefined): boolean {
  const r = (reason ?? '').trim().toLowerCase();
  return hubReasonCategory(r) !== undefined && !CRASH_MAY_REFILE.has(r);
}

/** What a crash the Node saw needs to be for filing (`session_crashes`, docs/adr/0058). */
export interface CrashFact {
  kind: 'crash' | 'anr';
  /**
   * The session's own app; null when the session names none. Only `true` files a session: with no
   * app named, a crash of Play services, a system app or Appium's own server would misfile it.
   */
  app: boolean | null;
  at: number;
  id: string;
}

/**
 * A failed session's category once its crashes are known: the Hub's own end reasons keep theirs
 * (`keepsHubCategory`: a failed test's does not); otherwise the earliest crash of the session's named app files it under
 * APP_CRASH or APP_NOT_RESPONDING. A crash of another process, or any crash of a session naming no
 * app, never counts (it is still recorded and shown).
 */
export function categorizeWithCrashes(
  reason: string | null | undefined,
  category: string,
  crashes: readonly CrashFact[],
): string {
  if (keepsHubCategory(reason)) return category;
  const id = (c: CrashFact) => BigInt(/^\d+$/.test(c.id) ? c.id : '0');
  const first = crashes
    .filter((c) => c.app === true)
    .sort((a, b) => a.at - b.at || (id(a) < id(b) ? -1 : id(a) > id(b) ? 1 : 0))[0];
  if (!first) return category;
  return first.kind === 'anr' ? APP_NOT_RESPONDING_CATEGORY : APP_CRASH_CATEGORY;
}
