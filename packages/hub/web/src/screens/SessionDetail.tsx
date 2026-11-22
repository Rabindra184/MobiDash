import { ChevronLeft } from 'lucide-react';
// Session Detail — the hero screen.
// Layout: left = video + metadata + healing timeline; right = streaming command log + device logs tabs.

import { useState, useEffect, useRef, Fragment } from 'react';
import type { CSSProperties, ReactNode } from 'react';

import {
  StatusBadge,
  Status,
  StatusDot,
  STATE_COLOR,
  Btn,
  Input,
  Panel,
  Platform,
  LiveDot,
  Toggle,
  IconCopy,
  IconDownload,
  IconExternal,
  IconStop,
  IconPlay,
  IconPause,
  IconVideo,
  IconTerm,
} from '../primitives';
import type { StateTone } from '../primitives';
import {
  MOCK_COMMANDS,
  MOCK_DEVICE_LOGS,
  MOCK_HEALING,
  HEALING_TIERS,
  FEATURED_SESSION,
} from '../mockdata';
import type { Session, CommandLogEntry, DeviceLogEntry, Platform as PlatformType } from '../types';
import { formatDur, formatTime, relTime } from '../format';
import { useDashboardEvent, DashboardEvents } from '../realtime';
import { fetchSessionCommandLog, mediaUrl } from '../api';

interface SessionDetailScreenProps {
  session: Session;
  onBack: () => void;
  live: boolean;
}

type LogFilter = 'all' | 'ok' | 'error' | 'heal';
type RightTab = 'cmd' | 'device' | 'caps';

// Section label: sentence case, 12px/500 muted (no eyebrows).
const labelStyle: CSSProperties = {
  fontSize: 12,
  lineHeight: '16px',
  fontWeight: 500,
  color: 'var(--text-muted)',
};

// A flat inset well, used instead of a card inside a card.
const wellStyle: CSSProperties = {
  background: 'var(--surface-inset)',
  borderRadius: 6,
  padding: '8px 10px',
};

export const SessionDetailScreen = ({ session, onBack, live }: SessionDetailScreenProps) => {
  const s: Session = session || FEATURED_SESSION;
  const [logFilter, setLogFilter] = useState<LogFilter>('all');
  const [logQ, setLogQ] = useState<string>('');
  const [autoScroll, setAutoScroll] = useState<boolean>(true);
  const [rightTab, setRightTab] = useState<RightTab>('cmd');
  const [visibleCount, setVisibleCount] = useState<number>(MOCK_COMMANDS.length);
  const [liveCmds, setLiveCmds] = useState<CommandLogEntry[]>([]);
  const [historicalCmds, setHistoricalCmds] = useState<CommandLogEntry[] | null>(null);
  const logRef = useRef<HTMLDivElement | null>(null);

  // Fetch historical commands once per session (skip manual_ sessions; they aren't persisted).
  useEffect(() => {
    if (!s.id || s.id.startsWith('manual_')) {
      setHistoricalCmds(null);
      return;
    }
    let cancelled = false;
    fetchSessionCommandLog(s.id)
      .then((rows) => {
        if (!cancelled) setHistoricalCmds(rows);
      })
      .catch(() => {
        if (!cancelled) setHistoricalCmds(null);
      });
    return () => {
      cancelled = true;
    };
  }, [s.id]);

  // Live session_command subscription — only those for this session.
  const sessionId = s.id;
  useDashboardEvent<Record<string, any>>(DashboardEvents.SESSION_COMMAND, (payload) => {
    if (payload?.session_id && payload.session_id !== sessionId) return;
    setLiveCmds((prev) => {
      const entry: CommandLogEntry = {
        idx: prev.length,
        ts: new Date().toISOString().slice(11, 23),
        method: String(payload.method ?? 'POST'),
        path: String(payload.path ?? payload.url ?? ''),
        name: String(payload.command_name ?? payload.name ?? payload.command ?? '?'),
        status: Number(payload.status ?? 200),
        duration_ms: Number(payload.duration_ms ?? payload.duration ?? 0),
        arg: payload.arg ?? payload.selector ?? null,
        note: payload.note ?? null,
        kind: payload.is_error ? 'error' : payload.is_healed ? 'heal' : 'ok',
        tier: payload.tier ? String(payload.tier) : null,
      };
      return [...prev, entry].slice(-500);
    });
  });

  // If running on mock data, stream incrementally; otherwise show all.
  const streaming = s.status === 'running';
  const hasLive = liveCmds.length > 0;
  const hasHistorical = historicalCmds !== null && historicalCmds.length > 0;
  useEffect(() => {
    if (hasLive || hasHistorical) return;
    if (!streaming || !live) {
      setVisibleCount(MOCK_COMMANDS.length);
      return;
    }
    setVisibleCount(8);
    const t = setInterval(() => {
      setVisibleCount((c) => Math.min(MOCK_COMMANDS.length, c + 1));
    }, 1400);
    return () => clearInterval(t);
  }, [streaming, live, s.id, hasLive, hasHistorical]);

  useEffect(() => {
    if (autoScroll && logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [visibleCount, liveCmds.length, autoScroll]);

  // Priority: historical (from DB) + live (appended during running session) > mock.
  const sourceCmds: CommandLogEntry[] = hasHistorical
    ? [...(historicalCmds ?? []), ...liveCmds]
    : hasLive
      ? liveCmds
      : MOCK_COMMANDS.slice(0, visibleCount);
  const filteredCmds = sourceCmds.filter((c) => {
    if (logFilter === 'ok' && c.kind !== 'ok') return false;
    if (logFilter === 'error' && c.kind !== 'error') return false;
    if (logFilter === 'heal' && c.kind !== 'heal') return false;
    if (
      logQ &&
      !`${c.method} ${c.path} ${c.name} ${c.arg || ''}`.toLowerCase().includes(logQ.toLowerCase())
    )
      return false;
    return true;
  });

  return (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
      {/* Header */}
      <div
        style={{
          padding: '16px 24px',
          borderBottom: '1px solid var(--line)',
          display: 'flex',
          alignItems: 'center',
          gap: 16,
          flexWrap: 'wrap',
          background: 'var(--surface-canvas)',
        }}
      >
        <Btn
          variant="ghost"
          size="sm"
          onClick={onBack}
          title="Back to sessions list"
          icon={<ChevronLeft size={16} />}
        />
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
            <h1
              style={{
                margin: 0,
                fontSize: 24,
                lineHeight: '32px',
                fontWeight: 600,
                letterSpacing: '-0.96px',
                color: 'var(--text-primary)',
                minWidth: 0,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {s.title}
            </h1>
            <StatusBadge status={s.status} />
            {s.failure_category && <Status tone="error">{s.failure_category}</Status>}
          </div>
          <div
            style={{
              fontSize: 12,
              lineHeight: '16px',
              color: 'var(--text-muted)',
              marginTop: 4,
            }}
          >
            <span className="mono">sess_{s.id.slice(5, 17)}</span> · build{' '}
            <span className="mono">{s.build_name ?? '—'}</span> · started {relTime(s.started_at)} ·{' '}
            <span className="tabnum">{formatDur(s.duration_ms)}</span>
          </div>
        </div>

        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <Btn variant="secondary" size="sm" icon={<IconCopy size={16} />}>
            Copy session ID
          </Btn>
          <Btn variant="secondary" size="sm" icon={<IconDownload size={16} />}>
            Logs
          </Btn>
          <Btn variant="secondary" size="sm" icon={<IconExternal size={16} />}>
            Node
          </Btn>
          <Btn variant="danger" size="sm" icon={<IconStop size={16} />}>
            Terminate
          </Btn>
        </div>
      </div>

      <div
        className="session-detail-grid"
        style={{
          flex: 1,
          display: 'grid',
          gap: 0,
          minHeight: 0,
        }}
      >
        {/* LEFT: Video + meta + healing + device logs */}
        <div
          className="scroll"
          style={{
            overflow: 'auto',
            padding: 16,
            display: 'flex',
            flexDirection: 'column',
            gap: 16,
            background: 'var(--surface-canvas)',
          }}
        >
          {/* Video */}
          <VideoPanel session={s} live={live} />

          {/* Metadata grid */}
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))',
              gap: 16,
            }}
          >
            <MetadataPanel session={s} />
            <CapabilitiesPanel session={s} />
          </div>

          {/* AI failure analysis */}
          {s.status === 'failed' && <AIAnalysisPanel session={s} />}

          {/* Healing timeline */}
          {s.healing_count > 0 && <HealingTimeline />}
        </div>

        {/* RIGHT: tabs — command log / device log / capabilities */}
        <div
          style={{
            borderLeft: '1px solid var(--line)',
            display: 'flex',
            flexDirection: 'column',
            minHeight: 0,
            background: 'var(--surface-raised)',
          }}
        >
          {/* Tab strip */}
          <div
            role="tablist"
            aria-label="Session logs"
            style={{
              borderBottom: '1px solid var(--line)',
              display: 'flex',
              padding: '0 12px',
              alignItems: 'stretch',
              gap: 4,
            }}
          >
            {(
              [
                ['cmd', 'Command log', hasLive ? liveCmds.length : MOCK_COMMANDS.length],
                ['device', 'Device log', MOCK_DEVICE_LOGS.length],
              ] as Array<[RightTab, string, number]>
            ).map(([k, l, n]) => {
              const active = rightTab === k;
              return (
                <button
                  key={k}
                  role="tab"
                  aria-selected={active}
                  onClick={() => setRightTab(k)}
                  style={{
                    padding: '10px 8px',
                    fontSize: 14,
                    lineHeight: '20px',
                    fontWeight: 500,
                    color: active ? 'var(--text-primary)' : 'var(--text-muted)',
                    borderBottom: `2px solid ${active ? 'var(--text-primary)' : 'transparent'}`,
                    marginBottom: -1,
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    transition: 'color 0.15s ease-out',
                  }}
                >
                  {l}
                  <span
                    className="tabnum"
                    style={{ fontSize: 12, fontWeight: 400, color: 'var(--text-muted)' }}
                  >
                    {n}
                  </span>
                </button>
              );
            })}
            <div style={{ flex: 1 }} />
            {streaming && live && (
              <span style={{ display: 'inline-flex', alignItems: 'center' }}>
                <LiveDot />
              </span>
            )}
          </div>

          {rightTab === 'cmd' && (
            <Fragment>
              {/* Log filter bar */}
              <div
                style={{
                  padding: '8px 12px',
                  borderBottom: '1px solid var(--line)',
                  display: 'flex',
                  gap: 4,
                  alignItems: 'center',
                  flexWrap: 'wrap',
                }}
              >
                <Input
                  placeholder="Filter commands"
                  icon={<IconTerm size={16} />}
                  value={logQ}
                  onChange={(e) => setLogQ(e.target.value)}
                  style={{ flex: 1, minWidth: 140, marginRight: 4 }}
                />
                <LogFilterBtn
                  active={logFilter === 'all'}
                  onClick={() => setLogFilter('all')}
                  count={sourceCmds.length}
                >
                  All
                </LogFilterBtn>
                <LogFilterBtn
                  active={logFilter === 'ok'}
                  onClick={() => setLogFilter('ok')}
                  color={STATE_COLOR.ok}
                  count={sourceCmds.filter((c) => c.kind === 'ok').length}
                >
                  OK
                </LogFilterBtn>
                <LogFilterBtn
                  active={logFilter === 'error'}
                  onClick={() => setLogFilter('error')}
                  color={STATE_COLOR.error}
                  count={sourceCmds.filter((c) => c.kind === 'error').length}
                >
                  Error
                </LogFilterBtn>
                <LogFilterBtn
                  active={logFilter === 'heal'}
                  onClick={() => setLogFilter('heal')}
                  color={STATE_COLOR.held}
                  count={sourceCmds.filter((c) => c.kind === 'heal').length}
                >
                  Healed
                </LogFilterBtn>
              </div>

              {/* Log list */}
              <div
                ref={logRef}
                className="scroll"
                onWheel={() => setAutoScroll(false)}
                style={{ flex: 1, overflow: 'auto', position: 'relative' }}
              >
                {filteredCmds.map((c, i) => (
                  <CommandRow key={`${c.idx}-${i}`} c={c} />
                ))}
                {!hasLive && streaming && live && visibleCount < MOCK_COMMANDS.length && (
                  <StreamingIndicator />
                )}
              </div>

              {/* Footer */}
              <div
                style={{
                  padding: '8px 12px',
                  borderTop: '1px solid var(--line)',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 12,
                  fontSize: 12,
                  lineHeight: '16px',
                  color: 'var(--text-muted)',
                }}
              >
                <Toggle checked={autoScroll} onChange={setAutoScroll} label="Auto-scroll" />
                <span style={{ marginLeft: 'auto' }} className="tabnum">
                  {hasLive
                    ? `${filteredCmds.length} shown · ${liveCmds.length} live`
                    : `${filteredCmds.length} shown · ${visibleCount} loaded · ${MOCK_COMMANDS.length} total`}
                </span>
              </div>
            </Fragment>
          )}

          {rightTab === 'device' && (
            <div className="scroll" style={{ flex: 1, overflow: 'auto' }}>
              {MOCK_DEVICE_LOGS.map((l, i) => (
                <DeviceLogRow key={i} l={l} />
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

// ====== VIDEO PANEL ======
interface VideoPanelProps {
  session: Session;
  live: boolean;
}

const LiveMjpegFrame = ({ udid }: { udid: string }) => {
  const [errored, setErrored] = useState(false);
  // A cookie session sends its cookie; only key sign-in puts the key in the URL.
  const src = mediaUrl(`/control/${encodeURIComponent(udid)}/stream`);
  if (errored) {
    return (
      <div style={{ textAlign: 'center', padding: 20, maxWidth: 360 }}>
        <div style={{ fontSize: 14, fontWeight: 500, color: 'var(--text-primary)' }}>
          Stream unavailable
        </div>
        <div style={{ fontSize: 12, lineHeight: '16px', color: 'var(--text-muted)', marginTop: 4 }}>
          Device <span className="mono">{udid}</span> may not be attached, or the Node is offline.
        </div>
      </div>
    );
  }
  return (
    <img
      src={src}
      alt={`Live stream for ${udid}`}
      onError={() => setErrored(true)}
      style={{ maxWidth: '100%', maxHeight: '60vh', objectFit: 'contain', borderRadius: 8 }}
    />
  );
};

const VideoPanel = ({ session, live }: VideoPanelProps) => {
  const isRunning = session.status === 'running' && live;
  const [playing, setPlaying] = useState<boolean>(isRunning);
  const [t, setT] = useState<number>(
    isRunning ? session.duration_ms : Math.floor(session.duration_ms * 0.83),
  );

  useEffect(() => {
    if (!playing) return;
    const h = setInterval(() => setT((tt) => Math.min(session.duration_ms, tt + 1000)), 1000);
    return () => clearInterval(h);
  }, [playing, session.duration_ms]);

  const hudLabel: CSSProperties = { color: 'var(--text-muted)' };

  return (
    <section
      style={{
        background: 'var(--surface-raised)',
        border: '1px solid var(--line)',
        borderRadius: 12,
        overflow: 'hidden',
        // The left column is a scrolling flex column; without this the panel shrinks and crops the device.
        flex: 'none',
      }}
    >
      <div
        style={{
          padding: '12px 16px',
          borderBottom: '1px solid var(--line)',
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          flexWrap: 'wrap',
        }}
      >
        <IconVideo size={16} style={{ color: 'var(--text-muted)' }} />
        <h2
          style={{
            margin: 0,
            fontSize: 16,
            lineHeight: '24px',
            fontWeight: 600,
            letterSpacing: '-0.32px',
            color: 'var(--text-primary)',
          }}
        >
          MJPEG stream
        </h2>
        <span style={{ fontSize: 12, lineHeight: '16px', color: 'var(--text-muted)' }}>
          {session.device_name} · <span className="mono">{session.node_host ?? '—'}</span>
        </span>
        {isRunning && <LiveDot />}
        <div style={{ marginLeft: 'auto', display: 'flex', gap: 4 }}>
          <Btn
            variant="ghost"
            size="sm"
            title="Download last frame"
            icon={<IconDownload size={16} />}
          />
          <Btn
            variant="ghost"
            size="sm"
            title="Open stream in new tab"
            icon={<IconExternal size={16} />}
          />
        </div>
      </div>

      {/* Readouts sit above the frame so they never cover the device screen. */}
      <div
        className="tabnum"
        style={{
          padding: '12px 16px 0',
          fontSize: 12,
          lineHeight: '16px',
          color: 'var(--text-secondary)',
          display: 'flex',
          gap: 12,
          flexWrap: 'wrap',
        }}
      >
        <span>
          <span style={hudLabel}>FPS</span> 30
        </span>
        <span>
          <span style={hudLabel}>Resolution</span> 1290×2796
        </span>
        <span>
          <span style={hudLabel}>Latency</span> 42ms
        </span>
        <span style={{ marginLeft: 'auto' }}>
          {formatTime(t)} / {formatTime(session.duration_ms)}
        </span>
      </div>

      {/* Video frame — live MJPEG for running sessions, mock otherwise. The frame grows to
          the device's own aspect ratio instead of cropping it. */}
      <div style={{ padding: 12 }}>
        <div
          style={{
            minHeight: 320,
            padding: 16,
            background: 'var(--surface-inset)',
            borderRadius: 12,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          {isRunning && session.device_id ? (
            <LiveMjpegFrame udid={session.device_id} />
          ) : (
            <MockPhoneFrame os={session.device_platform} failed={session.status === 'failed'} />
          )}
        </div>
      </div>

      {/* Controls */}
      <div
        style={{
          padding: '8px 16px 12px',
          display: 'flex',
          alignItems: 'center',
          gap: 12,
        }}
      >
        <Btn
          variant="secondary"
          size="sm"
          onClick={() => setPlaying(!playing)}
          title={playing ? 'Pause' : 'Play'}
          icon={playing ? <IconPause size={16} /> : <IconPlay size={16} />}
        />
        <div
          style={{
            flex: 1,
            height: 6,
            background: 'var(--surface-inset)',
            borderRadius: 3,
            position: 'relative',
          }}
        >
          <div
            style={{
              width: `${(t / session.duration_ms) * 100}%`,
              height: '100%',
              borderRadius: 3,
              background: 'var(--text-primary)',
            }}
          />
          {/* Markers for healing events & failure */}
          <EventMarker pct={78} color={STATE_COLOR.held} label="Healed" />
          {session.status === 'failed' && (
            <EventMarker pct={90} color={STATE_COLOR.error} label="Failed" />
          )}
        </div>
        <span
          className="tabnum"
          style={{ fontSize: 12, color: 'var(--text-muted)', minWidth: 64, textAlign: 'right' }}
        >
          {formatTime(t)}
        </span>
        <div style={{ display: 'flex', gap: 2 }}>
          {['0.5x', '1x', '2x'].map((sp) => {
            const on = sp === '1x';
            return (
              <button
                key={sp}
                aria-pressed={on}
                className="tabnum"
                style={{
                  height: 24,
                  padding: '0 6px',
                  fontSize: 12,
                  fontWeight: 500,
                  color: on ? 'var(--text-primary)' : 'var(--text-muted)',
                  background: on ? 'var(--surface-inset)' : 'transparent',
                  borderRadius: 6,
                }}
              >
                {sp}
              </button>
            );
          })}
        </div>
      </div>
    </section>
  );
};

interface EventMarkerProps {
  pct: number;
  color: string;
  label: string;
}

const EventMarker = ({ pct, color, label }: EventMarkerProps) => (
  <div
    style={{
      position: 'absolute',
      top: -3,
      bottom: -3,
      left: `${pct}%`,
      width: 2,
      borderRadius: 1,
      background: color,
    }}
    title={label}
  />
);

// Fake phone rendering of a checkout screen w/ highlighted failing button.
// A miniature illustration: its type is scaled down with the phone, not dashboard text.
interface MockPhoneFrameProps {
  os: PlatformType;
  failed: boolean;
}

const MockPhoneFrame = ({ os, failed }: MockPhoneFrameProps) => {
  const rounded = os === 'ios' ? 32 : 20;
  return (
    <div
      style={{
        width: 182,
        aspectRatio: '9/19.5',
        borderRadius: rounded,
        background: 'var(--surface-raised)',
        border: '1px solid var(--line-strong)',
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
        position: 'relative',
      }}
    >
      {/* Status bar */}
      <div
        style={{
          height: 18,
          padding: '0 12px',
          display: 'flex',
          alignItems: 'center',
          fontSize: 9,
          color: 'var(--text-primary)',
          justifyContent: 'space-between',
        }}
      >
        <span>12:14</span>
        <span style={{ display: 'flex', gap: 3, alignItems: 'center' }}>
          <span
            style={{ width: 8, height: 5, border: '1px solid currentColor', borderRadius: 1 }}
          />
        </span>
      </div>

      {/* App content — checkout */}
      <div
        style={{
          padding: '10px 12px',
          flex: 1,
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
          fontSize: 8,
        }}
      >
        <div style={{ fontSize: 10, fontWeight: 600, color: 'var(--text-primary)' }}>Checkout</div>
        <div style={{ fontSize: 7, color: 'var(--text-muted)' }}>Shipping · Payment · Review</div>

        <div
          style={{
            padding: 6,
            borderRadius: 4,
            background: 'var(--surface-inset)',
            display: 'flex',
            flexDirection: 'column',
            gap: 3,
          }}
        >
          <div style={{ color: 'var(--text-secondary)' }}>1 Infinite Loop</div>
          <div style={{ color: 'var(--text-muted)' }}>Cupertino, CA 95014</div>
        </div>

        <div
          style={{
            padding: '4px 6px',
            background: 'var(--surface-inset)',
            borderRadius: 3,
            color: 'var(--text-secondary)',
            display: 'flex',
            justifyContent: 'space-between',
          }}
        >
          <span>Total</span>
          <span>£49.99</span>
        </div>

        <div style={{ flex: 1 }} />

        {/* The failing button — Apple Pay */}
        <div
          style={{
            padding: '6px 8px',
            background: 'var(--surface-inset)',
            borderRadius: 4,
            textAlign: 'center',
            color: failed ? 'var(--text-primary)' : 'var(--text-secondary)',
            position: 'relative',
            border: `1px solid ${failed ? STATE_COLOR.error : 'var(--line)'}`,
          }}
        >
          Pay with Apple Pay
          {failed && (
            <div
              style={{
                position: 'absolute',
                top: -16,
                left: 0,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                fontSize: 8,
                color: 'var(--text-primary)',
                whiteSpace: 'nowrap',
              }}
            >
              <StatusDot color={STATE_COLOR.error} size={6} />
              Element not found
            </div>
          )}
        </div>
        <div style={{ padding: 4, textAlign: 'center', fontSize: 7, color: 'var(--text-muted)' }}>
          Cancel
        </div>
      </div>
      {/* Home indicator */}
      {os === 'ios' && (
        <div
          style={{
            position: 'absolute',
            bottom: 4,
            left: '50%',
            transform: 'translateX(-50%)',
            width: 60,
            height: 2,
            background: 'var(--text-faint)',
            borderRadius: 999,
          }}
        />
      )}
    </div>
  );
};

// ====== META PANELS ======
interface MetadataPanelProps {
  session: Session;
}

const MetadataPanel = ({ session }: MetadataPanelProps) => (
  <Panel title="Metadata">
    <div
      style={{
        display: 'grid',
        gridTemplateColumns: '88px 1fr',
        rowGap: 6,
        columnGap: 12,
        fontSize: 14,
        lineHeight: '20px',
      }}
    >
      <Meta k="Device">
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <Platform os={session.device_platform} size={14} />
          {session.device_name} · {session.device_version}
        </div>
      </Meta>
      <Meta k="Node" v={<span className="mono">{session.node_host ?? '—'}</span>} />
      <Meta k="Build" v={<span className="mono">{session.build_name ?? '—'}</span>} />
      <Meta k="Author" v={session.author ? `@${session.author}` : '—'} />
      <Meta
        k="Commands"
        v={
          <span className="tabnum">
            {`${session.commands_count ?? 0} (${session.commands_failed ?? 0} failed)`}
          </span>
        }
      />
      <Meta k="Healing">
        {session.healing_count > 0 ? (
          <Status tone="held">{session.healing_count} attempts · tier 5 resolved</Status>
        ) : (
          <span style={{ color: 'var(--text-muted)' }}>None</span>
        )}
      </Meta>
    </div>
  </Panel>
);

interface MetaProps {
  k: string;
  v?: ReactNode;
  children?: ReactNode;
}

const Meta = ({ k, v, children }: MetaProps) => (
  <Fragment>
    <span style={{ color: 'var(--text-muted)' }}>{k}</span>
    <span
      style={{
        color: 'var(--text-primary)',
        minWidth: 0,
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      }}
    >
      {children || v}
    </span>
  </Fragment>
);

interface CapabilitiesPanelProps {
  session: Session;
}

const CapabilitiesPanel = ({ session }: CapabilitiesPanelProps) => {
  const caps = session.capabilities as Record<string, unknown>;
  const capStr = (k: string): string => {
    const v = caps?.[k];
    return v == null ? '' : String(v);
  };
  // Keys muted, values in ink: no syntax colors, color is kept for state.
  const key = (k: string) => <span style={{ color: 'var(--text-muted)' }}>"{k}"</span>;
  const val = (k: string) => <span style={{ color: 'var(--text-primary)' }}>"{capStr(k)}"</span>;
  return (
    <Panel
      title="Capabilities"
      right={<span style={labelStyle}>JSON</span>}
      style={{ overflow: 'hidden' }}
    >
      <pre
        className="mono"
        style={{
          ...wellStyle,
          margin: 0,
          fontSize: 12,
          lineHeight: '18px',
          color: 'var(--text-secondary)',
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-all',
        }}
      >
        {`{
  `}
        {key('platformName')}
        {`: `}
        {val('platformName')}
        {`,
  `}
        {key('deviceName')}
        {`: `}
        {val('deviceName')}
        {`,
  `}
        {key('platformVersion')}
        {`: `}
        {val('platformVersion')}
        {`,
  `}
        {key('automationName')}
        {`: `}
        {val('automationName')}
        {`,
  `}
        {key('app')}
        {`: `}
        {val('app')}
        {`,
  `}
        {key('newCommandTimeout')}
        {`: `}
        <span style={{ color: 'var(--text-primary)' }}>120</span>
        {`
}`}
      </pre>
    </Panel>
  );
};

// ====== AI ANALYSIS ======
interface AIAnalysisPanelProps {
  session: Session;
}

const AIAnalysisPanel = ({ session }: AIAnalysisPanelProps) => (
  <Panel
    title="AI failure analysis"
    subtitle={
      <span className="tabnum">
        <span className="mono">claude · sonnet 4.5</span> · generated 2.1s · 1,847 tok
      </span>
    }
  >
    <p
      style={{
        ...wellStyle,
        padding: '12px 14px',
        margin: 0,
        fontSize: 14,
        lineHeight: '22px',
        color: 'var(--text-secondary)',
      }}
    >
      {session.ai_analysis ?? '—'}
    </p>
    <div style={{ display: 'flex', gap: 8, marginTop: 12, flexWrap: 'wrap' }}>
      <Btn variant="secondary" size="sm" icon={<IconCopy size={16} />}>
        Copy
      </Btn>
      <Btn variant="secondary" size="sm" icon={<IconExternal size={16} />}>
        Open related
      </Btn>
      <Btn variant="ghost" size="sm">
        Not helpful
      </Btn>
    </div>
  </Panel>
);

// ====== HEALING TIMELINE ======
export const HealingTimeline = () => {
  const tiers = HEALING_TIERS;
  const events = MOCK_HEALING;
  const total = events.reduce((s, e) => s + e.duration_ms, 0);

  return (
    <Panel
      title="Self-healing timeline"
      subtitle={<span className="tabnum">5 tiers · resolved tier 5 · {formatDur(total)}</span>}
    >
      <div style={{ ...labelStyle, marginBottom: 6 }}>Original selector</div>
      <div
        className="mono"
        style={{
          ...wellStyle,
          fontSize: 12,
          lineHeight: '16px',
          color: 'var(--text-primary)',
          overflow: 'auto',
          whiteSpace: 'nowrap',
          marginBottom: 16,
        }}
      >
        //XCUIElementTypeButton[@name="Pay with Apple Pay"]
      </div>

      {/* Tier track */}
      <div style={{ display: 'flex', gap: 4, marginBottom: 16, flexWrap: 'wrap' }}>
        {tiers.map((t) => {
          const ev = events.find((e) => e.tier === t.tier);
          const resolved = ev?.status === 'success';
          return (
            <div
              key={t.tier}
              style={{
                ...wellStyle,
                flex: ev ? ev.duration_ms : 1,
                minWidth: 96,
                display: 'flex',
                flexDirection: 'column',
                gap: 2,
              }}
            >
              <div
                style={{
                  fontSize: 12,
                  lineHeight: '16px',
                  fontWeight: 500,
                  color: ev ? 'var(--text-primary)' : 'var(--text-muted)',
                }}
              >
                <span className="tabnum" style={{ color: 'var(--text-muted)', marginRight: 6 }}>
                  {t.tier}
                </span>
                {t.name}
              </div>
              {ev ? (
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <Status tone={resolved ? 'ok' : 'error'} size="sm">
                    {resolved ? 'Resolved' : 'Failed'}
                  </Status>
                  <span
                    className="tabnum"
                    style={{ fontSize: 12, lineHeight: '16px', color: 'var(--text-muted)' }}
                  >
                    {(ev.duration_ms / 1000).toFixed(1)}s
                  </span>
                </div>
              ) : (
                <div style={{ fontSize: 12, lineHeight: '16px', color: 'var(--text-faint)' }}>
                  {t.desc}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* Detail list */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 0 }}>
        {events.map((e, i) => {
          const t = tiers.find((tt) => tt.tier === e.tier);
          const tierName = t?.name ?? `Tier ${e.tier}`;
          return (
            <div
              key={i}
              style={{
                display: 'flex',
                gap: 12,
                padding: '10px 0',
                borderTop: i === 0 ? 'none' : '1px solid var(--line)',
                alignItems: 'flex-start',
              }}
            >
              <span
                className="tabnum"
                style={{
                  flex: 'none',
                  width: 48,
                  fontSize: 12,
                  lineHeight: '20px',
                  color: 'var(--text-muted)',
                }}
              >
                Tier {e.tier}
              </span>
              <div style={{ flex: 1, minWidth: 0, fontSize: 14, lineHeight: '20px' }}>
                <div>
                  <span style={{ color: 'var(--text-primary)', fontWeight: 500 }}>{tierName}</span>
                  <span
                    className="tabnum"
                    style={{ color: 'var(--text-muted)', marginLeft: 8, fontSize: 12 }}
                  >
                    +{formatTime(e.at_ms)} · {(e.duration_ms / 1000).toFixed(1)}s
                  </span>
                </div>
                <div
                  style={{
                    color: 'var(--text-secondary)',
                    fontSize: 12,
                    lineHeight: '16px',
                    marginTop: 2,
                  }}
                >
                  {e.summary}
                </div>
                {e.resolved_selector && (
                  <div
                    className="mono"
                    style={{
                      ...wellStyle,
                      padding: '4px 8px',
                      marginTop: 6,
                      fontSize: 12,
                      lineHeight: '16px',
                      color: 'var(--text-primary)',
                      overflow: 'auto',
                    }}
                  >
                    {e.resolved_selector}
                  </div>
                )}
              </div>
              <StatusBadge status={e.status === 'success' ? 'success' : 'failed'} size="sm" />
            </div>
          );
        })}
      </div>
    </Panel>
  );
};

// ====== COMMAND ROW ======
interface CommandRowProps {
  c: CommandLogEntry;
}

const KIND_TONE: Record<CommandLogEntry['kind'], StateTone> = {
  ok: 'ok',
  error: 'error',
  heal: 'held',
};

const CommandRow = ({ c }: CommandRowProps) => {
  // The HTTP status gets its own dot so color always sits beside a word.
  const statusTone: StateTone = c.status === 200 ? 'ok' : c.status >= 500 ? 'error' : 'warn';
  const strong = c.kind !== 'ok';

  return (
    <div
      className="mono"
      style={{
        padding: '6px 12px',
        borderBottom: '1px solid var(--line)',
        fontSize: 12,
        lineHeight: '18px',
      }}
    >
      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        <span style={{ color: 'var(--text-muted)' }} className="tabnum">
          {c.ts}
        </span>
        <span
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            minWidth: 52,
            color: 'var(--text-secondary)',
            fontWeight: 500,
          }}
        >
          <StatusDot color={STATE_COLOR[KIND_TONE[c.kind]]} />
          {c.kind === 'heal' ? `T${c.tier}` : c.method}
        </span>
        <span
          style={{
            color: strong ? 'var(--text-primary)' : 'var(--text-secondary)',
            flex: 1,
            minWidth: 0,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          {c.kind === 'heal' ? c.name : c.path || c.name}
        </span>
        <span
          className="tabnum"
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 4,
            color: 'var(--text-secondary)',
          }}
        >
          {statusTone !== 'ok' && <StatusDot color={STATE_COLOR[statusTone]} size={6} />}
          {c.status}
        </span>
        <span
          style={{ color: 'var(--text-muted)', minWidth: 44, textAlign: 'right' }}
          className="tabnum"
        >
          {c.duration_ms < 1000 ? `${c.duration_ms}ms` : `${(c.duration_ms / 1000).toFixed(1)}s`}
        </span>
      </div>
      {(c.arg || c.note) && (
        <div
          style={{
            marginLeft: 0,
            paddingLeft: 0,
            color: 'var(--text-muted)',
            marginTop: 2,
            overflowWrap: 'anywhere',
          }}
        >
          {c.arg && <span style={{ color: 'var(--text-secondary)' }}>{c.arg}</span>}
          {c.note && (
            <span
              style={{ color: c.kind === 'error' ? 'var(--text-primary)' : 'var(--text-muted)' }}
            >
              {' '}
              · {c.note}
            </span>
          )}
        </div>
      )}
    </div>
  );
};

interface LogFilterBtnProps {
  active: boolean;
  color?: string;
  count: number;
  children: ReactNode;
  onClick: () => void;
}

const LogFilterBtn = ({ active, color, count, children, onClick }: LogFilterBtnProps) => (
  <button
    onClick={onClick}
    aria-pressed={active}
    style={{
      height: 32,
      padding: '0 8px',
      fontSize: 12,
      lineHeight: '16px',
      fontWeight: 500,
      borderRadius: 6,
      background: active ? 'var(--surface-inset)' : 'transparent',
      color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
      border: `1px solid ${active ? 'var(--line-strong)' : 'transparent'}`,
      display: 'inline-flex',
      alignItems: 'center',
      gap: 6,
      transition: 'background-color 0.15s ease-out, border-color 0.15s ease-out',
    }}
  >
    {color && <StatusDot color={color} />}
    {children}
    <span style={{ color: 'var(--text-muted)', fontWeight: 400 }} className="tabnum">
      {count}
    </span>
  </button>
);

const StreamingIndicator = () => (
  <div style={{ padding: '10px 12px' }}>
    <Status tone="busy" size="sm">
      Streaming
    </Status>
  </div>
);

interface DeviceLogRowProps {
  l: DeviceLogEntry;
}

const LEVEL_TONE: Record<DeviceLogEntry['lvl'], StateTone> = {
  E: 'error',
  W: 'warn',
  D: 'off',
  I: 'busy',
};

const DeviceLogRow = ({ l }: DeviceLogRowProps) => (
  <div
    className="mono"
    style={{
      padding: '4px 12px',
      borderBottom: '1px solid var(--line)',
      fontSize: 12,
      lineHeight: '18px',
      display: 'flex',
      gap: 8,
      alignItems: 'baseline',
    }}
  >
    <span className="tabnum" style={{ color: 'var(--text-muted)' }}>
      {l.ts}
    </span>
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 4,
        alignSelf: 'center',
        color: 'var(--text-secondary)',
        fontWeight: 500,
        width: 20,
        flex: 'none',
      }}
    >
      <StatusDot color={STATE_COLOR[LEVEL_TONE[l.lvl]]} size={6} />
      {l.lvl}
    </span>
    <span style={{ color: 'var(--text-secondary)', minWidth: 96 }}>{l.tag}</span>
    <span style={{ color: 'var(--text-primary)', flex: 1, minWidth: 0 }}>{l.msg}</span>
  </div>
);
