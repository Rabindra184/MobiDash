/**
 * The live inspector on Remote control (docs/adr/0042): its own Appium session on the device, the
 * element tree beside the live screen, an element picked by a click on the screen or in the tree,
 * its attributes and locators checked live, and actions on it through the same session. Also: finds
 * by OCR text or AI description (ADR-0041), library apps installed and opened under the session,
 * and code copied and recorded in Java, Python or WebdriverIO.
 *
 * Attached to a running test instead (ADR-0042, amended 2026-11-29), it reads the test's tree and
 * checks locators, and nothing else: no actions, recorder, OCR or AI finds, apps or touches.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  MousePointerClick,
  RefreshCw,
  ScanSearch,
} from 'lucide-react';
import { Btn, IconApps, IconChevDown, IconChevRight, IconCopy, Status } from '../primitives';
import type { StateTone } from '../primitives';
import {
  CODE_LANGUAGES,
  codeLanguageOf,
  findByKey,
  labelOf,
  locatorCode,
  nodeAt,
  parseSource,
  suggestLocators,
  type CodeLanguage,
  type InspectorNode,
  type Locator,
  type Platform,
} from '../inspector/source';
import { codeFor, type RecordedStep } from '../inspector/recorder';
import {
  attachInspection,
  back,
  elementText,
  endInspection,
  keepAlive,
  pageSource,
  pointer,
  startInspection,
  testLocator,
  uiInventory,
  verifyLocator,
  windowSize,
  type InspectorSession,
  type InventoryWord,
  type VerifyResult,
  type VisionMatch,
  type VisionStrategy,
} from '../inspector/webdriver';
import { readLater, testEnded } from '../inspector/wire';

export type InspectMode = 'select' | 'interact';

type Check =
  | { state: 'checking' }
  | { state: 'done'; result: VerifyResult }
  | { state: 'error'; message: string };

const locatorKey = (l: Locator) => `${l.strategy}\u0000${l.selector}`;

/** What says two nodes of two reads are the same element: type and identifying attributes. */
const identityOf = (n: InspectorNode) =>
  [
    n.type,
    ...['resource-id', 'content-desc', 'text', 'name', 'label'].map((k) => n.attributes[k] ?? ''),
  ].join('\u0000');
const KEEP_ALIVE_MS = 30_000;
/** After an action the screen settles before the tree is read again. */
const SETTLE_MS = 700;
/** A tap on a vision match holds as briefly as the Hub's own vision taps. */
const MATCH_TAP_MS = 100;

/** Said when the test an attached inspector reads from has ended. */
export const TEST_ENDED = 'The test has ended. The inspector is no longer attached.';

/**
 * An attached read, tried again a few times when the Hub says "not now" (another read of the
 * test running, or reads coming faster than it allows), never queued without end.
 */
async function politely<T>(read: () => Promise<T>, tries = 4): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await read();
    } catch (err) {
      if (!readLater(err) || i >= tries) throw err;
      await new Promise((r) => setTimeout(r, 350 * i));
    }
  }
}

/** The client language copied and recorded in, kept in this browser. */
const LANGUAGE_KEY = 'xenon.inspector.language';

function storedLanguage(): CodeLanguage {
  try {
    return codeLanguageOf(globalThis.localStorage?.getItem(LANGUAGE_KEY));
  } catch {
    return 'java';
  }
}

export const languageName = (l: CodeLanguage) =>
  CODE_LANGUAGES.find(([k]) => k === l)?.[1] ?? 'Java';

/** The last find by text or description, and what it matched on the screen. */
export type VisionFind =
  | { state: 'finding'; strategy: VisionStrategy; query: string }
  | { state: 'done'; strategy: VisionStrategy; query: string; matches: VisionMatch[] }
  | { state: 'refused'; strategy: VisionStrategy; query: string; message: string };

/** The inspector's state and actions, shared by the panel and the overlay on the screen. */
export function useInspector(udid: string, platform: Platform) {
  const [session, setSession] = useState<InspectorSession | null>(null);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tree, setTree] = useState<InspectorNode | null>(null);
  const [window, setWindow] = useState<{ width: number; height: number } | null>(null);
  const [loading, setLoading] = useState(false);
  const [mode, setMode] = useState<InspectMode>('select');
  const [hovered, setHovered] = useState<string | null>(null);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [checks, setChecks] = useState<Record<string, Check>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [language, setLanguageState] = useState<CodeLanguage>(storedLanguage);
  const [visionFind, setVisionFind] = useState<VisionFind | null>(null);
  const [words, setWords] = useState<InventoryWord[] | null>(null);
  /**
   * The session now, set the moment it changes (not at the next render): a read that lands later
   * compares against it and drops its answer when the session ended or was replaced meanwhile.
   */
  const sessionRef = useRef<InspectorSession | null>(null);
  /** True from a start or attach until it settles: a second one would orphan the first's session. */
  const startingRef = useRef(false);
  /** Bumped by a stop and by leaving the page: a start still out compares it to know it was dropped. */
  const letGo = useRef(0);
  /** Bumped by each find and each re-read: only the latest find's answer is shown. */
  const findSeq = useRef(0);
  const treeRef = useRef<InspectorNode | null>(null);
  treeRef.current = tree;
  // The recorder (docs/adr/0042): each action that succeeds while it runs becomes a step.
  const [recording, setRecording] = useState(false);
  const [steps, setSteps] = useState<RecordedStep[]>([]);

  /**
   * Every path that lets go of the session ends here, so none leaves a tree, a pick, checks, a
   * recording or vision results from a session that is gone. The steps stay to copy.
   */
  const teardown = useCallback(() => {
    sessionRef.current = null;
    setSession(null);
    setTree(null);
    setWindow(null);
    setLoading(false);
    setSelectedKey(null);
    setHovered(null);
    setChecks({});
    setNote(null);
    findSeq.current += 1;
    setVisionFind(null);
    setWords(null);
    setRecording(false);
  }, []);

  const refresh = useCallback(
    async (s: InspectorSession | null = sessionRef.current) => {
      if (!s) return;
      setLoading(true);
      // The viewer may have stopped or replaced the session while this read was out.
      const current = () => sessionRef.current === s;
      try {
        // Attached, one read at a time: the Hub runs one per test, so the test waits for one only.
        const [xml, size] = s.attached
          ? [await politely(() => pageSource(s)), await politely(() => windowSize(s))]
          : await Promise.all([pageSource(s), windowSize(s)]);
        const root = parseSource(xml, new DOMParser());
        if (!root) throw new Error('The page source could not be read');
        if (!current()) return;
        // A key is a path of child positions: after the screen changed, the same path may be
        // another element. The pick survives only if it is still the same element.
        setSelectedKey((key) => {
          const before = key && treeRef.current ? findByKey(treeRef.current, key) : null;
          const after = key ? findByKey(root, key) : null;
          return before && after && identityOf(before) === identityOf(after) ? key : null;
        });
        setTree(root);
        // Matches and words were read from the screen before: they may no longer be where shown.
        // A find still running was asked of that screen too, so its answer is dropped.
        findSeq.current += 1;
        setVisionFind(null);
        setWords(null);
        setWindow(size.width > 0 && size.height > 0 ? size : null);
        setError(null);
      } catch (err: any) {
        if (!current()) return;
        // Attached: an ended test, or one this viewer may not read, leaves nothing to show.
        if (s.attached && (testEnded(err) || err?.status === 403)) {
          setError(
            testEnded(err) ? TEST_ENDED : (err?.message ?? 'Not allowed to inspect this test'),
          );
          teardown();
          return;
        }
        setError(err?.message ?? 'The page source could not be read');
      } finally {
        if (current()) setLoading(false);
      }
    },
    [teardown],
  );

  const start = useCallback(async () => {
    if (sessionRef.current || startingRef.current) return;
    startingRef.current = true;
    setStarting(true);
    setError(null);
    setNote(null);
    const ticket = letGo.current;
    try {
      const s = await startInspection(udid, platform);
      // Stopped, or the page left, while Appium was starting: end what started, don't show it.
      if (letGo.current !== ticket) {
        void endInspection(s);
        return;
      }
      sessionRef.current = s;
      setSession(s);
      await refresh(s);
    } catch (err: any) {
      setError(err?.message ?? 'The inspector session could not start');
    } finally {
      startingRef.current = false;
      setStarting(false);
    }
  }, [udid, platform, refresh]);

  /**
   * Attach to the running test of Xenon session `sessionId`, read only. The first read is the
   * attach the Hub checks and audits; a refusal (someone else's test, an ended one) says why.
   */
  const attach = useCallback(
    async (sessionId: string) => {
      if (startingRef.current) return;
      // Opened from a running test, that test is what the viewer asked for: let go of any
      // session open here first rather than ignore the request.
      const open = sessionRef.current;
      if (open) {
        if (open.attached && open.sessionId === sessionId) return;
        teardown();
        void endInspection(open);
      }
      startingRef.current = true;
      setStarting(true);
      setError(null);
      setNote(null);
      setMode('select');
      try {
        const s = attachInspection(sessionId, platform);
        sessionRef.current = s;
        setSession(s);
        await refresh(s);
      } finally {
        startingRef.current = false;
        setStarting(false);
      }
    },
    [platform, refresh, teardown],
  );

  const stop = useCallback(async () => {
    const s = sessionRef.current;
    letGo.current += 1;
    teardown();
    if (s) await endInspection(s);
  }, [teardown]);

  // Alive while open; ended when the viewer leaves the page or the device.
  useEffect(() => {
    if (!session) return;
    const timer = setInterval(() => {
      keepAlive(session).catch((err: any) => {
        // Attached, only the test's end detaches; anything else is a read to try again later.
        if (session.attached && !testEnded(err)) return;
        if (sessionRef.current !== session) return;
        setError(session.attached ? TEST_ENDED : (err?.message ?? 'The inspector session ended'));
        teardown();
      });
    }, KEEP_ALIVE_MS);
    const onHide = () => void endInspection(session);
    globalThis.addEventListener('pagehide', onHide);
    return () => {
      clearInterval(timer);
      globalThis.removeEventListener('pagehide', onHide);
    };
  }, [session]);
  useEffect(
    () => () => {
      letGo.current += 1;
      if (sessionRef.current) void endInspection(sessionRef.current);
    },
    [],
  );

  const selected = useMemo(
    () => (tree && selectedKey ? findByKey(tree, selectedKey) : null),
    [tree, selectedKey],
  );
  const locators = useMemo(
    () => (selected ? suggestLocators(selected, platform) : []),
    [selected, platform],
  );

  // Every suggested locator is run for real, one at a time, when an element is picked or its
  // locators change; a re-read that leaves them as they were runs nothing.
  const locatorSignature = locators.map(locatorKey).join('\n');
  useEffect(() => {
    const s = sessionRef.current;
    if (!s || locators.length === 0) return;
    let cancelled = false;
    setChecks(
      Object.fromEntries(locators.map((l) => [locatorKey(l), { state: 'checking' } as Check])),
    );
    void (async () => {
      for (const l of locators) {
        if (cancelled) return;
        let check: Check;
        try {
          check = {
            state: 'done',
            result: s.attached
              ? await politely(() => verifyLocator(s, l))
              : await verifyLocator(s, l),
          };
        } catch (err: any) {
          if (s.attached && testEnded(err)) {
            if (sessionRef.current === s) {
              setError(TEST_ENDED);
              teardown();
            }
            return;
          }
          check = { state: 'error', message: err?.message ?? 'not checked' };
        }
        if (!cancelled) setChecks((c) => ({ ...c, [locatorKey(l)]: check }));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [locatorSignature]);

  /** Pick the element under a point in the driver's units. */
  const selectAt = useCallback(
    (x: number, y: number) => {
      if (!tree) return;
      const node = nodeAt(tree, x, y);
      setSelectedKey(node?.key ?? null);
      setNote(null);
    },
    [tree],
  );

  /** The first locator that matched exactly one element: what actions go through. */
  const unique = locators.find((l) => {
    const c = checks[locatorKey(l)];
    return c?.state === 'done' && c.result.count === 1;
  });

  const recordingRef = useRef(false);
  recordingRef.current = recording;

  const act = useCallback(
    async (
      label: string,
      run: (s: InspectorSession) => Promise<string | void>,
      step?: RecordedStep,
    ) => {
      const s = sessionRef.current;
      // Attached to a running test, nothing acts on its device (the buttons are disabled too).
      if (!s || s.attached) return;
      setBusy(label);
      setNote(null);
      try {
        const said = await run(s);
        if (step && recordingRef.current) setSteps((list) => [...list, step]);
        setNote(said || `${label}: done`);
        await new Promise((r) => setTimeout(r, SETTLE_MS));
        await refresh(s);
      } catch (err: any) {
        setNote(`${label}: ${err?.message ?? 'failed'}`);
      } finally {
        setBusy(null);
      }
    },
    [refresh],
  );

  const setLanguage = useCallback((l: CodeLanguage) => {
    setLanguageState(l);
    try {
      globalThis.localStorage?.setItem(LANGUAGE_KEY, l);
    } catch {
      // Storage off (a private window): the choice lasts for this page only.
    }
  }, []);

  /**
   * Find on the screen by OCR text or an AI description (ADR-0041). Run on request only: a
   * description find sends a screenshot to the organisation's AI provider and is audited.
   */
  const findOnScreen = useCallback(async (strategy: VisionStrategy, query: string) => {
    const s = sessionRef.current;
    const q = query.trim();
    if (!s || !q || s.attached) return;
    const seq = ++findSeq.current;
    setVisionFind({ state: 'finding', strategy, query: q });
    try {
      const matches = await testLocator(s, strategy, q);
      if (seq !== findSeq.current) return;
      setVisionFind({ state: 'done', strategy, query: q, matches });
    } catch (err: any) {
      if (seq !== findSeq.current) return;
      setVisionFind({
        state: 'refused',
        strategy,
        query: q,
        message: err?.message ?? 'The Hub could not run the find',
      });
    }
  }, []);

  /** A tap at a match's centre; not recorded, as it names no element a client can find. */
  const tapMatch = useCallback(
    (match: VisionMatch, n: number) => {
      const at = {
        x: match.rect.x + match.rect.width / 2,
        y: match.rect.y + match.rect.height / 2,
      };
      void act(`Tap match ${n}`, (s) => pointer(s, at, null, MATCH_TAP_MS));
    },
    [act],
  );

  const readWords = useCallback(async () => {
    const s = sessionRef.current;
    if (!s || s.attached) return;
    // A re-read or stop while OCR runs bumps the sequence: the words were of the screen before.
    const seq = findSeq.current;
    setBusy('Reading the words on screen');
    try {
      const read = await uiInventory(s);
      if (seq === findSeq.current) setWords(read);
    } catch (err: any) {
      if (seq === findSeq.current) setNote(`Words on screen: ${err?.message ?? 'failed'}`);
    } finally {
      setBusy(null);
    }
  }, []);

  // Input through the live stream changes the screen behind the tree: read it again once the
  // screen has settled, and only once for a burst of touches.
  const settleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const screenChanged = useCallback(() => {
    // Attached, the test changes the screen all the time: the tree is read on Refresh only.
    if (!sessionRef.current || sessionRef.current.attached) return;
    if (settleTimer.current) clearTimeout(settleTimer.current);
    settleTimer.current = setTimeout(() => void refresh(), SETTLE_MS * 2);
  }, [refresh]);
  useEffect(() => () => void (settleTimer.current && clearTimeout(settleTimer.current)), []);

  return {
    session,
    screenChanged,
    starting,
    error,
    tree,
    window,
    loading,
    mode,
    setMode,
    hovered,
    setHovered,
    selected,
    setSelectedKey,
    selectAt,
    locators,
    checks,
    unique,
    busy,
    note,
    start,
    attach,
    /** Attached to a running test: reads only. */
    attached: !!session?.attached,
    stop,
    refresh: () => refresh(),
    act,
    recording,
    setRecording,
    steps,
    clearSteps: () => setSteps([]),
    language,
    setLanguage,
    visionFind,
    findOnScreen,
    clearFind: () => {
      findSeq.current += 1;
      setVisionFind(null);
    },
    tapMatch,
    words,
    readWords,
  };
}

export type Inspector = ReturnType<typeof useInspector>;

const centreOf = (n: InspectorNode) =>
  n.rect ? { x: n.rect.x + n.rect.width / 2, y: n.rect.y + n.rect.height / 2 } : null;

function checkStatus(check: Check | undefined): { tone: StateTone; label: string } {
  if (!check || check.state === 'checking') return { tone: 'off', label: 'Checking' };
  if (check.state === 'error') return { tone: 'error', label: 'Not checked' };
  const { count, error } = check.result;
  if (error) return { tone: 'error', label: 'Refused' };
  if (count === 1) return { tone: 'ok', label: 'Unique' };
  if (count === 0) return { tone: 'error', label: 'No match' };
  return { tone: 'warn', label: `Matches ${count}` };
}

const sectionTitle: React.CSSProperties = {
  margin: 0,
  fontSize: 14,
  lineHeight: '20px',
  fontWeight: 600,
  color: 'var(--text-primary)',
};

/** The tree, the picked element and its locators and actions. */
type InspectorTab = 'details' | 'locators' | 'actions' | 'recorder';

/**
 * The inspector beside the live screen: the element tree on one side, and on the other the picked
 * element's attributes, locators, actions and the recorder, a tab each so nothing is a long scroll.
 */
export function InspectorPanel({
  inspector,
  onOpenApps,
}: {
  inspector: Inspector;
  /** Opens the app library's dialog, under the inspector's Xenon session. */
  onOpenApps: () => void;
}) {
  const { tree, selected, locators, checks, unique, busy, mode, setMode, session } = inspector;
  const attached = inspector.attached;
  const [text, setText] = useState('');
  const [chosenTab, setTab] = useState<InspectorTab>('details');
  // Attached, nothing acts and nothing is recorded: those tabs are disabled.
  const tab: InspectorTab =
    attached && (chosenTab === 'actions' || chosenTab === 'recorder') ? 'details' : chosenTab;
  const langName = languageName(inspector.language);
  const platform = session?.platform ?? 'android';
  const disabled = !!busy || !selected;
  const swipe = (dx: number, dy: number, label: string) => {
    const from = selected && centreOf(selected);
    const w = inspector.window;
    if (!from || !w) return;
    const span = Math.min(w.width, w.height) * 0.3;
    // Kept on the screen: a swipe that ends off it is refused by the driver.
    const to = {
      x: Math.min(w.width - 1, Math.max(1, from.x + dx * span)),
      y: Math.min(w.height - 1, Math.max(1, from.y + dy * span)),
    };
    void inspector.act(label, (s) => pointer(s, from, to, 0), { kind: 'swipe', from, to });
  };
  const heading = 'm-0 mb-1.5 text-xs font-medium text-text-muted';
  const tabs: [InspectorTab, string][] = [
    ['details', 'Details'],
    ['locators', 'Locators'],
    ['actions', 'Actions'],
    ['recorder', 'Recorder'],
  ];
  const message = busy ? `${busy}…` : (inspector.error ?? inspector.note);

  return (
    <section aria-label="Inspector" className="flex h-full min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex min-h-14 flex-none flex-wrap items-center gap-2 border-b border-line px-4 py-2">
        <h2 className="m-0 text-sm font-semibold text-ink">Inspector</h2>
        {attached && (
          <Status tone="busy" size="sm">
            Attached to a running test — read only
          </Status>
        )}
        <div
          hidden={attached}
          role="group"
          aria-label="What a click on the screen does"
          className="ml-auto inline-flex h-9 items-center rounded-control border border-line bg-inset p-0.5"
        >
          {(
            [
              [
                'select',
                'Pick element',
                ScanSearch,
                'A click on the screen picks the element under it',
              ],
              [
                'interact',
                'Touch device',
                MousePointerClick,
                'A click on the screen goes to the device',
              ],
            ] as const
          ).map(([key, label, Ic, hint]) => (
            <button
              key={key}
              type="button"
              aria-pressed={mode === key}
              title={hint}
              onClick={() => setMode(key)}
              className={`flex h-full items-center gap-1.5 whitespace-nowrap rounded px-2.5 text-xs font-medium transition-colors duration-150 ease-out ${
                mode === key ? 'bg-raised text-ink' : 'text-text-secondary hover:text-ink'
              }`}
              style={mode === key ? { boxShadow: '0 0 0 1px var(--line-control)' } : undefined}
            >
              <Ic size={14} aria-hidden="true" />
              {label}
            </button>
          ))}
        </div>
        <button
          type="button"
          aria-label="Read the screen again"
          title="Read the screen again"
          disabled={inspector.loading}
          onClick={() => void inspector.refresh()}
          className="grid h-9 w-9 place-items-center rounded-control border border-line-control bg-raised text-text-secondary transition-colors duration-150 ease-out hover:bg-inset hover:border-line-control-strong hover:text-ink disabled:opacity-50"
        >
          <RefreshCw
            size={16}
            aria-hidden="true"
            className={inspector.loading ? 'animate-spin' : ''}
          />
        </button>
        <label className="flex items-center gap-1.5 text-xs text-text-muted">
          Code
          <select
            aria-label="Language for copied and recorded code"
            value={inspector.language}
            onChange={(e) => inspector.setLanguage(e.target.value as CodeLanguage)}
            className="h-9 rounded-control border border-line-control bg-raised px-2 text-xs text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
          >
            {CODE_LANGUAGES.map(([l, name]) => (
              <option key={l} value={l}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <Btn
          variant="secondary"
          size="md"
          icon={<IconApps size={16} />}
          disabled={!session || attached}
          title={
            attached
              ? 'Read only while attached to a running test'
              : 'Install or open a build from the app library'
          }
          onClick={onOpenApps}
        >
          Apps
        </Btn>
      </div>

      <div className="grid min-h-0 flex-1 grid-cols-1 overflow-y-auto lg:grid-rows-[minmax(0,2fr)_minmax(0,3fr)] lg:overflow-hidden xl:grid-cols-2 xl:grid-rows-1">
        {/* The tree */}
        <div className="flex min-h-0 min-w-0 flex-col border-b border-line xl:border-b-0 xl:border-r">
          <div className="flex-none px-4 pb-1 pt-3">
            <h3 className="m-0 text-sm font-semibold text-ink">Elements</h3>
            <p className="m-0 mt-0.5 text-xs leading-4 text-text-muted">
              {attached
                ? "The test's screen when last read. Refresh reads it again; the test keeps running."
                : mode === 'select'
                  ? 'Click the screen or a row to pick an element.'
                  : 'Clicks on the screen go to the device. Switch to Pick element to choose one.'}
            </p>
          </div>
          {attached ? (
            <p className="m-0 flex-none px-4 pb-2 text-xs leading-4 text-text-muted">
              Finds by text or description are off while attached: they would run in the test&apos;s
              session.
            </p>
          ) : (
            <FindOnScreen inspector={inspector} />
          )}
          <div
            data-tree
            className="max-h-[40vh] min-h-[160px] overflow-auto py-1 lg:max-h-none lg:min-h-0 lg:flex-1"
          >
            {tree ? (
              <TreeRow node={tree} depth={0} inspector={inspector} />
            ) : (
              <div className="p-4 text-sm text-text-muted">Reading the page source…</div>
            )}
          </div>
        </div>

        {/* The picked element */}
        <div className="flex min-h-0 min-w-0 flex-col">
          {selected ? (
            <>
              <div className="flex-none px-4 pb-1 pt-3">
                <h3 className="m-0 truncate text-sm font-semibold text-ink">
                  {labelOf(selected).type}
                </h3>
                {selected.rect && (
                  <p className="tabnum mono m-0 mt-0.5 text-xs leading-4 text-text-muted">
                    {selected.rect.x}, {selected.rect.y} · {selected.rect.width}×
                    {selected.rect.height}
                  </p>
                )}
              </div>
              <div
                role="tablist"
                aria-label="Element"
                className="flex flex-none gap-1 border-b border-line px-3"
              >
                {tabs.map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    role="tab"
                    aria-selected={tab === key}
                    disabled={attached && (key === 'actions' || key === 'recorder')}
                    title={
                      attached && (key === 'actions' || key === 'recorder')
                        ? 'Read only while attached to a running test'
                        : undefined
                    }
                    onClick={() => setTab(key)}
                    className={`relative flex h-10 items-center gap-1.5 px-2 text-[13px] font-medium transition-colors duration-150 ease-out disabled:opacity-40 disabled:hover:text-text-muted ${
                      tab === key ? 'text-ink' : 'text-text-muted hover:text-ink'
                    }`}
                  >
                    {label}
                    {key === 'recorder' && inspector.recording && (
                      <span
                        aria-label="Recording"
                        className="h-1.5 w-1.5 rounded-full bg-state-error"
                      />
                    )}
                    {tab === key && (
                      <span className="absolute inset-x-1 bottom-0 h-0.5 rounded-full bg-ink" />
                    )}
                  </button>
                ))}
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto p-4">
                {tab === 'details' && (
                  <dl className="m-0">
                    {Object.entries(selected.attributes).map(([k, v]) => (
                      <div key={k} className="flex gap-3 border-b border-line py-2 last:border-b-0">
                        <dt className="w-28 flex-none text-xs leading-5 text-text-muted">{k}</dt>
                        <dd className="mono m-0 min-w-0 break-all text-xs leading-5 text-ink">
                          {v === '' ? '—' : v}
                        </dd>
                      </div>
                    ))}
                  </dl>
                )}
                {tab === 'locators' && (
                  <>
                    <p className="m-0 mb-3 text-xs leading-4 text-text-muted">
                      {attached
                        ? "Each is found in the test's session, and nothing is done with it."
                        : 'Each runs on the device. Actions use the first one that matches only this element.'}
                    </p>
                    <ul className="m-0 flex list-none flex-col gap-2 p-0">
                      {locators.map((l) => {
                        const st = checkStatus(checks[locatorKey(l)]);
                        const isUsed = unique && locatorKey(unique) === locatorKey(l);
                        return (
                          <li
                            key={locatorKey(l)}
                            className={`rounded-control border px-3 py-2 ${
                              isUsed ? 'border-brand/40 bg-brand-soft' : 'border-line'
                            }`}
                          >
                            <div className="flex items-center gap-2">
                              <span className="text-xs font-medium text-ink">{l.label}</span>
                              <Status tone={st.tone} size="sm">
                                {st.label}
                              </Status>
                              <button
                                type="button"
                                aria-label={`Copy ${l.label} as ${langName}`}
                                title={`Copy as ${langName}`}
                                onClick={() =>
                                  void navigator.clipboard?.writeText(
                                    locatorCode(l, inspector.language),
                                  )
                                }
                                className="ml-auto inline-flex h-7 items-center gap-1 rounded-control px-2 text-xs text-text-secondary transition-colors duration-150 ease-out hover:bg-inset hover:text-ink"
                              >
                                <IconCopy size={14} />
                                {langName}
                              </button>
                            </div>
                            <div className="mono mt-1 break-all text-xs leading-5 text-text-secondary">
                              {l.selector}
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  </>
                )}
                {tab === 'actions' && (
                  <div className="flex flex-col gap-5">
                    <p className="m-0 text-xs leading-4 text-text-muted">
                      {unique ? (
                        <>
                          Through <span className="mono">{unique.strategy}</span>; the tree is read
                          again after each.
                        </>
                      ) : (
                        'Tap, clear and type need a locator that matches only this element.'
                      )}
                    </p>
                    <div>
                      <h4 className={heading}>Element</h4>
                      <div className="flex flex-wrap gap-2">
                        <Btn
                          variant="secondary"
                          size="md"
                          disabled={disabled || !unique}
                          onClick={() =>
                            inspector.act('Tap', async (s) => runVerified(s, unique!, 'tap'), {
                              kind: 'tap',
                              locator: unique!,
                            })
                          }
                        >
                          Tap
                        </Btn>
                        <Btn
                          variant="secondary"
                          size="md"
                          disabled={disabled || !selected.rect}
                          onClick={() =>
                            inspector.act(
                              'Long press',
                              async (s) => {
                                await pointer(s, centreOf(selected)!, null, 1_000);
                              },
                              { kind: 'longPress', at: centreOf(selected)!, ms: 1_000 },
                            )
                          }
                        >
                          Long press
                        </Btn>
                        <Btn
                          variant="secondary"
                          size="md"
                          disabled={disabled || !unique}
                          onClick={() =>
                            inspector.act('Clear', async (s) => runVerified(s, unique!, 'clear'), {
                              kind: 'clear',
                              locator: unique!,
                            })
                          }
                        >
                          Clear
                        </Btn>
                        <Btn
                          variant="secondary"
                          size="md"
                          disabled={disabled || !unique}
                          onClick={() =>
                            inspector.act(
                              'Read text',
                              async (s) => {
                                const value = await elementText(s, unique!);
                                return value ? `Text: ${value}` : 'The element has no text';
                              },
                              { kind: 'readText', locator: unique! },
                            )
                          }
                        >
                          Read text
                        </Btn>
                      </div>
                    </div>
                    <div>
                      <h4 className={heading}>Swipe from this element</h4>
                      <div className="inline-flex gap-1 rounded-control border border-line bg-inset p-0.5">
                        {(
                          [
                            ['up', ArrowUp],
                            ['down', ArrowDown],
                            ['left', ArrowLeft],
                            ['right', ArrowRight],
                          ] as const
                        ).map(([dir, Ic]) => (
                          <button
                            key={dir}
                            type="button"
                            aria-label={`Swipe ${dir}`}
                            title={`Swipe ${dir}`}
                            disabled={disabled || !selected.rect || !inspector.window}
                            onClick={() =>
                              swipe(
                                dir === 'left' ? -1 : dir === 'right' ? 1 : 0,
                                dir === 'up' ? -1 : dir === 'down' ? 1 : 0,
                                `Swipe ${dir}`,
                              )
                            }
                            className="grid h-8 w-10 place-items-center rounded text-text-secondary transition-colors duration-150 ease-out hover:bg-raised hover:text-ink disabled:opacity-40 disabled:hover:bg-transparent"
                          >
                            <Ic size={16} aria-hidden="true" />
                          </button>
                        ))}
                      </div>
                    </div>
                    {platform === 'android' && (
                      <div>
                        <h4 className={heading}>Device</h4>
                        <Btn
                          variant="secondary"
                          size="md"
                          disabled={!!busy}
                          onClick={() =>
                            inspector.act('Back', async (s) => back(s), { kind: 'back' })
                          }
                        >
                          Back
                        </Btn>
                      </div>
                    )}
                    <form
                      className="flex items-end gap-2"
                      onSubmit={(e) => {
                        e.preventDefault();
                        if (!unique) return;
                        const value = text;
                        void inspector.act(
                          'Type',
                          async (s) => runVerified(s, unique, 'sendKeys', value),
                          { kind: 'type', locator: unique, text: value },
                        );
                      }}
                    >
                      <label className="flex min-w-0 flex-1 flex-col gap-1">
                        <span className={heading + ' !mb-0'}>Type into this element</span>
                        <input
                          value={text}
                          onChange={(e) => setText(e.target.value)}
                          className="h-8 rounded-control border border-line-control bg-raised px-2.5 text-sm text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                        />
                      </label>
                      <Btn
                        type="submit"
                        variant="secondary"
                        size="md"
                        disabled={disabled || !unique}
                      >
                        Type
                      </Btn>
                    </form>
                  </div>
                )}
                {tab === 'recorder' && <Recorder inspector={inspector} />}
              </div>
            </>
          ) : (
            <div className="grid flex-1 place-items-center p-8 text-center">
              <div>
                <div className="mx-auto grid h-10 w-10 place-items-center rounded-full bg-inset text-text-muted">
                  <ScanSearch size={18} aria-hidden="true" />
                </div>
                <p className="m-0 mt-3 text-sm font-medium text-ink">No element picked</p>
                <p className="m-0 mt-1 text-xs leading-5 text-text-muted">
                  {tree
                    ? 'Click the screen or a row in the tree to see its details, locators and actions.'
                    : 'Reading the page source…'}
                </p>
              </div>
            </div>
          )}
        </div>
      </div>

      {message && (
        <p
          role="status"
          className="m-0 flex-none border-t border-line px-4 py-2 text-xs leading-5 text-text-secondary"
        >
          {message}
        </p>
      )}
    </section>
  );
}

const FIND_STRATEGIES: [VisionStrategy, string, string][] = [
  ['-custom:ai-text', 'Text', 'Words on the screen, read by OCR on the Hub'],
  [
    '-custom:ai-icon',
    'Description',
    "An icon or control described in words, located by the organisation's AI provider from a screenshot",
  ],
];

/**
 * Find by text (OCR) or by description (AI) on the screen, with the matches outlined on it and
 * a tap for each (ADR-0041). The Hub's reason is shown when it refuses a find.
 */
function FindOnScreen({ inspector }: { inspector: Inspector }) {
  const [strategy, setStrategy] = useState<VisionStrategy>('-custom:ai-text');
  const [query, setQuery] = useState('');
  const find = inspector.visionFind;
  const finding = find?.state === 'finding';
  const field =
    'h-8 rounded-control border border-line-control bg-raised px-2 text-xs text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus';
  const hint = FIND_STRATEGIES.find(([s]) => s === strategy)?.[2];
  return (
    <div className="flex-none border-b border-line px-4 pb-3 pt-2">
      <form
        className="flex flex-wrap items-center gap-2"
        aria-label="Find on the screen"
        onSubmit={(e) => {
          e.preventDefault();
          void inspector.findOnScreen(strategy, query);
        }}
      >
        <select
          aria-label="Find by"
          title={hint}
          value={strategy}
          onChange={(e) => setStrategy(e.target.value as VisionStrategy)}
          className={field}
        >
          {FIND_STRATEGIES.map(([s, label]) => (
            <option key={s} value={s}>
              {label}
            </option>
          ))}
        </select>
        <input
          aria-label={strategy === '-custom:ai-text' ? 'Text to find' : 'Description to find'}
          placeholder={strategy === '-custom:ai-text' ? 'Text on screen' : 'e.g. settings gear'}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          className={`${field} min-w-0 flex-1 basis-32 text-sm`}
        />
        <Btn
          type="submit"
          variant="secondary"
          size="md"
          disabled={!inspector.session || finding || !query.trim()}
        >
          {finding ? 'Finding…' : 'Find'}
        </Btn>
        {strategy === '-custom:ai-text' && (
          <button
            type="button"
            disabled={!inspector.session || !!inspector.busy}
            onClick={() => void inspector.readWords()}
            className="text-xs text-text-secondary underline-offset-2 hover:text-ink hover:underline disabled:opacity-50"
          >
            Words on screen
          </button>
        )}
      </form>
      {inspector.words && strategy === '-custom:ai-text' && (
        <div className="mt-2 flex max-h-24 flex-wrap gap-1 overflow-y-auto" aria-label="Words read">
          {inspector.words.length === 0 ? (
            <span className="text-xs text-text-muted">No words were read on the screen.</span>
          ) : (
            inspector.words.slice(0, 40).map((w) => (
              <button
                key={w.text}
                type="button"
                title={`Find "${w.text}"`}
                disabled={finding}
                onClick={() => {
                  setQuery(w.text);
                  void inspector.findOnScreen('-custom:ai-text', w.text);
                }}
                className="h-6 max-w-[12rem] truncate rounded-control border border-line-control px-1.5 text-xs text-text-secondary hover:bg-inset hover:border-line-control-strong hover:text-ink disabled:opacity-50"
              >
                {w.text}
              </button>
            ))
          )}
        </div>
      )}
      {find && find.state === 'refused' && (
        <p role="alert" className="m-0 mt-2 flex items-start gap-2 text-xs leading-5 text-ink">
          <Status tone="error" size="sm">
            Refused
          </Status>
          <span className="min-w-0 break-words">{find.message}</span>
        </p>
      )}
      {find && find.state === 'done' && (
        <div className="mt-2">
          <div className="flex items-center gap-2">
            <p className="m-0 text-xs leading-5 text-text-muted" role="status">
              {find.matches.length === 0
                ? `Nothing on the screen matches "${find.query}".`
                : `${find.matches.length} ${find.matches.length === 1 ? 'match' : 'matches'} for "${find.query}", outlined and numbered on the screen.`}
            </p>
            <button
              type="button"
              onClick={inspector.clearFind}
              className="ml-auto text-xs text-text-secondary hover:text-ink hover:underline"
            >
              Clear
            </button>
          </div>
          {find.matches.length > 0 && (
            <ol className="m-0 mt-1 flex max-h-32 list-none flex-col overflow-y-auto p-0">
              {find.matches.map((m, i) => (
                <li key={m.id} className="flex items-center gap-2 py-1">
                  <span className="tabnum w-5 flex-none text-xs font-semibold text-ink">
                    {i + 1}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-xs text-text-secondary">
                    {m.text ?? find.query}
                    <span className="tabnum mono ml-2 text-text-muted">
                      {Math.round(m.rect.x)}, {Math.round(m.rect.y)} ·{' '}
                      {Math.round(m.confidence * 100)}%
                    </span>
                  </span>
                  <Btn
                    variant="secondary"
                    size="sm"
                    disabled={!!inspector.busy}
                    onClick={() => inspector.tapMatch(m, i + 1)}
                  >
                    Tap
                  </Btn>
                </li>
              ))}
            </ol>
          )}
        </div>
      )}
    </div>
  );
}

async function runVerified(
  s: InspectorSession,
  locator: Locator,
  action: 'tap' | 'clear' | 'sendKeys',
  text?: string,
): Promise<string | void> {
  const result = await verifyLocator(s, locator, action, text);
  if (result.actionError) throw new Error(result.actionError);
  if (result.error) throw new Error(result.error);
  if (!result.found) throw new Error('The element is no longer on the screen');
}

/** One row of the tree, with its children when open. Rows on the picked element's path open. */
function TreeRow({
  node,
  depth,
  inspector,
}: {
  node: InspectorNode;
  depth: number;
  inspector: Inspector;
}) {
  const selectedKey = inspector.selected?.key ?? null;
  const onPath =
    !!selectedKey && (selectedKey === node.key || selectedKey.startsWith(`${node.key}.`));
  const [open, setOpen] = useState(depth < 3);
  const expanded = open || (onPath && selectedKey !== node.key);
  const ref = useRef<HTMLButtonElement>(null);
  const { type, detail } = labelOf(node);
  const isSelected = selectedKey === node.key;
  // A row picked on the screen is brought into view inside the tree only, never the page.
  useEffect(() => {
    const row = ref.current;
    const box = row?.closest('[data-tree]') as HTMLElement | null;
    if (!isSelected || !row || !box) return;
    const top = row.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop;
    if (top < box.scrollTop || top + row.offsetHeight > box.scrollTop + box.clientHeight) {
      box.scrollTop = Math.max(0, top - box.clientHeight / 2);
    }
  }, [isSelected]);
  return (
    <>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          paddingLeft: 4 + depth * 14,
          background: isSelected ? 'var(--surface-inset)' : undefined,
        }}
        onMouseEnter={() => inspector.setHovered(node.key)}
        onMouseLeave={() => inspector.setHovered(null)}
      >
        <button
          type="button"
          aria-label={expanded ? `Collapse ${type}` : `Expand ${type}`}
          aria-expanded={expanded}
          disabled={node.children.length === 0}
          onClick={() => setOpen(!expanded)}
          style={{
            width: 20,
            height: 24,
            display: 'grid',
            placeItems: 'center',
            color: 'var(--text-muted)',
            visibility: node.children.length ? 'visible' : 'hidden',
          }}
        >
          {expanded ? <IconChevDown size={14} /> : <IconChevRight size={14} />}
        </button>
        <button
          ref={ref}
          type="button"
          aria-pressed={isSelected}
          onClick={() => inspector.setSelectedKey(node.key)}
          className="hover:bg-inset"
          style={{
            flex: 1,
            minWidth: 0,
            display: 'flex',
            gap: 8,
            alignItems: 'baseline',
            padding: '2px 8px 2px 2px',
            textAlign: 'left',
            fontSize: 13,
            lineHeight: '20px',
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
          }}
        >
          <span style={{ fontWeight: isSelected ? 500 : 400, color: 'var(--text-primary)' }}>
            {type}
          </span>
          {detail && (
            <span
              className="mono"
              style={{
                fontSize: 12,
                color: 'var(--text-muted)',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
              }}
            >
              {detail}
            </span>
          )}
        </button>
      </div>
      {expanded &&
        node.children.map((c) => (
          <TreeRow key={c.key} node={c} depth={depth + 1} inspector={inspector} />
        ))}
    </>
  );
}

/** The hovered and picked elements, outlined over the live screen. */
export function InspectorOverlay({
  inspector,
  shown,
}: {
  inspector: Inspector;
  shown: { width: number; height: number } | null;
}) {
  const { tree, window } = inspector;
  if (!tree || !window || !shown) return null;
  const hovered = inspector.hovered ? findByKey(tree, inspector.hovered) : null;
  const boxes = [
    hovered && hovered.key !== inspector.selected?.key
      ? { node: hovered, kind: 'hover' as const }
      : null,
    inspector.selected ? { node: inspector.selected, kind: 'selected' as const } : null,
  ].filter(Boolean) as Array<{ node: InspectorNode; kind: 'hover' | 'selected' }>;
  const sx = shown.width / window.width;
  const sy = shown.height / window.height;
  const found = inspector.visionFind?.state === 'done' ? inspector.visionFind.matches : [];
  return (
    <div aria-hidden style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }}>
      {/* Vision matches: a numbered box each, the number as in the panel's list. */}
      {found.map((m, i) => (
        <div
          key={m.id}
          style={{
            position: 'absolute',
            left: m.rect.x * sx,
            top: m.rect.y * sy,
            width: m.rect.width * sx,
            height: m.rect.height * sy,
            outline: '2px dotted var(--text-primary)',
            border: '1px solid var(--surface-raised)',
            boxSizing: 'border-box',
            borderRadius: 2,
          }}
        >
          <span
            className="tabnum"
            style={{
              position: 'absolute',
              left: -2,
              top: -18,
              minWidth: 16,
              height: 16,
              padding: '0 4px',
              borderRadius: 4,
              background: 'var(--text-primary)',
              color: 'var(--on-primary)',
              fontSize: 12,
              lineHeight: '16px',
              fontWeight: 600,
              textAlign: 'center',
            }}
          >
            {i + 1}
          </span>
        </div>
      ))}
      {boxes.map(({ node, kind }) =>
        node.rect ? (
          <div
            key={kind}
            style={{
              position: 'absolute',
              left: node.rect.x * sx,
              top: node.rect.y * sy,
              width: node.rect.width * sx,
              height: node.rect.height * sy,
              // Two tones, so the box shows on a light and on a dark screen alike.
              outline:
                kind === 'selected'
                  ? '2px solid var(--text-primary)'
                  : '1px dashed var(--text-primary)',
              border:
                kind === 'selected'
                  ? '2px solid var(--surface-raised)'
                  : '1px dashed var(--surface-raised)',
              boxSizing: 'border-box',
              borderRadius: 2,
            }}
          />
        ) : null,
      )}
    </div>
  );
}

/**
 * Start and stop recording, and the recorded steps as Java to copy. Actions in this panel are
 * recorded; touches on the live screen are not, since they name no element.
 */
function Recorder({ inspector }: { inspector: Inspector }) {
  const { recording, steps } = inspector;
  const code = codeFor(steps, inspector.language);
  const langName = languageName(inspector.language);
  const [copied, setCopied] = useState(false);
  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <h3 style={{ ...sectionTitle, flex: 1 }}>Recorder</h3>
        {recording && (
          <Status tone="error" size="sm">
            Recording
          </Status>
        )}
        <Btn
          variant="secondary"
          size="md"
          aria-pressed={recording}
          onClick={() => inspector.setRecording(!recording)}
        >
          {recording ? 'Stop recording' : steps.length ? 'Resume recording' : 'Start recording'}
        </Btn>
        <Btn
          variant="secondary"
          size="md"
          icon={<IconCopy size={16} />}
          disabled={!code}
          onClick={() => {
            void navigator.clipboard?.writeText(code);
            setCopied(true);
            setTimeout(() => setCopied(false), 1_500);
          }}
        >
          {copied ? 'Copied' : `Copy ${langName}`}
        </Btn>
        <Btn
          variant="secondary"
          size="md"
          disabled={steps.length === 0}
          onClick={inspector.clearSteps}
        >
          Clear
        </Btn>
      </div>
      <p
        style={{
          margin: '4px 0 8px',
          fontSize: 12,
          lineHeight: '16px',
          color: 'var(--text-muted)',
        }}
      >
        {recording
          ? 'Each action on the picked element that succeeds is added as a step. Touches on the screen and taps on found text are not.'
          : `Record the actions you take here as ${langName} for Appium. Change the language with Code above.`}
      </p>
      {code ? (
        <pre
          className="mono"
          aria-label={`${steps.length} recorded steps as ${langName}`}
          style={{
            margin: 0,
            padding: 12,
            maxHeight: 260,
            overflow: 'auto',
            fontSize: 12,
            lineHeight: '18px',
            whiteSpace: 'pre',
            background: 'var(--surface-inset)',
            border: '1px solid var(--line)',
            borderRadius: 8,
            color: 'var(--text-primary)',
          }}
        >
          {code}
        </pre>
      ) : null}
    </div>
  );
}
