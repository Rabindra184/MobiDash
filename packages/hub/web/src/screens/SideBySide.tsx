// A session group's recordings side by side (docs/adr/0037, MLT-010): one clock on the Hub's time
// drives every phone's video, each tile showing the part that covers the moment, and one list of
// bookmarks, steps and failures from all of them seeks every phone at once.

import { useEffect, useMemo, useRef, useState } from 'react';
import { Btn, FieldError, IconDownload, Skeleton } from '../primitives';
import {
  artifactDownloadUrl,
  downloadProofBundle,
  fetchGroupRecordings,
  fetchSessionTimeline,
} from '../api';
import type { RecordingView, TimelineEntry } from '../types';
import { Shape, pictureBox } from './RecordingPlayer';

type Member = RecordingView & { role: string };

/** How far a playing video may drift from the clock before it is moved back. */
const DRIFT_S = 0.25;

const clock = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

/** The part showing moment `t`, and how far into it, or null before the first part. */
function partAt(member: Member, t: number): { index: number; offset: number } | null {
  let found: { index: number; offset: number } | null = null;
  member.parts.forEach((p, i) => {
    const start = Date.parse(p.startedAt);
    if (start <= t) found = { index: i, offset: (t - start) / 1000 };
  });
  return found;
}

function Tile({
  member,
  t,
  playing,
  onDuration,
}: {
  member: Member;
  t: number;
  playing: boolean;
  onDuration: (artifactId: string, seconds: number) => void;
}) {
  const at = partAt(member, t);
  const part = at ? member.parts[at.index]! : null;
  const [src, setSrc] = useState<string | null>(null);
  const [, setLayout] = useState(0);
  const video = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    if (!part) return;
    let live = true;
    setSrc(null);
    artifactDownloadUrl(part.artifactId)
      .then((url) => live && setSrc(url))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [part?.artifactId]);

  // Follow the clock: move the video when it drifts, play and pause with it.
  useEffect(() => {
    const v = video.current;
    if (!v || !at) return;
    const ended = v.duration && at.offset > v.duration;
    const tolerance = playing ? DRIFT_S : 0.02;
    if (!ended && Math.abs(v.currentTime - at.offset) > tolerance) v.currentTime = at.offset;
    if (playing && !ended && v.paused) void v.play().catch(() => undefined);
    if ((!playing || ended) && !v.paused) v.pause();
  });

  const box = pictureBox(video.current);
  const showing = member.marks.filter((m) => {
    const start = Date.parse(m.at);
    const end = m.endAt ? Date.parse(m.endAt) : Infinity;
    return start <= t && t < end;
  });
  const first = member.parts[0] ? Date.parse(member.parts[0].startedAt) : null;
  return (
    <figure style={{ margin: 0, display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 }}>
      <figcaption style={{ fontSize: 13, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <strong>{member.role}</strong>
        <span style={{ color: 'var(--text-secondary)' }}>
          {member.device?.name ?? member.device?.udid ?? 'device'}
        </span>
      </figcaption>
      <div
        style={{
          position: 'relative',
          aspectRatio: '9 / 16',
          maxHeight: '60vh',
          background: 'var(--surface-inset)',
          border: '1px solid var(--line)',
          borderRadius: 6,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        {!part && (
          <span style={{ color: 'var(--text-muted)', fontSize: 13 }}>
            {member.parts.length === 0
              ? 'Not recorded'
              : `Starts in ${clock(Math.max(0, (first ?? t) - t))}`}
          </span>
        )}
        {part && src && (
          <video
            ref={video}
            key={part.artifactId}
            src={src}
            muted
            playsInline
            preload="auto"
            aria-label={`Recording of ${member.role}`}
            onLoadedMetadata={(e) => {
              onDuration(part.artifactId, e.currentTarget.duration);
              setLayout((n) => n + 1);
            }}
            style={{ width: '100%', height: '100%', objectFit: 'contain' }}
          />
        )}
        {part && !src && <Skeleton height={120} />}
        {box && (
          <svg
            aria-hidden="true"
            width={box.width}
            height={box.height}
            style={{ position: 'absolute', left: box.left, top: box.top, pointerEvents: 'none' }}
          >
            {showing.map((m) => (
              <Shape key={m.id} mark={m} w={box.width} h={box.height} />
            ))}
          </svg>
        )}
      </div>
    </figure>
  );
}

interface Moment {
  at: number;
  role: string;
  kind: 'bookmark' | 'step' | 'failed' | 'verdict';
  label: string;
}

export function SideBySide({ groupId }: { groupId: string }) {
  const [members, setMembers] = useState<Member[] | null>(null);
  const [moments, setMoments] = useState<Moment[]>([]);
  const [failure, setFailure] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [t, setT] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [durations, setDurations] = useState<Record<string, number>>({});
  const last = useRef<number | null>(null);

  useEffect(() => {
    let live = true;
    fetchGroupRecordings(groupId)
      .then(async (g) => {
        if (!live) return;
        setMembers(g.members);
        const starts = g.members.flatMap((m) => m.parts.map((p) => Date.parse(p.startedAt)));
        if (starts.length) setT(Math.min(...starts));
        const lists = await Promise.all(
          g.members.map(async (m) => {
            const entries: TimelineEntry[] = await fetchSessionTimeline(m.sessionId).catch(
              () => [],
            );
            const fromTimeline: Moment[] = entries
              .filter(
                (e) =>
                  e.kind === 'step' ||
                  e.kind === 'status' ||
                  (e.kind === 'command' && (e.status ?? 0) >= 400),
              )
              .map((e) => ({
                at: Date.parse(e.at),
                role: m.role,
                kind: e.kind === 'step' ? 'step' : e.kind === 'status' ? 'verdict' : 'failed',
                label: `${e.name}${e.detail ? ` ${e.detail}` : ''}`,
              }));
            const fromBookmarks: Moment[] = m.bookmarks.map((b) => ({
              at: Date.parse(b.at),
              role: m.role,
              kind: 'bookmark',
              label: b.label,
            }));
            return [...fromTimeline, ...fromBookmarks];
          }),
        );
        if (live) setMoments(lists.flat().sort((a, b) => a.at - b.at));
      })
      .catch((err) => live && setFailure(err?.message ?? 'Could not load the recordings'));
    return () => {
      live = false;
    };
  }, [groupId]);

  const range = useMemo(() => {
    if (!members) return null;
    const parts = members.flatMap((m) => m.parts);
    if (!parts.length) return null;
    const start = Math.min(...parts.map((p) => Date.parse(p.startedAt)));
    const end = Math.max(
      ...parts.map((p) => Date.parse(p.startedAt) + (durations[p.artifactId] ?? 0) * 1000),
      ...members.map((m) => (m.endedAt ? Date.parse(m.endedAt) : start)),
    );
    return { start, end: Math.max(end, start + 1000) };
  }, [members, durations]);

  // The clock: advances while playing, stops at the end.
  useEffect(() => {
    if (!playing || !range) return;
    let frame = 0;
    const tick = (now: number) => {
      if (last.current !== null) {
        const next = t + (now - last.current);
        if (next >= range.end) {
          setT(range.end);
          setPlaying(false);
          last.current = null;
          return;
        }
        setT(next);
      }
      last.current = now;
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(frame);
      last.current = null;
    };
  }, [playing, range, t]);

  if (failure) return <FieldError>{failure}</FieldError>;
  if (!members) return <Skeleton height={20} />;
  if (!range) {
    return (
      <p style={{ margin: 0, color: 'var(--text-secondary)' }}>
        No member of this group was recorded.
      </p>
    );
  }
  const approximate = members.some((m) => m.parts.some((p) => p.approximate));
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: `repeat(auto-fit, minmax(${members.length > 2 ? 160 : 200}px, 1fr))`,
          gap: 12,
        }}
      >
        {members.map((m) => (
          <Tile
            key={m.sessionId}
            member={m}
            t={t}
            playing={playing}
            onDuration={(id, s) => setDurations((d) => (d[id] === s ? d : { ...d, [id]: s }))}
          />
        ))}
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <Btn variant="outline" size="sm" onClick={() => setPlaying((p) => !p)}>
          {playing ? 'Pause' : 'Play'}
        </Btn>
        <input
          type="range"
          min={range.start}
          max={range.end}
          step={100}
          value={t}
          aria-label="Position in the group's run"
          onChange={(e) => setT(Number(e.target.value))}
          style={{ flex: '1 1 200px' }}
        />
        <span className="tabnum" style={{ fontSize: 13 }}>
          {clock(t - range.start)} / {clock(range.end - range.start)}
        </span>
        <Btn
          variant="outline"
          size="sm"
          icon={<IconDownload size={16} />}
          onClick={() => {
            setError(null);
            downloadProofBundle({ groupId }).catch((err) =>
              setError(err?.message ?? 'Download failed'),
            );
          }}
        >
          Proof bundle
        </Btn>
      </div>
      {approximate && (
        <p style={{ margin: 0, color: 'var(--text-muted)', fontSize: 12 }}>
          A recording came from an older Node that does not say when it started: its alignment is
          approximate.
        </p>
      )}
      {error && <FieldError>{error}</FieldError>}
      {moments.length > 0 && (
        <section aria-label="Moments">
          <div style={{ fontWeight: 600, fontSize: 13, margin: '4px 0' }}>Moments</div>
          <ol
            style={{
              listStyle: 'none',
              margin: 0,
              padding: 0,
              display: 'flex',
              flexDirection: 'column',
              gap: 2,
            }}
          >
            {moments.map((m, i) => (
              <li key={i} style={{ display: 'flex', gap: 8, alignItems: 'baseline', fontSize: 13 }}>
                <button
                  type="button"
                  className="tabnum"
                  onClick={() => setT(m.at)}
                  style={{
                    background: 'none',
                    border: 0,
                    padding: 0,
                    cursor: 'pointer',
                    textDecoration: 'underline',
                    color: 'var(--text-primary)',
                  }}
                >
                  {clock(m.at - range.start)}
                </button>
                <span style={{ color: 'var(--text-secondary)' }}>{m.role}</span>
                <span
                  style={{
                    color: m.kind === 'failed' ? 'var(--state-error-text)' : 'var(--text-muted)',
                  }}
                >
                  {m.kind === 'failed'
                    ? 'Failed'
                    : m.kind === 'bookmark'
                      ? 'Bookmark'
                      : m.kind === 'verdict'
                        ? 'Verdict'
                        : 'Step'}
                </span>
                <span style={{ overflowWrap: 'anywhere' }}>{m.label}</span>
              </li>
            ))}
          </ol>
        </section>
      )}
    </div>
  );
}
