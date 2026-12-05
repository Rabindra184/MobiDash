import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import {
  Btn,
  FieldError,
  IconDownload,
  IconPause,
  IconPlay,
  IconStop,
  Status,
  controlStyle,
} from '../primitives';
import type { StateTone } from '../primitives';
import { followDeviceLog } from '../api';
import type { DeviceLogEvent, DeviceLogRecord } from '../api';

/** Lines kept in the browser; older ones scroll away. */
const MAX_LINES = 5_000;

const LEVELS: [string, string][] = [
  ['V', 'Verbose'],
  ['D', 'Debug'],
  ['I', 'Info'],
  ['W', 'Warning'],
  ['E', 'Error'],
  ['F', 'Fatal'],
];

/** The level letter is the non-color cue; color marks only warnings and worse. */
const LEVEL_COLOR: Record<string, string> = {
  W: 'var(--state-warn-text)',
  E: 'var(--state-error-text)',
  F: 'var(--state-error-text)',
};

type Phase = 'idle' | 'opening' | 'live' | 'ended';

const time = (ts: number) => {
  const d = new Date(ts);
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
};

const toolbarField: CSSProperties = { ...controlStyle, height: 32, fontSize: 13 };

/**
 * The live log of the device a session holds (ADR-0029). Filters are applied on the Node, so a
 * change of level, process or text opens the log again; pausing only stops the list moving.
 */
export function DeviceLogPanel({ sessionId, platform }: { sessionId: string; platform: string }) {
  const [phase, setPhase] = useState<Phase>('idle');
  const [lines, setLines] = useState<(DeviceLogRecord & { key: number })[]>([]);
  // Find within the lines already shown (the plugin's log find): Enter for the next match,
  // Shift+Enter for the previous one.
  const [find, setFind] = useState('');
  const [at, setAt] = useState(0);
  const needle = find.trim().toLowerCase();
  const matches = useMemo(
    () =>
      needle
        ? lines.flatMap((r, i) => (lineText(r).toLowerCase().includes(needle) ? [i] : []))
        : [],
    [lines, needle],
  );
  const current = matches.length ? matches[Math.min(at, matches.length - 1)] : -1;
  useEffect(() => {
    if (current < 0) return;
    list.current?.querySelector(`[data-line="${current}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [current]);
  const step = (by: number) =>
    matches.length &&
    setAt((a) => (Math.min(a, matches.length - 1) + by + matches.length) % matches.length);
  const save = () => {
    // The lines stay in this browser: a file the viewer saves, never sent to the Hub.
    const blob = new Blob([lines.map(lineText).join('\n') + '\n'], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `device-log-${new Date().toISOString().replace(/[:.]/g, '-')}.log`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const [dropped, setDropped] = useState(0);
  const [source, setSource] = useState('');
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [paused, setPaused] = useState(false);
  const [waiting, setWaiting] = useState(0);
  const [level, setLevel] = useState('I');
  const [process, setProcess] = useState('');
  const [contains, setContains] = useState('');
  const abort = useRef<AbortController | null>(null);
  const counter = useRef(0);
  const held = useRef<(DeviceLogRecord & { key: number })[]>([]);
  const pausedRef = useRef(false);
  const list = useRef<HTMLDivElement>(null);
  const follow = useRef(true);

  const stop = useCallback(() => {
    abort.current?.abort();
    abort.current = null;
  }, []);
  useEffect(() => stop, [stop]);
  // The session changed (control released and taken again): its log is another view.
  useEffect(() => {
    stop();
    setPhase('idle');
    setLines([]);
    setDropped(0);
    setNote(null);
    // Paused lines and the pause itself belong to the old session: resuming must not flush them
    // into the new one's list.
    held.current = [];
    setWaiting(0);
    pausedRef.current = false;
    setPaused(false);
  }, [sessionId, stop]);

  const append = (records: DeviceLogRecord[]) => {
    const keyed = records.map((r) => ({ ...r, key: counter.current++ }));
    if (pausedRef.current) {
      held.current = [...held.current, ...keyed].slice(-MAX_LINES);
      setWaiting(held.current.length);
      return;
    }
    setLines((prev) => [...prev, ...keyed].slice(-MAX_LINES));
  };

  const start = () => {
    stop();
    const controller = new AbortController();
    abort.current = controller;
    setPhase('opening');
    setError(null);
    setNote(null);
    setDropped(0);
    // Android sends the lines since the session took the device again: start the list over.
    held.current = [];
    setWaiting(0);
    setLines([]);
    const onEvent = (event: DeviceLogEvent) => {
      if (controller.signal.aborted) return;
      if (event.type === 'status') {
        setSource(event.source);
        setPhase('live');
      } else if (event.type === 'records') {
        if (event.records.length) append(event.records);
        if (event.dropped) setDropped((n) => n + event.dropped);
      }
    };
    followDeviceLog(
      sessionId,
      { level, process: process.trim(), contains: contains.trim() },
      onEvent,
      controller.signal,
    )
      .then((reason) => {
        if (controller.signal.aborted) return;
        setPhase('ended');
        setNote(reason);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setPhase('idle');
        setError(err?.message ?? 'The device log could not be opened');
      });
  };

  const end = () => {
    stop();
    setPhase('ended');
    setNote('Stopped');
  };

  const togglePause = () => {
    // The ref is the truth (`append` reads it between renders); `paused` only mirrors it to draw.
    const next = !pausedRef.current;
    pausedRef.current = next;
    setPaused(next);
    if (!next && held.current.length) {
      const waiting = held.current;
      held.current = [];
      setWaiting(0);
      setLines((prev) => [...prev, ...waiting].slice(-MAX_LINES));
    }
  };

  // Stay at the bottom while the reader is there; scrolling up stops following.
  useLayoutEffect(() => {
    const el = list.current;
    if (el && follow.current) el.scrollTop = el.scrollHeight;
  }, [lines]);
  const onScroll = () => {
    const el = list.current;
    if (el) follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
  };

  const running = phase === 'opening' || phase === 'live';
  const tone: StateTone = phase === 'live' ? 'busy' : phase === 'opening' ? 'warn' : 'off';
  const label =
    phase === 'live'
      ? `Live · ${source === 'syslog' ? 'iOS syslog' : source || 'device log'}`
      : phase === 'opening'
        ? 'Opening…'
        : phase === 'ended'
          ? 'Not following'
          : 'Not started';

  return (
    <section
      aria-label="Device log"
      style={{
        width: '100%',
        border: '1px solid var(--line)',
        borderRadius: 12,
        background: 'var(--surface-raised)',
        display: 'flex',
        flexDirection: 'column',
        minWidth: 0,
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: 8,
          padding: 12,
          borderBottom: '1px solid var(--line)',
        }}
      >
        <h3 style={{ margin: 0, fontSize: 14, fontWeight: 600, marginRight: 4 }}>Device log</h3>
        <Status tone={tone} size="sm">
          {label}
        </Status>
        {dropped > 0 && (
          <span className="tabnum" style={{ fontSize: 12, color: 'var(--text-muted)' }}>
            · {dropped.toLocaleString()} lines skipped to keep up
          </span>
        )}
        <span style={{ flex: 1 }} />
        <select
          aria-label="Lowest level shown"
          value={level}
          onChange={(e) => setLevel(e.target.value)}
          style={toolbarField}
          disabled={running}
        >
          {LEVELS.map(([v, l]) => (
            <option key={v} value={v}>
              {l} and above
            </option>
          ))}
        </select>
        <input
          aria-label={platform === 'ios' ? 'Process' : 'Package'}
          placeholder={platform === 'ios' ? 'Process' : 'Package'}
          value={process}
          onChange={(e) => setProcess(e.target.value)}
          style={{ ...toolbarField, width: 180 }}
          disabled={running}
          className="mono"
        />
        <input
          aria-label="Text the line contains"
          placeholder="Contains"
          value={contains}
          onChange={(e) => setContains(e.target.value)}
          style={{ ...toolbarField, width: 160 }}
          disabled={running}
        />
        {running ? (
          <>
            <Btn
              variant="secondary"
              size="md"
              icon={paused ? <IconPlay size={14} /> : <IconPause size={14} />}
              onClick={togglePause}
            >
              {paused ? 'Resume' : 'Pause'}
            </Btn>
            <Btn variant="secondary" size="md" icon={<IconStop size={14} />} onClick={end}>
              Stop
            </Btn>
          </>
        ) : (
          <Btn variant="primary" size="md" icon={<IconPlay size={14} />} onClick={start}>
            {phase === 'ended' ? 'Follow again' : 'Follow log'}
          </Btn>
        )}
        <input
          aria-label="Find in the lines shown"
          placeholder="Find"
          value={find}
          onChange={(e) => {
            setFind(e.target.value);
            setAt(0);
          }}
          onKeyDown={(e) => {
            if (e.key !== 'Enter') return;
            e.preventDefault();
            step(e.shiftKey ? -1 : 1);
          }}
          style={{ ...toolbarField, width: 140 }}
        />
        {needle && (
          <span
            className="tabnum"
            style={{ fontSize: 12, color: 'var(--text-muted)' }}
            aria-live="polite"
          >
            {matches.length
              ? `${Math.min(at, matches.length - 1) + 1} of ${matches.length}`
              : 'No match'}
          </span>
        )}
        <Btn
          variant="secondary"
          size="md"
          icon={<IconDownload size={14} />}
          onClick={save}
          disabled={lines.length === 0}
          title="Save the lines shown here as a text file"
        >
          Save
        </Btn>
        <Btn
          variant="secondary"
          size="md"
          onClick={() => {
            held.current = [];
            setWaiting(0);
            setLines([]);
          }}
          disabled={lines.length === 0}
        >
          Clear
        </Btn>
      </div>
      {error && (
        <div style={{ padding: '8px 12px' }}>
          <FieldError>{error}</FieldError>
        </div>
      )}
      <div
        ref={list}
        onScroll={onScroll}
        role="log"
        aria-live="off"
        aria-label="Device log lines"
        // Focusable, so the lines can be scrolled from the keyboard.
        tabIndex={0}
        className="mono"
        style={{
          height: 320,
          overflow: 'auto',
          padding: '8px 12px',
          fontSize: 12,
          lineHeight: '18px',
          background: 'var(--surface-inset)',
          borderBottomLeftRadius: 12,
          borderBottomRightRadius: 12,
        }}
      >
        {lines.length === 0 ? (
          <div style={{ color: 'var(--text-muted)', fontFamily: 'var(--font-sans, inherit)' }}>
            {phase === 'idle'
              ? platform === 'ios'
                ? 'Follow the log to see lines as the iPhone writes them, from now on.'
                : 'Follow the log to see lines as the device writes them, from when this session took it.'
              : phase === 'opening' || phase === 'live'
                ? 'Waiting for lines that match…'
                : (note ?? 'No lines.')}
          </div>
        ) : (
          lines.map((r, i) => (
            // One flowing line, like a terminal: columns would squeeze the message to a few
            // characters in a narrow panel.
            <div
              key={r.key}
              data-line={i}
              style={{
                ...(i === current
                  ? { outline: '1px solid var(--line-strong)', background: 'var(--surface-raised)' }
                  : null),
                whiteSpace: 'pre-wrap',
                overflowWrap: 'anywhere',
                paddingLeft: 16,
                textIndent: -16,
              }}
            >
              <span style={{ color: 'var(--text-muted)' }}>{time(r.ts)}</span>{' '}
              <span
                aria-label={LEVELS.find(([v]) => v === r.level)?.[1]}
                style={{ fontWeight: 600, color: LEVEL_COLOR[r.level] ?? 'var(--text-secondary)' }}
              >
                {r.level}
              </span>{' '}
              <span
                title={r.process ? `${r.process} (${r.pid})` : String(r.pid)}
                style={{ color: 'var(--text-secondary)' }}
              >
                {r.tag}:
              </span>{' '}
              <span style={{ color: 'var(--text-primary)' }}>
                <Highlight text={r.message} needle={needle} />
              </span>
            </div>
          ))
        )}
        {phase === 'ended' && note && lines.length > 0 && (
          <div style={{ color: 'var(--text-muted)', marginTop: 8 }}>— {note}</div>
        )}
        {paused && (
          <div style={{ color: 'var(--text-muted)', marginTop: 8 }}>
            Paused · {waiting.toLocaleString()} new lines waiting
          </div>
        )}
      </div>
    </section>
  );
}

/** A line as text, for find and for saving: time, level, tag and message. */
function lineText(r: DeviceLogRecord): string {
  return `${time(r.ts)} ${r.level} ${r.tag}: ${r.message}`;
}

/** `text` with each case-insensitive `needle` underlined in ink. */
function Highlight({ text, needle }: { text: string; needle: string }) {
  if (!needle) return <>{text}</>;
  const out: ReactNode[] = [];
  const lower = text.toLowerCase();
  let from = 0;
  for (let i = lower.indexOf(needle); i >= 0; i = lower.indexOf(needle, from)) {
    out.push(text.slice(from, i));
    out.push(
      <mark
        key={i}
        // Ink chrome, not a colour: an underline and weight, as the design system keeps colour
        // for data and state.
        style={{
          background: 'transparent',
          color: 'inherit',
          fontWeight: 600,
          boxShadow: 'inset 0 -2px 0 var(--text-primary)',
        }}
      >
        {text.slice(i, i + needle.length)}
      </mark>,
    );
    from = i + needle.length;
  }
  out.push(text.slice(from));
  return <>{out}</>;
}
