// Live devices: several devices' screens side by side, chosen from a list (a click or a drag),
// in a fixed grid or one that fits them all. View only, like the wall view: input goes only to
// the session holding a device, so a tile's Control opens that device on Remote control.
// Record composes the grid into one video in this browser and hands it back as a download; no
// copy reaches the Hub (a session's own recording is `xenon:record`, ADR-0018).

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DragEvent, ReactNode, RefObject } from 'react';
import { Circle, MoveUpRight, Pencil, Square, Undo2 } from 'lucide-react';
import {
  Btn,
  EmptyState,
  IconCheck,
  IconDevices,
  IconDownload,
  IconSearch,
  IconX,
  Input,
  LoadError,
  Platform,
  Status,
} from '../primitives';
import { deviceCan, fetchFarmDevices, useResource } from '../api';
import type { FarmDevice } from '../api';
import { decoderSupported } from '../screenStream';
import { connectionState, deviceState } from './RemoteControl';
import { LiveScreen } from './Wall';
import { PageTitle } from './Sessions';

type Layout = '1' | '2x1' | '2x2' | '3x2' | 'auto';
const LAYOUTS: { key: Layout; label: string; cols: number; rows: number }[] = [
  { key: '1', label: '1', cols: 1, rows: 1 },
  { key: '2x1', label: '2×1', cols: 2, rows: 1 },
  { key: '2x2', label: '2×2', cols: 2, rows: 2 },
  { key: '3x2', label: '3×2', cols: 3, rows: 2 },
  { key: 'auto', label: 'Auto', cols: 0, rows: 0 },
];

const LAYOUT_KEY = 'xenon.live.layout';
// Device ids, not udids: one udid can be on two Nodes (the Device key is udid and host).
const CHOSEN_KEY = 'xenon.live.device-ids';
/** A recording is held in memory until it is downloaded, so it stops itself after this long. */
const MAX_RECORDING_MS = 30 * 60_000;
const RECORD_FPS = 15;
const DRAG_TYPE = 'text/x-xenon-device';

const connectionOf = (d: FarmDevice) => (d.nodeOnline ? d.connectionState : 'DISCONNECTED');
const streamable = (d: FarmDevice) =>
  connectionOf(d) === 'CONNECTED' &&
  (d.platform === 'android' || d.platform === 'ios') &&
  deviceCan(d, 'stream.open', true) &&
  d.state !== 'DISCOVERED';
const statusOf = (d: FarmDevice) =>
  connectionOf(d) === 'CONNECTED' ? deviceState(d.state) : connectionState(connectionOf(d));
const nameOf = (d: FarmDevice) => d.name ?? d.udid;

/** Portrait phones: more columns than rows. */
function autoGrid(n: number) {
  const cols = Math.max(1, Math.min(n, Math.ceil(Math.sqrt(n * 2))));
  return { cols, rows: Math.max(1, Math.ceil(n / cols)) };
}

function readStored<T>(key: string, parse: (raw: string) => T, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : parse(raw);
  } catch {
    return fallback;
  }
}
function store(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* private window: the choice lasts this visit */
  }
}

export function LiveGridScreen({ onOpenDevice }: { onOpenDevice?: (udid: string) => void }) {
  const { data: devices, loading, error } = useResource(fetchFarmDevices);
  const [layout, setLayoutState] = useState<Layout>(() =>
    readStored(
      LAYOUT_KEY,
      (r) => (LAYOUTS.some((l) => l.key === r) ? (r as Layout) : 'auto'),
      'auto',
    ),
  );
  const [chosen, setChosenState] = useState<string[]>(() =>
    readStored(
      CHOSEN_KEY,
      (r) => {
        const v: unknown = JSON.parse(r);
        return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
      },
      [],
    ),
  );
  const [q, setQ] = useState('');
  const gridRef = useRef<HTMLDivElement>(null);
  // Drawings on the grid, in fractions of its size so they stay put when it is resized; the
  // recorder reads the same list, so what is drawn is in the video.
  const ink = useRef<Stroke[]>([]);
  const [inkCount, setInkCount] = useState(0);
  const [mode, setMode] = useState<'interact' | 'annotate'>('interact');
  const [tool, setTool] = useState<Tool>('rect');
  const recorder = useGridRecorder(gridRef, ink);
  const clearInk = () => {
    ink.current = [];
    setInkCount(0);
  };
  const undoInk = () => {
    ink.current.pop();
    setInkCount(ink.current.length);
  };

  // While annotating, ⌘Z or Ctrl+Z takes back the last drawing.
  useEffect(() => {
    if (mode !== 'annotate') return;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.key.toLowerCase() !== 'z') return;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      if (ink.current.length === 0) return;
      e.preventDefault();
      ink.current.pop();
      setInkCount(ink.current.length);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [mode]);

  // M marks the moment while recording, wherever focus is but a text field.
  const { state: recState, mark } = recorder;
  useEffect(() => {
    if (recState !== 'recording') return;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (e.key.toLowerCase() !== 'm' || e.metaKey || e.ctrlKey || e.altKey) return;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      e.preventDefault();
      mark();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [recState, mark]);

  const setLayout = (l: Layout) => {
    setLayoutState(l);
    store(LAYOUT_KEY, l);
  };
  const setChosen = (next: string[]) => {
    setChosenState(next);
    store(CHOSEN_KEY, JSON.stringify(next));
  };

  const byId = useMemo(() => new Map(devices.map((d) => [d.id, d])), [devices]);
  // A device that left the organisation drops off the grid once the list has loaded.
  const shown = loading ? chosen : chosen.filter((id) => byId.has(id));

  const fixed = LAYOUTS.find((l) => l.key === layout)!;
  const { cols, rows } = layout === 'auto' ? autoGrid(shown.length) : fixed;
  const slots = layout === 'auto' ? Math.max(1, shown.length) : cols * rows;
  const hidden = Math.max(0, shown.length - slots);

  const toggle = (id: string) =>
    setChosen(shown.includes(id) ? shown.filter((u) => u !== id) : [...shown, id]);
  /** Puts device `id` in slot `index`, moving it there if it is already on the grid. */
  const place = (id: string, index: number) => {
    if (!byId.has(id)) return;
    const rest = shown.filter((u) => u !== id);
    rest.splice(Math.min(index, rest.length), 0, id);
    setChosen(rest);
  };

  const groups = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const match = (d: FarmDevice) =>
      !needle || `${nameOf(d)} ${d.udid} ${d.nodeName ?? ''}`.toLowerCase().includes(needle);
    return (['ios', 'android'] as const).map((os) => ({
      os,
      items: devices
        .filter((d) => d.platform === os && match(d))
        .sort((a, b) => nameOf(a).localeCompare(nameOf(b))),
    }));
  }, [devices, q]);

  if (!decoderSupported()) {
    return (
      <div className="flex-1 grid place-items-center p-6">
        <EmptyState
          icon={IconDevices}
          title="This browser cannot show live screens"
          note="Live devices needs WebCodecs: use a current Chrome, Edge or Safari."
        />
      </div>
    );
  }

  return (
    <div className="flex-1 flex flex-col min-h-0 p-6 gap-4">
      <div className="flex items-center gap-3 flex-wrap flex-none">
        <PageTitle>Live devices</PageTitle>
        <div
          role="group"
          aria-label="Grid"
          className="inline-flex items-center gap-0.5 p-0.5 rounded-control border border-line bg-inset"
        >
          {LAYOUTS.map((l) => (
            <button
              key={l.key}
              type="button"
              aria-pressed={layout === l.key}
              onClick={() => setLayout(l.key)}
              title={l.key === 'auto' ? 'Fit every chosen device' : `${l.label} grid`}
              className={`h-7 px-2.5 rounded text-[13px] tabnum transition-colors duration-150 ease-out ${
                layout === l.key
                  ? 'bg-raised text-ink font-medium'
                  : 'text-text-secondary hover:text-ink'
              }`}
              style={layout === l.key ? { boxShadow: '0 0 0 1px var(--line)' } : undefined}
            >
              {l.label}
            </button>
          ))}
        </div>
        {/* Interact leaves the tiles alone; Annotate draws over them, into the recording too. */}
        <div
          role="group"
          aria-label="Pointer"
          className="inline-flex items-center gap-0.5 p-0.5 rounded-control border border-line bg-inset"
        >
          {(['interact', 'annotate'] as const).map((m) => (
            <button
              key={m}
              type="button"
              aria-pressed={mode === m}
              onClick={() => setMode(m)}
              title={
                m === 'annotate'
                  ? 'Draw on the grid, for example around an error; it is recorded too'
                  : 'Use the tiles: drag, remove, open Control'
              }
              className={`h-7 px-2.5 rounded text-[13px] transition-colors duration-150 ease-out ${
                mode === m ? 'bg-raised text-ink font-medium' : 'text-text-secondary hover:text-ink'
              }`}
              style={mode === m ? { boxShadow: '0 0 0 1px var(--line)' } : undefined}
            >
              {m === 'interact' ? 'Interact' : 'Annotate'}
            </button>
          ))}
        </div>
        {mode === 'annotate' && (
          <div
            role="group"
            aria-label="Shape"
            className="inline-flex items-center gap-0.5 p-0.5 rounded-control border border-line bg-inset"
          >
            {TOOLS.map(({ key, label, icon: Ic, hint }) => (
              <button
                key={key}
                type="button"
                aria-pressed={tool === key}
                onClick={() => setTool(key)}
                title={hint}
                className={`h-7 px-2 rounded inline-flex items-center gap-1.5 text-[13px] transition-colors duration-150 ease-out ${
                  tool === key
                    ? 'bg-raised text-ink font-medium'
                    : 'text-text-secondary hover:text-ink'
                }`}
                style={tool === key ? { boxShadow: '0 0 0 1px var(--line)' } : undefined}
              >
                <Ic size={14} aria-hidden="true" />
                {label}
              </button>
            ))}
          </div>
        )}
        {inkCount > 0 && (
          <>
            <Btn
              variant="ghost"
              size="sm"
              icon={<Undo2 size={14} aria-hidden="true" />}
              onClick={undoInk}
              title="Take back the last drawing (⌘Z or Ctrl+Z)"
            >
              Undo
            </Btn>
            <Btn variant="ghost" size="sm" onClick={clearInk} title="Remove every drawing">
              Clear drawings
            </Btn>
          </>
        )}
        <div className="ml-auto flex items-center gap-2 flex-wrap">
          <RecordControls recorder={recorder} canRecord={shown.length > 0} />
        </div>
      </div>

      <div className="flex-1 min-h-0 flex flex-col lg:flex-row gap-4">
        <aside
          aria-label="Devices"
          className="flex-none lg:w-[240px] max-h-[40vh] lg:max-h-none flex flex-col min-h-0 rounded-card border border-line bg-raised"
        >
          <div className="p-3 border-b border-line flex-none">
            <Input
              placeholder="Filter devices…"
              icon={<IconSearch size={14} style={{ color: 'var(--text-muted)' }} />}
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />
          </div>
          <div className="flex-1 min-h-0 overflow-y-auto p-2">
            {error ? (
              <LoadError error={error} />
            ) : (
              groups.map(
                (g) =>
                  g.items.length > 0 && (
                    <section key={g.os} className="mb-2">
                      <h2 className="m-0 px-2 py-1 text-xs leading-4 font-medium text-text-muted flex justify-between">
                        <span>{g.os === 'ios' ? 'iOS' : 'Android'}</span>
                        <span className="tabnum">{g.items.length}</span>
                      </h2>
                      <ul className="m-0 p-0 list-none">
                        {g.items.map((d) => (
                          <DeviceRow
                            key={d.id}
                            d={d}
                            on={shown.includes(d.id)}
                            onToggle={() => toggle(d.id)}
                          />
                        ))}
                      </ul>
                    </section>
                  ),
              )
            )}
            {!error && !loading && devices.length === 0 && (
              <p className="m-0 p-2 text-[13px] text-text-muted">
                No devices yet. Start a Node and attach one.
              </p>
            )}
          </div>
          {/* Marks sit here, not above the grid, so marking never moves the tiles being recorded. */}
          {recorder.marks.length > 0 && (recorder.state === 'recording' || recorder.url) ? (
            <MarkList recorder={recorder} />
          ) : (
            <p className="m-0 p-3 border-t border-line text-xs leading-4 text-text-muted flex-none">
              Select a device, or drag it onto a tile. Each one on the grid streams its screen until
              you take it off. While recording, Mark error (M) notes the moment.
            </p>
          )}
        </aside>

        <div className="flex-1 min-w-0 min-h-0 flex flex-col gap-2">
          <div className="flex-1 min-h-[420px] relative flex flex-col">
            <div
              ref={gridRef}
              className="flex-1 min-h-0 grid gap-3"
              style={{
                gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`,
                gridTemplateRows: `repeat(${rows}, minmax(0, 1fr))`,
              }}
            >
              {Array.from({ length: slots }, (_, i) => {
                const id = shown[i];
                const d = id ? byId.get(id) : undefined;
                return (
                  <Slot key={id ?? `empty-${i}`} index={i} onDrop={place}>
                    {id ? (
                      <Tile id={id} d={d} onRemove={() => toggle(id)} onOpenDevice={onOpenDevice} />
                    ) : null}
                  </Slot>
                );
              })}
            </div>
            <InkLayer
              active={mode === 'annotate'}
              tool={tool}
              ink={ink}
              version={inkCount}
              onStroke={() => setInkCount(ink.current.length)}
            />
          </div>
          {hidden > 0 && (
            <p className="m-0 text-xs leading-4 text-text-muted flex-none">
              {hidden} more {hidden === 1 ? 'device is' : 'devices are'} chosen but not shown: pick
              Auto or a larger grid.
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

function DeviceRow({ d, on, onToggle }: { d: FarmDevice; on: boolean; onToggle: () => void }) {
  const can = streamable(d);
  // Reachable but its Node sends no picture of it (an iPhone without the capture helper).
  const st =
    !can && connectionOf(d) === 'CONNECTED'
      ? { tone: statusOf(d).tone, label: 'No live screen' }
      : statusOf(d);
  return (
    <li>
      <button
        type="button"
        aria-pressed={on}
        disabled={!can && !on}
        draggable={can}
        onDragStart={(e) => {
          e.dataTransfer.setData(DRAG_TYPE, d.id);
          e.dataTransfer.effectAllowed = 'copyMove';
        }}
        onClick={onToggle}
        title={`${nameOf(d)} on ${d.nodeName ?? 'no Node'}: ${can ? (on ? 'take off the grid' : 'show on the grid') : st.label}`}
        className={`w-full flex items-center gap-2 h-8 px-2 rounded-control text-[13px] text-left transition-colors duration-150 ease-out disabled:opacity-50 disabled:cursor-not-allowed ${
          on ? 'bg-inset text-ink font-medium' : 'text-text-secondary hover:bg-inset hover:text-ink'
        }`}
      >
        {/* A drawn box: the button itself is the control (aria-pressed), and a button may not
            hold an input. */}
        <span
          aria-hidden="true"
          className={`flex-none inline-grid place-items-center w-3.5 h-3.5 rounded-[3px] border ${
            on ? 'bg-brand border-brand text-on-brand' : 'border-line-strong'
          }`}
        >
          {on && <IconCheck size={10} />}
        </span>
        <span className="flex-1 min-w-0 truncate">{nameOf(d)}</span>
        <Status tone={st.tone} size="sm">
          {st.label}
        </Status>
      </button>
    </li>
  );
}

function Slot({
  index,
  onDrop,
  children,
}: {
  index: number;
  onDrop: (id: string, index: number) => void;
  children: ReactNode;
}) {
  const [over, setOver] = useState(false);
  const accepts = (e: DragEvent) => e.dataTransfer.types.includes(DRAG_TYPE);
  return (
    <div
      onDragOver={(e) => {
        if (!accepts(e)) return;
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        const id = e.dataTransfer.getData(DRAG_TYPE);
        setOver(false);
        if (!id) return;
        e.preventDefault();
        onDrop(id, index);
      }}
      className={`min-w-0 min-h-0 rounded-card border flex flex-col overflow-hidden ${
        over
          ? 'border-ink border-dashed'
          : children
            ? 'border-line bg-raised'
            : 'border-line border-dashed'
      }`}
    >
      {children ?? (
        <div className="flex-1 grid place-items-center p-4 text-center">
          <div>
            <div className="text-[13px] font-medium text-ink">Drag a device here</div>
            <div className="text-xs leading-4 text-text-muted mt-1">or select one in the list</div>
          </div>
        </div>
      )}
    </div>
  );
}

function Tile({
  id,
  d,
  onRemove,
  onOpenDevice,
}: {
  id: string;
  d: FarmDevice | undefined;
  onRemove: () => void;
  onOpenDevice?: (udid: string) => void;
}) {
  const name = d ? nameOf(d) : 'Device';
  const st = d ? statusOf(d) : null;
  const live = d ? streamable(d) : false;
  const os = d?.platform === 'ios' ? 'ios' : d?.platform === 'android' ? 'android' : null;
  return (
    <div
      className="flex-1 min-h-0 flex flex-col"
      data-live-tile=""
      data-name={name}
      data-status={st?.label ?? ''}
      draggable
      onDragStart={(e) => {
        e.dataTransfer.setData(DRAG_TYPE, id);
        e.dataTransfer.effectAllowed = 'move';
      }}
    >
      <div className="flex items-center gap-2 px-3 h-10 border-b border-line flex-none cursor-grab">
        {os && <Platform os={os} size={12} />}
        <span className="flex-1 min-w-0 truncate text-[13px] font-medium text-ink">{name}</span>
        {st && (
          <Status tone={st.tone} size="sm">
            {st.label}
          </Status>
        )}
        {onOpenDevice && live && (
          <Btn
            variant="ghost"
            size="sm"
            onClick={() => d && onOpenDevice(d.udid)}
            title={`Open ${name} on Remote control`}
          >
            Control
          </Btn>
        )}
        <button
          type="button"
          onClick={onRemove}
          aria-label={`Take ${name} off the grid`}
          title="Take off the grid"
          className="inline-flex items-center justify-center w-7 h-7 rounded-control text-text-muted hover:text-ink hover:bg-inset"
        >
          <IconX size={14} />
        </button>
      </div>
      {/* The canvas is pinned to this box, so a tall phone letterboxes instead of overflowing. */}
      <div
        className="flex-1 min-h-0 relative grid place-items-center bg-inset overflow-hidden [&>canvas]:absolute [&>canvas]:inset-0"
        data-live-screen=""
      >
        {live ? (
          <LiveScreen udid={d!.udid} name={name} />
        ) : (
          <span className="text-xs leading-4 text-text-muted px-4 text-center">
            {st ? `${st.label}: no live screen until its Node can reach it.` : 'Loading…'}
          </span>
        )}
      </div>
    </div>
  );
}

// ───────── Annotations ─────────

/** One freehand line, its points in fractions (0..1) of the grid's width and height. */
type Tool = 'pen' | 'rect' | 'ellipse' | 'arrow';
const TOOLS: { key: Tool; label: string; icon: typeof Pencil; hint: string }[] = [
  { key: 'pen', label: 'Draw', icon: Pencil, hint: 'Draw freehand' },
  { key: 'rect', label: 'Rectangle', icon: Square, hint: 'Drag a rectangle around something' },
  { key: 'ellipse', label: 'Circle', icon: Circle, hint: 'Drag a circle or oval around something' },
  { key: 'arrow', label: 'Arrow', icon: MoveUpRight, hint: 'Drag from the tail to the point' },
];

/**
 * One drawing, its points in fractions (0..1) of the grid's width and height: every point of a
 * freehand line, or the two corners a shape was dragged between (an arrow: tail, then head).
 */
interface Stroke {
  tool: Tool;
  points: [number, number][];
}
interface Mark {
  /** Milliseconds into the recording. */
  t: number;
  note: string;
}

const STROKE_PX = 3;
const inkColor = (el: Element) =>
  getComputedStyle(el).getPropertyValue('--state-error').trim() || '#e5484d';

/** Draws `strokes` onto `ctx`, the grid being `w` by `h` there and starting at (x, y). */
function paintStrokes(
  ctx: CanvasRenderingContext2D,
  strokes: Stroke[],
  x: number,
  y: number,
  w: number,
  h: number,
  width: number,
  color: string,
) {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  const X = (px: number) => x + px * w;
  const Y = (py: number) => y + py * h;
  for (const s of strokes) {
    if (s.points.length === 0) continue;
    ctx.beginPath();
    if (s.tool === 'pen' || s.points.length === 1) {
      s.points.forEach(([px, py], i) =>
        i === 0 ? ctx.moveTo(X(px), Y(py)) : ctx.lineTo(X(px), Y(py)),
      );
      // A tap is a dot.
      if (s.points.length === 1) ctx.lineTo(X(s.points[0][0]) + 0.1, Y(s.points[0][1]));
    } else {
      const [[ax, ay], [bx, by]] = [s.points[0], s.points[s.points.length - 1]];
      const [x0, y0, x1, y1] = [X(ax), Y(ay), X(bx), Y(by)];
      if (s.tool === 'rect') {
        ctx.rect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0));
      } else if (s.tool === 'ellipse') {
        ctx.ellipse(
          (x0 + x1) / 2,
          (y0 + y1) / 2,
          Math.abs(x1 - x0) / 2,
          Math.abs(y1 - y0) / 2,
          0,
          0,
          Math.PI * 2,
        );
      } else {
        // Arrow: the shaft, then two barbs at the head.
        const angle = Math.atan2(y1 - y0, x1 - x0);
        const head = Math.max(10, width * 4);
        ctx.moveTo(x0, y0);
        ctx.lineTo(x1, y1);
        for (const turn of [-Math.PI / 7, Math.PI / 7]) {
          ctx.moveTo(x1, y1);
          ctx.lineTo(x1 - head * Math.cos(angle + turn), y1 - head * Math.sin(angle + turn));
        }
      }
    }
    ctx.stroke();
  }
  ctx.restore();
}

/**
 * A canvas over the grid. In Annotate it takes the pointer (mouse, pen or finger) and draws;
 * otherwise clicks pass through to the tiles. It redraws when the grid changes size.
 */
function InkLayer({
  active,
  tool,
  ink,
  version,
  onStroke,
}: {
  active: boolean;
  tool: Tool;
  ink: RefObject<Stroke[]>;
  version: number;
  onStroke: () => void;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const drawing = useRef<Stroke | null>(null);

  const repaint = () => {
    const c = ref.current;
    if (!c) return;
    const box = c.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(box.width * dpr);
    const h = Math.round(box.height * dpr);
    if (c.width !== w || c.height !== h) {
      c.width = w;
      c.height = h;
    }
    const ctx = c.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, w, h);
    paintStrokes(ctx, ink.current ?? [], 0, 0, w, h, STROKE_PX * dpr, inkColor(c));
  };

  useEffect(() => {
    repaint();
    const c = ref.current;
    if (!c) return;
    const ro = new ResizeObserver(repaint);
    ro.observe(c);
    return () => ro.disconnect();
    // repaint reads refs only; `version` says the strokes changed.
  }, [version]);

  const at = (e: React.PointerEvent<HTMLCanvasElement>): [number, number] => {
    const b = e.currentTarget.getBoundingClientRect();
    return [
      Math.min(1, Math.max(0, (e.clientX - b.left) / b.width)),
      Math.min(1, Math.max(0, (e.clientY - b.top) / b.height)),
    ];
  };

  return (
    <canvas
      ref={ref}
      aria-hidden={!active}
      aria-label={active ? 'Drawing layer: draw over the screens' : undefined}
      className="absolute inset-0 w-full h-full"
      style={{
        pointerEvents: active ? 'auto' : 'none',
        cursor: active ? 'crosshair' : undefined,
        touchAction: active ? 'none' : undefined,
        // Shows the grid is in Annotate without hiding the screens.
        outline: active ? '1px dashed var(--state-error)' : undefined,
        outlineOffset: 4,
        borderRadius: 12,
      }}
      onPointerDown={(e) => {
        if (!active) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        const p = at(e);
        // A shape is its two corners: the second follows the pointer until it is let go.
        drawing.current = { tool, points: tool === 'pen' ? [p] : [p, p] };
        ink.current?.push(drawing.current);
        repaint();
      }}
      onPointerMove={(e) => {
        if (!drawing.current) return;
        if (drawing.current.tool === 'pen') drawing.current.points.push(at(e));
        else drawing.current.points[1] = at(e);
        repaint();
      }}
      onPointerUp={() => {
        const done = drawing.current;
        if (!done) return;
        drawing.current = null;
        // A shape clicked without a drag has no size: it is dropped, not left as a dot.
        if (done.tool !== 'pen') {
          const [[ax, ay], [bx, by]] = done.points;
          const b = ref.current?.getBoundingClientRect();
          if (b && Math.hypot((bx - ax) * b.width, (by - ay) * b.height) < 4) {
            ink.current?.splice(ink.current.indexOf(done), 1);
            repaint();
          }
        }
        onStroke();
      }}
      onPointerCancel={() => {
        drawing.current = null;
        onStroke();
      }}
    />
  );
}

const clock = (ms: number) =>
  `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;

/** The marks of the recording running or just made, each with its time and an editable note. */
function MarkList({ recorder }: { recorder: Recorder }) {
  const { marks, setNote, state, url, marksUrl, fileName } = recorder;
  const last = useRef<HTMLInputElement>(null);
  // From zero: the list first appears with the first mark, which must take the focus too.
  const count = useRef(0);
  // A new mark takes the focus, so its note can be typed at once; Enter or Escape gives it back.
  useEffect(() => {
    if (marks.length > count.current) last.current?.focus();
    count.current = marks.length;
  }, [marks.length]);
  if (marks.length === 0 || (state !== 'recording' && !url)) return null;
  return (
    <section
      aria-label="Marks"
      className="flex-none max-h-[50%] overflow-y-auto border-t border-line px-3 py-2 flex flex-col gap-1.5"
    >
      <div className="flex items-center gap-2 text-xs leading-4 text-text-muted">
        <span className="font-medium text-ink text-[13px]">Marks</span>
        <span>{marks.length}</span>
        {marksUrl && (
          <a
            href={marksUrl}
            download={fileName.replace(/\.(webm|mp4)$/, '-marks.txt')}
            className="ml-auto inline-flex items-center gap-1 text-[13px] text-ink hover:underline"
          >
            <IconDownload size={14} />
            Marks as text
          </a>
        )}
      </div>
      <ol className="m-0 p-0 list-none flex flex-col gap-1">
        {marks.map((m, i) => (
          <li key={i} className="flex items-center gap-2 text-[13px]">
            <Status tone="error" size="sm">
              <span className="tabnum mono">{clock(m.t)}</span>
            </Status>
            <input
              ref={i === marks.length - 1 ? last : undefined}
              value={m.note}
              onChange={(e) => setNote(i, e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === 'Escape') e.currentTarget.blur();
              }}
              placeholder="What went wrong? (optional)"
              aria-label={`Note for the mark at ${clock(m.t)}`}
              maxLength={140}
              className="flex-1 min-w-0 h-7 px-2 rounded-control border border-line bg-canvas text-[13px] text-ink placeholder:text-text-faint focus:border-line-strong outline-none"
            />
          </li>
        ))}
      </ol>
    </section>
  );
}

// ───────── Recording the grid ─────────

type Recorder = ReturnType<typeof useGridRecorder>;

function RecordControls({ recorder, canRecord }: { recorder: Recorder; canRecord: boolean }) {
  const { state, elapsedMs, url, fileName, error, start, stop, discard } = recorder;
  const mmss = `${Math.floor(elapsedMs / 60000)}:${String(Math.floor(elapsedMs / 1000) % 60).padStart(2, '0')}`;
  if (state === 'recording') {
    return (
      <>
        <span role="status" className="text-[13px] tabnum text-text-secondary">
          <Status tone="error" size="sm">
            Recording {mmss}
          </Status>
        </span>
        <Btn
          variant="outline"
          size="sm"
          onClick={recorder.mark}
          title="Mark this moment in the video (M), then say what went wrong"
        >
          Mark error
        </Btn>
        <Btn variant="outline" size="sm" onClick={stop}>
          Stop
        </Btn>
      </>
    );
  }
  return (
    <>
      {error && <span className="text-xs leading-4 text-state-error">{error}</span>}
      {url && (
        <>
          <a
            href={url}
            download={fileName}
            className="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-control border border-line bg-raised text-[13px] text-ink hover:border-line-strong"
          >
            <IconDownload size={14} />
            Download video ({mmss})
          </a>
          <Btn variant="ghost" size="sm" onClick={discard}>
            Discard
          </Btn>
        </>
      )}
      {recorder.supported ? (
        <Btn
          variant="outline"
          size="sm"
          onClick={start}
          disabled={!canRecord}
          title={
            canRecord
              ? 'Record every tile into one video, kept in this browser until you download it'
              : 'Put a device on the grid first'
          }
        >
          Record
        </Btn>
      ) : (
        <span className="text-xs leading-4 text-text-muted">
          This browser cannot record the grid.
        </span>
      )}
    </>
  );
}

const pickMime = (): string | null => {
  if (typeof MediaRecorder === 'undefined') return null;
  for (const m of ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm', 'video/mp4'])
    if (MediaRecorder.isTypeSupported(m)) return m;
  return null;
};

/**
 * Draws every tile's live canvas, with its name and status, onto one canvas 15 times a second
 * and records that with MediaRecorder. The video lives in this tab until it is downloaded or
 * discarded.
 */
function useGridRecorder(gridRef: RefObject<HTMLDivElement | null>, strokes: RefObject<Stroke[]>) {
  const [state, setState] = useState<'idle' | 'recording'>('idle');
  // Marks live in a ref for the drawing loop and in state for the list.
  const marksRef = useRef<Mark[]>([]);
  const [marks, setMarks] = useState<Mark[]>([]);
  const [marksUrl, setMarksUrl] = useState<string | null>(null);
  const began = useRef(0);
  const [elapsedMs, setElapsed] = useState(0);
  const [url, setUrl] = useState<string | null>(null);
  const [fileName, setFileName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const run = useRef<{ stop: () => void } | null>(null);
  const mime = useMemo(pickMime, []);

  // A recording still going when the page is left is stopped, and its video let go.
  const mounted = useRef(true);
  useEffect(() => {
    // Set again on every mount: React's development mode mounts each effect twice.
    mounted.current = true;
    return () => {
      mounted.current = false;
      run.current?.stop();
    };
  }, []);
  useEffect(
    () => () => {
      if (url) URL.revokeObjectURL(url);
    },
    [url],
  );
  useEffect(
    () => () => {
      if (marksUrl) URL.revokeObjectURL(marksUrl);
    },
    [marksUrl],
  );
  const publishMarks = () => setMarks(marksRef.current.map((m) => ({ ...m })));

  const start = () => {
    const grid = gridRef.current;
    if (!grid || !mime) return;
    setError(null);
    setUrl(null);
    setMarksUrl(null);
    marksRef.current = [];
    publishMarks();
    const box = grid.getBoundingClientRect();
    const scale = Math.min(2, 1280 / Math.max(1, box.width));
    const out = document.createElement('canvas');
    // Even sizes: some encoders refuse odd ones.
    out.width = Math.round((box.width * scale) / 2) * 2;
    out.height = Math.round((box.height * scale) / 2) * 2;
    const ctx = out.getContext('2d');
    if (!ctx) return setError('Could not start the recording.');
    const css = getComputedStyle(grid);
    const color = (v: string, fallback: string) => css.getPropertyValue(v).trim() || fallback;
    const bg = color('--surface-canvas', '#fafafa');
    const panel = color('--surface-inset', '#f2f2f2');
    const ink = color('--text-primary', '#000');
    const muted = color('--text-muted', '#666');
    const font = getComputedStyle(document.body).fontFamily;
    const red = inkColor(grid);
    const onRed = color('--on-primary', '#fff');

    const draw = () => {
      const g = grid.getBoundingClientRect();
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, out.width, out.height);
      grid.querySelectorAll<HTMLElement>('[data-live-tile]').forEach((tile) => {
        const screenEl = tile.querySelector<HTMLElement>('[data-live-screen]');
        if (!screenEl) return;
        const t = tile.getBoundingClientRect();
        const s = screenEl.getBoundingClientRect();
        const x = (t.left - g.left) * scale;
        const y = (t.top - g.top) * scale;
        // Name and status in the header band, as on screen.
        ctx.fillStyle = ink;
        ctx.font = `500 ${Math.round(13 * scale)}px ${font}`;
        ctx.textBaseline = 'middle';
        const headH = (s.top - t.top) * scale;
        ctx.fillText(tile.dataset.name ?? '', x + 12 * scale, y + headH / 2, t.width * scale * 0.6);
        ctx.fillStyle = muted;
        ctx.textAlign = 'right';
        ctx.fillText(tile.dataset.status ?? '', x + (t.width - 12) * scale, y + headH / 2);
        ctx.textAlign = 'left';
        const sx = (s.left - g.left) * scale;
        const sy = (s.top - g.top) * scale;
        const sw = s.width * scale;
        const sh = s.height * scale;
        ctx.fillStyle = panel;
        ctx.fillRect(sx, sy, sw, sh);
        const c = screenEl.querySelector('canvas');
        if (c && c.width > 0 && c.height > 0 && c.style.display !== 'none') {
          const k = Math.min(sw / c.width, sh / c.height);
          const w = c.width * k;
          const h = c.height * k;
          ctx.drawImage(c, sx + (sw - w) / 2, sy + (sh - h) / 2, w, h);
        }
      });
      // What was drawn over the grid, then the newest mark as a banner for 4 s.
      // Against the grid as it is now, as the tiles are, so a drawing stays on its tile.
      paintStrokes(
        ctx,
        strokes.current ?? [],
        0,
        0,
        g.width * scale,
        g.height * scale,
        STROKE_PX * scale,
        red,
      );
      const now = Date.now() - began.current;
      const live = [...marksRef.current].reverse().find((m) => now - m.t < 4000 && now >= m.t);
      if (live) {
        const n = marksRef.current.indexOf(live) + 1;
        const text = `Mark ${n} · ${clock(live.t)}${live.note ? ` — ${live.note}` : ''}`;
        ctx.font = `600 ${Math.round(14 * scale)}px ${font}`;
        const pad = 10 * scale;
        const tw = Math.min(ctx.measureText(text).width, out.width - 4 * pad);
        const bh = 32 * scale;
        // Bottom left, clear of the tiles' names.
        const by = out.height - pad - bh;
        ctx.fillStyle = red;
        ctx.fillRect(pad, by, tw + 2 * pad, bh);
        ctx.fillStyle = onRed;
        ctx.textBaseline = 'middle';
        ctx.fillText(text, 2 * pad, by + bh / 2, out.width - 4 * pad);
      }
    };

    draw();
    const stream = out.captureStream(RECORD_FPS);
    let rec: MediaRecorder;
    try {
      rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 2_500_000 });
    } catch {
      return setError('This browser could not start the recording.');
    }
    const chunks: Blob[] = [];
    began.current = Date.now();
    rec.ondataavailable = (e) => e.data.size > 0 && chunks.push(e.data);
    const timer = setInterval(() => {
      draw();
      const ms = Date.now() - began.current;
      setElapsed(ms);
      if (ms >= MAX_RECORDING_MS) stop();
    }, 1000 / RECORD_FPS);
    let stopped = false;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      if (rec.state !== 'inactive') rec.stop();
      stream.getTracks().forEach((tr) => tr.stop());
      run.current = null;
    };
    rec.onstop = () => {
      // Stopped by leaving the page: nobody is left to download it, so no URL is made to leak.
      if (!mounted.current) return;
      const type = mime.split(';')[0];
      const blob = new Blob(chunks, { type });
      const stamp = new Date(began.current).toISOString().slice(0, 19).replace(/[:T]/g, '-');
      setFileName(`xenon-live-${stamp}.${type === 'video/mp4' ? 'mp4' : 'webm'}`);
      setUrl(blob.size > 0 ? URL.createObjectURL(blob) : null);
      if (blob.size === 0) setError('Nothing was recorded.');
      setState('idle');
    };
    rec.start(1000);
    run.current = { stop };
    setElapsed(0);
    setState('recording');
  };

  /** Marks this moment of the running recording; the note is typed after. */
  const mark = useCallback(() => {
    if (!run.current) return;
    marksRef.current.push({ t: Date.now() - began.current, note: '' });
    publishMarks();
  }, []);
  const setNote = (i: number, note: string) => {
    const m = marksRef.current[i];
    if (!m) return;
    m.note = note;
    publishMarks();
  };

  // The marks as text beside the video, rebuilt while notes are still being typed after Stop.
  useEffect(() => {
    if (!url || marks.length === 0) return setMarksUrl(null);
    const lines = marks.map((m, i) => `${clock(m.t)}  Mark ${i + 1}${m.note ? `: ${m.note}` : ''}`);
    setMarksUrl(
      URL.createObjectURL(
        new Blob([`${fileName}\n\n${lines.join('\n')}\n`], { type: 'text/plain' }),
      ),
    );
  }, [url, marks, fileName]);

  return {
    supported: mime !== null,
    state,
    elapsedMs,
    url,
    fileName,
    error,
    marks,
    marksUrl,
    mark,
    setNote,
    start,
    stop: () => run.current?.stop(),
    discard: () => {
      setUrl(null);
      setError(null);
      marksRef.current = [];
      publishMarks();
    },
  };
}
