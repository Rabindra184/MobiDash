// A session's recording with its marks and bookmarks (docs/adr/0037). Every time is on the Hub's
// clock: a part starts at its first frame, so the moment on screen is the part's start plus the
// player's position. Marks are drawn over the picture; "Download with marks" asks the Hub for a
// copy with them burned in (ADR-0048).

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { Btn, FieldError, IconDownload, Skeleton } from '../primitives';
import {
  addRecordingBookmark,
  addRecordingMark,
  artifactDownloadUrl,
  clearRecordingMarks,
  downloadBurnedRecording,
  downloadProofBundle,
  fetchSessionRecording,
  removeRecordingItem,
} from '../api';
import type { RecordingMark, RecordingView, V1Session } from '../types';
import { formatSize } from './SessionEvidence';
import { SideBySide } from './SideBySide';
import { failureWords } from '../manualSessionModel';
import { partAt } from '../timelineModel';

type Tool = 'none' | 'rect' | 'circle' | 'arrow';
const TOOLS: { tool: Tool; label: string }[] = [
  { tool: 'none', label: 'Watch' },
  { tool: 'rect', label: 'Box' },
  { tool: 'circle', label: 'Circle' },
  { tool: 'arrow', label: 'Arrow' },
];

const clock = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

/** The picture's box inside the video element (object-fit: contain), in element pixels. */
export function pictureBox(v: HTMLVideoElement | null) {
  if (!v || !v.videoWidth || !v.videoHeight) return null;
  const scale = Math.min(v.clientWidth / v.videoWidth, v.clientHeight / v.videoHeight);
  const w = v.videoWidth * scale;
  const h = v.videoHeight * scale;
  return { left: (v.clientWidth - w) / 2, top: (v.clientHeight - h) / 2, width: w, height: h };
}

export function Shape({ mark, w, h }: { mark: RecordingMark; w: number; h: number }) {
  const g = mark.geometry;
  const x = g.x * w;
  const y = g.y * h;
  const dw = (g.w ?? 0) * w;
  const dh = (g.h ?? 0) * h;
  const stroke = { stroke: mark.color, strokeWidth: 3, fill: 'none' } as const;
  switch (mark.shape) {
    case 'rect':
      return (
        <rect
          x={Math.min(x, x + dw)}
          y={Math.min(y, y + dh)}
          width={Math.abs(dw)}
          height={Math.abs(dh)}
          {...stroke}
        />
      );
    case 'circle':
      return <ellipse cx={x} cy={y} rx={Math.abs(dw)} ry={Math.abs(dh)} {...stroke} />;
    case 'arrow': {
      const angle = Math.atan2(dh, dw);
      const tip = { x: x + dw, y: y + dh };
      const head = (a: number) =>
        `${tip.x - 14 * Math.cos(angle - a)},${tip.y - 14 * Math.sin(angle - a)}`;
      return (
        <g {...stroke}>
          <line x1={x} y1={y} x2={tip.x} y2={tip.y} />
          <polyline points={`${head(0.45)} ${tip.x},${tip.y} ${head(-0.45)}`} />
        </g>
      );
    }
    case 'freehand':
      return (
        <polyline
          points={(g.points ?? []).map(([px, py]) => `${px * w},${py * h}`).join(' ')}
          {...stroke}
        />
      );
    case 'text':
      return (
        <text x={x} y={y} fill={mark.color} fontSize={18} fontWeight={600}>
          {mark.text}
        </text>
      );
  }
}

export function Player({
  session,
  startAt,
}: {
  session: V1Session;
  /** A moment on the Hub's clock to open at (a test's start), applied once. */
  startAt?: string | null;
}) {
  const [view, setView] = useState<RecordingView | null>(null);
  const [part, setPart] = useState(0);
  const [src, setSrc] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [position, setPosition] = useState(0);
  const [tool, setTool] = useState<Tool>('none');
  const [color, setColor] = useState('#ff3333');
  const [draft, setDraft] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(
    null,
  );
  const [label, setLabel] = useState('');
  const [busy, setBusy] = useState(false);
  const [sideBySide, setSideBySide] = useState(false);
  const [, setLayout] = useState(0);
  const video = useRef<HTMLVideoElement>(null);
  const resumeAt = useRef(0);
  const resumePlaying = useRef(false);
  const renewed = useRef(0);
  const seekTo = useRef<number | null>(null);

  const load = useCallback(
    () =>
      fetchSessionRecording(session.id)
        .then((v) => {
          setView(v);
          setFailure(null);
        })
        .catch((err) => setFailure(err?.message ?? 'Could not load the recording')),
    [session.id],
  );
  // A running session's recording arrives after it ends: look again when its status changes.
  useEffect(() => {
    void load();
  }, [load, session.status]);

  const file = view?.parts[part] ?? null;
  useEffect(() => {
    if (!file) return;
    let live = true;
    setSrc(null);
    resumeAt.current = seekTo.current ?? 0;
    seekTo.current = null;
    artifactDownloadUrl(file.artifactId)
      .then((url) => live && setSrc(url))
      .catch((err) => live && setFailure(err?.message ?? 'Could not open the recording'));
    return () => {
      live = false;
    };
  }, [file?.artifactId]);

  // Opening at a moment. `seek` cannot do it before the first metadata, so this sets what the
  // file effect and onLoadedMetadata carry. It must stay after the file effect: on the render
  // where `view` arrives that effect resets `resumeAt` for part 0, and this then overrides it.
  // Once only: `view` is fetched again after every mark or bookmark.
  const startedAt = useRef(false);
  useEffect(() => {
    if (startedAt.current || !startAt || !view) return;
    const target = partAt(view.parts, startAt);
    if (!target) return;
    startedAt.current = true;
    resumeAt.current = target.offset;
    if (target.index !== part) {
      // Only when the part changes: the new part's file effect consumes it. Left set on the same
      // part, a later click on another part would open at this offset.
      seekTo.current = target.offset;
      setPart(target.index);
    } else if (video.current && video.current.readyState >= 1) {
      video.current.currentTime = target.offset;
      setPosition(target.offset);
    }
  }, [view, startAt]);

  useEffect(() => {
    const onResize = () => setLayout((n) => n + 1);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // The link to storage is short-lived: on a failure get a new one and carry on from there.
  const onVideoError = () => {
    if (!file) return;
    const now = Date.now();
    if (now - renewed.current < 5000) {
      setFailure('The recording could not be played.');
      return;
    }
    renewed.current = now;
    resumeAt.current = video.current?.currentTime ?? 0;
    resumePlaying.current = video.current ? !video.current.paused : false;
    artifactDownloadUrl(file.artifactId)
      .then(setSrc)
      .catch((err) => setFailure(err?.message ?? 'Could not open the recording'));
  };

  const partStart = file ? Date.parse(file.startedAt) : 0;
  const now = partStart + position * 1000;
  const showing = useMemo(
    () =>
      (view?.marks ?? []).filter((m) => {
        const at = Date.parse(m.at);
        const end = m.endAt ? Date.parse(m.endAt) : Infinity;
        return at <= now && now < end;
      }),
    [view?.marks, now],
  );

  /** Seek to a moment on the Hub's clock, switching part if another one shows it. */
  const seek = (at: string) => {
    if (!view) return;
    const target = partAt(view.parts, at);
    if (!target) return;
    const { index, offset } = target;
    if (index === part && video.current) {
      video.current.currentTime = offset;
      setPosition(offset);
    } else {
      seekTo.current = offset;
      setPart(index);
    }
  };

  const act = (work: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    work()
      .then(load)
      // The Hub's sentence when it refuses (another person's unkept manual session).
      .catch((err) => setError(failureWords(err, 'Not saved')))
      .finally(() => setBusy(false));
  };

  const box = pictureBox(video.current);
  const pointAt = (e: ReactPointerEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return {
      x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)),
      y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)),
    };
  };
  const onDown = (e: ReactPointerEvent<SVGSVGElement>) => {
    if (tool === 'none') return;
    video.current?.pause();
    const p = pointAt(e);
    e.currentTarget.setPointerCapture(e.pointerId);
    setDraft({ x0: p.x, y0: p.y, x1: p.x, y1: p.y });
  };
  const onMove = (e: ReactPointerEvent<SVGSVGElement>) => {
    if (!draft) return;
    const p = pointAt(e);
    setDraft({ ...draft, x1: p.x, y1: p.y });
  };
  const onUp = () => {
    if (!draft || tool === 'none' || !file) return;
    const d = draft;
    setDraft(null);
    if (Math.abs(d.x1 - d.x0) < 0.01 && Math.abs(d.y1 - d.y0) < 0.01) return;
    const geometry =
      tool === 'rect'
        ? {
            x: Math.min(d.x0, d.x1),
            y: Math.min(d.y0, d.y1),
            w: Math.abs(d.x1 - d.x0),
            h: Math.abs(d.y1 - d.y0),
          }
        : tool === 'circle'
          ? { x: d.x0, y: d.y0, w: Math.abs(d.x1 - d.x0), h: Math.abs(d.y1 - d.y0) }
          : { x: d.x0, y: d.y0, w: d.x1 - d.x0, h: d.y1 - d.y0 };
    act(() =>
      addRecordingMark(session.id, {
        at: new Date(now).toISOString(),
        shape: tool,
        geometry,
        color,
        text: null,
      }),
    );
  };

  const draftMark: RecordingMark | null =
    draft && tool !== 'none'
      ? {
          id: 'draft',
          at: '',
          endAt: null,
          shape: tool,
          color,
          text: null,
          createdBy: { type: '', id: '' },
          geometry:
            tool === 'rect'
              ? { x: draft.x0, y: draft.y0, w: draft.x1 - draft.x0, h: draft.y1 - draft.y0 }
              : tool === 'circle'
                ? { x: draft.x0, y: draft.y0, w: draft.x1 - draft.x0, h: draft.y1 - draft.y0 }
                : { x: draft.x0, y: draft.y0, w: draft.x1 - draft.x0, h: draft.y1 - draft.y0 },
        }
      : null;

  const partOf = (at: string) => {
    if (!view) return '';
    const t = Date.parse(at);
    let index = -1;
    view.parts.forEach((p, i) => {
      if (Date.parse(p.startedAt) <= t) index = i;
    });
    if (index < 0) return 'before the recording';
    const offset = t - Date.parse(view.parts[index]!.startedAt);
    return `${view.parts.length > 1 ? `part ${index + 1} · ` : ''}${clock(offset)}`;
  };

  if (failure) return <FieldError>{failure}</FieldError>;
  if (!view) return <Skeleton height={20} />;
  if (sideBySide && view.groupId) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div style={{ alignSelf: 'flex-start' }}>
          <Btn variant="outline" size="sm" onClick={() => setSideBySide(false)}>
            This phone only
          </Btn>
        </div>
        <SideBySide groupId={view.groupId} />
      </div>
    );
  }
  if (view.parts.length === 0) {
    return (
      <p style={{ margin: 0, color: 'var(--text-secondary)' }}>
        {session.status === 'running'
          ? 'The recording is stored when the session ends.'
          : 'No recording has arrived for this session. It is uploaded shortly after the session ends; a session with nothing on screen leaves none.'}
      </p>
    );
  }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      {view.groupId && (
        <div style={{ alignSelf: 'flex-start' }}>
          <Btn variant="outline" size="sm" onClick={() => setSideBySide(true)}>
            Side by side with the group{view.role ? ` (this is ${view.role})` : ''}
          </Btn>
        </div>
      )}
      {view.parts.length > 1 && (
        <div role="group" aria-label="Parts" style={{ display: 'flex', gap: 8 }}>
          {view.parts.map((p, i) => (
            <Btn
              key={p.artifactId}
              variant="outline"
              active={i === part}
              size="sm"
              onClick={() => setPart(i)}
            >
              Part {i + 1}
            </Btn>
          ))}
        </div>
      )}
      <div
        role="group"
        aria-label="Marks"
        style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}
      >
        {TOOLS.map((t) => (
          <Btn
            key={t.tool}
            variant="outline"
            size="sm"
            active={tool === t.tool}
            onClick={() => setTool(t.tool)}
          >
            {t.label}
          </Btn>
        ))}
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
          Colour
          <input
            type="color"
            value={color}
            onChange={(e) => setColor(e.target.value)}
            aria-label="Mark colour"
          />
        </label>
        <Btn
          variant="outline"
          size="sm"
          disabled={busy || showing.length === 0}
          onClick={() => act(() => clearRecordingMarks(session.id, new Date(now).toISOString()))}
        >
          Clear marks here
        </Btn>
        <span className="tabnum" style={{ color: 'var(--text-muted)', fontSize: 12 }}>
          {showing.length} showing · {view.marks.length} in all
        </span>
      </div>
      {src ? (
        <div style={{ position: 'relative', alignSelf: 'flex-start', maxWidth: '100%' }}>
          <video
            ref={video}
            key={file?.artifactId}
            src={src}
            controls={tool === 'none'}
            playsInline
            preload="metadata"
            aria-label={`Recording of ${session.name ?? session.id}`}
            onLoadedMetadata={(e) => {
              if (resumeAt.current > 0) e.currentTarget.currentTime = resumeAt.current;
              if (resumePlaying.current) void e.currentTarget.play().catch(() => undefined);
              resumePlaying.current = false;
              setLayout((n) => n + 1);
            }}
            onTimeUpdate={(e) => setPosition(e.currentTarget.currentTime)}
            onSeeked={(e) => setPosition(e.currentTarget.currentTime)}
            onError={onVideoError}
            style={{
              display: 'block',
              maxHeight: '70vh',
              maxWidth: '100%',
              background: 'var(--surface-inset)',
              border: '1px solid var(--line)',
              borderRadius: 6,
            }}
          />
          {box && (
            <svg
              role="img"
              aria-label={`${showing.length} marks on the picture`}
              width={box.width}
              height={box.height}
              onPointerDown={onDown}
              onPointerMove={onMove}
              onPointerUp={onUp}
              style={{
                position: 'absolute',
                left: box.left + 1,
                top: box.top + 1,
                cursor: tool === 'none' ? 'default' : 'crosshair',
                pointerEvents: tool === 'none' ? 'none' : 'auto',
                touchAction: 'none',
              }}
            >
              {showing.map((m) => (
                <Shape key={m.id} mark={m} w={box.width} h={box.height} />
              ))}
              {draftMark && <Shape mark={draftMark} w={box.width} h={box.height} />}
            </svg>
          )}
        </div>
      ) : (
        <Skeleton height={240} />
      )}
      {tool !== 'none' && (
        <p style={{ margin: 0, color: 'var(--text-muted)', fontSize: 12 }}>
          Drag on the picture to draw at {partOf(new Date(now).toISOString())}. Choose Watch to play
          again.
        </p>
      )}
      {error && <FieldError>{error}</FieldError>}

      <section aria-label="Bookmarks">
        <div style={{ fontWeight: 600, fontSize: 13, margin: '4px 0' }}>Bookmarks</div>
        {view.bookmarks.length === 0 && (
          <p style={{ margin: '0 0 6px', color: 'var(--text-secondary)' }}>
            None yet. Tests add them with <span className="mono">xenon: bookmark</span>.
          </p>
        )}
        <ul
          style={{
            listStyle: 'none',
            margin: 0,
            padding: 0,
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
          }}
        >
          {view.bookmarks.map((b) => (
            <li key={b.id} style={{ display: 'flex', gap: 8, alignItems: 'baseline' }}>
              <button
                type="button"
                onClick={() => seek(b.at)}
                className="tabnum"
                style={{
                  background: 'none',
                  border: 0,
                  padding: 0,
                  color: 'var(--text-primary)',
                  cursor: 'pointer',
                  textDecoration: 'underline',
                }}
              >
                {partOf(b.at)}
              </button>
              <span style={{ overflowWrap: 'anywhere' }}>{b.label}</span>
              {b.note && <span style={{ color: 'var(--text-secondary)' }}>{b.note}</span>}
              <span style={{ color: 'var(--text-muted)', fontSize: 12 }}>
                {b.source === 'test' ? 'from the test' : ''}
              </span>
              <Btn
                variant="secondary"
                size="sm"
                disabled={busy}
                onClick={() => act(() => removeRecordingItem(session.id, 'bookmarks', b.id))}
              >
                Remove
              </Btn>
            </li>
          ))}
        </ul>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!label.trim()) return;
            const text = label;
            act(() =>
              addRecordingBookmark(session.id, {
                at: new Date(now).toISOString(),
                label: text,
              }).then(() => setLabel('')),
            );
          }}
          style={{ display: 'flex', gap: 8, marginTop: 8 }}
        >
          <input
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            maxLength={120}
            placeholder={`Bookmark ${partOf(new Date(now).toISOString())}`}
            aria-label="Bookmark label"
            style={{ flex: '1 1 auto', minWidth: 0 }}
          />
          <Btn variant="outline" size="sm" type="submit" disabled={busy || !label.trim()}>
            Add
          </Btn>
        </form>
      </section>

      {file && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <span className="tabnum" style={{ color: 'var(--text-muted)', fontSize: 12 }}>
            <span className="mono">{file.name}</span> · {formatSize(file.sizeBytes)}
            {file.approximate && ' · start time approximate (older Node)'}
            {view.parts.length > 1 && ' · a new part starts when the device rotates'}
          </span>
          <Btn
            variant="outline"
            size="sm"
            icon={<IconDownload size={16} />}
            onClick={() =>
              artifactDownloadUrl(file.artifactId)
                .then((url) => {
                  window.location.href = url;
                })
                .catch((err) => setError(err?.message ?? 'Download failed'))
            }
          >
            Download
          </Btn>
          <Btn
            variant="outline"
            size="sm"
            icon={<IconDownload size={16} />}
            disabled={busy}
            onClick={() => act(() => downloadProofBundle({ sessionId: session.id }))}
          >
            Proof bundle
          </Btn>
          <Btn
            variant="outline"
            size="sm"
            icon={<IconDownload size={16} />}
            disabled={busy}
            title="This part as a video with its marks and bookmark labels drawn on"
            onClick={() => act(() => downloadBurnedRecording(session.id, part + 1))}
          >
            Download with marks
          </Btn>
        </div>
      )}
    </div>
  );
}
