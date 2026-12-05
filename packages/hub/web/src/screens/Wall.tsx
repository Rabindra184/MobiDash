// Presentation mode (docs/spec/design-system.md, "Presentation mode"): a wall view for lab
// screens. No sidebar or top bar; every device of the organisation as a large tile with its state
// dot and word, and, when switched on, its live screen. Opened at `#/wall` so a lab TV can keep it
// as a bookmark; Escape or Exit leaves it.

import { useEffect, useMemo, useRef, useState } from 'react';
import { Btn, Status, Toggle, EmptyState, IconDevices, LoadError, Platform } from '../primitives';
import type { StateTone } from '../primitives';
import { deviceCan, fetchFarmDevices, openScreen, useResource } from '../api';
import type { FarmDevice } from '../api';
import { decodeScreen, decoderSupported, liveVideoUnavailableHere } from '../screenStream';
import { reconnectDelayMs, STREAM_STABLE_MS } from '../reconnect';
import { connectionState, deviceState } from './RemoteControl';
import { useMe } from '../LoginGate';

/** The connection the wall shows: a dropped Node makes every device unreachable at once. */
const connectionOf = (d: FarmDevice) => (d.nodeOnline ? d.connectionState : 'DISCONNECTED');

const streamable = (d: FarmDevice) =>
  connectionOf(d) === 'CONNECTED' &&
  (d.platform === 'android' || d.platform === 'ios') &&
  deviceCan(d, 'stream.open', true) &&
  d.state !== 'DISCOVERED';

/** What the summary counts a device as: unreachable first, then its lifecycle. */
const bucketOf = (d: FarmDevice): { key: string; tone: StateTone; label: string } => {
  if (connectionOf(d) !== 'CONNECTED') return { key: 'offline', tone: 'off', label: 'Offline' };
  const st = deviceState(d.state);
  if (st.tone === 'ok') return { key: 'available', tone: 'ok', label: 'Available' };
  if (st.tone === 'busy') return { key: 'busy', tone: 'busy', label: 'In use' };
  if (st.tone === 'held') return { key: 'held', tone: 'held', label: 'Reserved' };
  if (st.tone === 'warn') return { key: 'warn', tone: 'warn', label: 'Maintenance' };
  if (st.tone === 'error') return { key: 'error', tone: 'error', label: 'Quarantined' };
  return { key: 'offline', tone: 'off', label: 'Offline' };
};

const BUCKETS: { key: string; tone: StateTone; label: string }[] = [
  { key: 'available', tone: 'ok', label: 'Available' },
  { key: 'busy', tone: 'busy', label: 'In use' },
  { key: 'held', tone: 'held', label: 'Reserved' },
  { key: 'warn', tone: 'warn', label: 'Maintenance' },
  { key: 'error', tone: 'error', label: 'Quarantined' },
  { key: 'offline', tone: 'off', label: 'Offline' },
];

const LIVE_KEY = 'xenon.wall.live';

export function WallScreen({ onExit }: { onExit: () => void }) {
  const { me } = useMe();
  const { data: devices, loading, error } = useResource(fetchFarmDevices);
  // Each live tile opens a stream, which makes its Node start capturing that device: off unless
  // asked for, and remembered per browser so a lab TV keeps its choice.
  const [live, setLive] = useState<boolean>(() => {
    try {
      return localStorage.getItem(LIVE_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [now, setNow] = useState(() => new Date());

  useEffect(() => {
    try {
      localStorage.setItem(LIVE_KEY, live ? '1' : '0');
    } catch {
      /* private window: the choice lasts this visit */
    }
  }, [live]);
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 30_000);
    return () => clearInterval(t);
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Escape belongs to an open dialog or menu first; the wall has none.
      if (e.key === 'Escape') onExit();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onExit]);

  // Stable order, by name: tiles must not move around on a wall someone is reading from afar.
  const sorted = useMemo(
    () => [...devices].sort((a, b) => (a.name ?? a.udid).localeCompare(b.name ?? b.udid)),
    [devices],
  );
  const counts = useMemo(() => {
    const c: Record<string, number> = {};
    for (const d of devices) c[bucketOf(d).key] = (c[bucketOf(d).key] ?? 0) + 1;
    return c;
  }, [devices]);
  const canDecode = decoderSupported();

  return (
    <div className="h-screen flex flex-col bg-canvas text-ink">
      <header className="flex flex-wrap items-center gap-x-8 gap-y-3 px-6 py-4 border-b border-line">
        <div className="min-w-0">
          <h1 className="m-0 text-[24px] leading-8 font-semibold tracking-[-0.96px] truncate">
            {me.organization?.name ?? 'Lab'}
          </h1>
          <div className="text-xs leading-4 text-text-muted tabnum">
            {devices.length} {devices.length === 1 ? 'device' : 'devices'} ·{' '}
            {now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
          </div>
        </div>
        <ul
          aria-label="Devices by state"
          className="flex flex-wrap gap-x-6 gap-y-2 m-0 p-0 list-none"
        >
          {BUCKETS.filter((b) => b.key === 'available' || (counts[b.key] ?? 0) > 0).map((b) => (
            <li key={b.key} className="flex items-baseline gap-2">
              <span className="text-[24px] leading-8 font-semibold tracking-[-0.96px] tabnum">
                {counts[b.key] ?? 0}
              </span>
              <Status tone={b.tone}>{b.label}</Status>
            </li>
          ))}
        </ul>
        <div className="ml-auto flex items-center gap-4">
          <Toggle
            checked={live && canDecode}
            onChange={setLive}
            disabled={!canDecode}
            label="Live screens"
            title={
              canDecode
                ? 'Shows every reachable device’s screen; each one starts a stream on its Node'
                : (liveVideoUnavailableHere() ?? undefined)
            }
          />
          <Btn variant="secondary" onClick={onExit} title="Leave the wall view (Escape)">
            Exit
          </Btn>
        </div>
      </header>

      <main className="flex-1 min-h-0 overflow-y-auto p-6">
        {/* A failed poll keeps the last tiles on the wall, with the error above them. */}
        {error && (
          <div className="mb-4">
            <LoadError error={error} />
          </div>
        )}
        {error && devices.length === 0 ? null : !loading && devices.length === 0 ? (
          <EmptyState
            icon={IconDevices}
            title="No devices yet"
            note="Start a Node agent and connect a phone; it appears here."
          />
        ) : (
          // Tiles grow to fill the screen: few devices get large tiles, read from across a room.
          <ul
            className="m-0 p-0 list-none grid gap-6"
            style={{
              gridTemplateColumns: 'repeat(auto-fit, minmax(clamp(180px, 14vw, 320px), 1fr))',
            }}
          >
            {sorted.map((d) => (
              <WallTile key={d.id} device={d} live={live && canDecode && streamable(d)} />
            ))}
          </ul>
        )}
      </main>
    </div>
  );
}

function WallTile({ device, live }: { device: FarmDevice; live: boolean }) {
  // One status per tile: an unreachable device's connection, else its lifecycle state.
  const conn = connectionOf(device);
  const status = conn === 'CONNECTED' ? deviceState(device.state) : connectionState(conn);
  const os = device.platform === 'ios' ? 'ios' : device.platform === 'android' ? 'android' : null;
  return (
    <li className="min-w-0">
      {/* As wide as the column, but never taller than the screen below the header. */}
      <div
        className="mx-auto flex flex-col gap-2"
        style={{ width: 'min(100%, calc((100vh - 240px) * 9 / 19.5))' }}
      >
        <div
          className="bg-inset border border-line rounded-card overflow-hidden grid place-items-center text-text-faint"
          style={{ aspectRatio: '9 / 19.5' }}
        >
          {live ? (
            <LiveScreen udid={device.udid} name={device.name ?? device.udid} />
          ) : os ? (
            <Platform os={os} size={40} />
          ) : null}
        </div>
        <div className="min-w-0">
          <div className="text-[clamp(16px,1.25vw,24px)] leading-[1.4] font-semibold tracking-[-0.32px] truncate">
            {device.name ?? device.udid}
          </div>
          <Status tone={status.tone}>{status.label}</Status>
          <div className="text-xs leading-4 text-text-muted truncate">
            {os === 'ios' ? 'iOS' : os === 'android' ? 'Android' : ''} {device.osVersion} ·{' '}
            {device.nodeName ?? 'unknown Node'}
          </div>
          <div className="mono text-xs leading-4 text-text-muted truncate">{device.udid}</div>
        </div>
      </div>
    </li>
  );
}

/** One device's screen, view only, while the tile is on the wall. */
export function LiveScreen({ udid, name }: { udid: string; name: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [shown, setShown] = useState(false);
  // A wall runs unattended: a stream the relay ends or a socket a restart drops is opened again,
  // with the same back-off as Remote control (1 s doubling to 30 s).
  const [attempt, setAttempt] = useState(0);
  // Tries in a row; a stream that stays up resets it, one picture does not.
  const failures = useRef(0);
  useEffect(() => {
    let closed = false;
    let ws: WebSocket | null = null;
    let screen: ReturnType<typeof decodeScreen> | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let stable: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const el = canvas.current;
    if (!el) return;
    // `again` is false for a stream this browser cannot decode: another try would fail the same way.
    const fail = (why: string, again = true) => {
      if (closed || retry || stopped) return;
      clearTimeout(stable);
      setFailed(again ? `${why}. Trying again shortly.` : `${why}.`);
      setShown(false);
      if (!again) {
        stopped = true;
        return;
      }
      failures.current += 1;
      // Waits out the back-off, then any time the tab is hidden, before trying again.
      const wait = (ms: number) => {
        retry = setTimeout(() => {
          if (closed) return;
          if (document.visibilityState === 'hidden') wait(1_000);
          else setAttempt((n) => n + 1);
        }, ms);
      };
      wait(reconnectDelayMs(failures.current - 1));
    };
    openScreen(udid, null).then(
      (socket) => {
        if (closed) return socket.close();
        ws = socket;
        screen = decodeScreen(socket, el, (msg) => {
          if (msg.type === 'meta') {
            clearTimeout(stable);
            stable = setTimeout(() => {
              failures.current = 0;
            }, STREAM_STABLE_MS);
            setShown(true);
            setFailed(null);
          } else if (msg.type === 'error') fail(msg.message ?? 'Stream error', !msg.unsupported);
          else if (msg.type === 'ended') fail(msg.reason ?? 'Stream ended');
        });
        socket.onclose = () => fail('Stream closed');
      },
      (err: Error) => fail(err?.message ?? 'Could not open the stream'),
    );
    return () => {
      closed = true;
      clearTimeout(retry);
      clearTimeout(stable);
      ws?.close();
      screen?.close();
    };
    // `attempt` only reopens the stream.
  }, [udid, attempt]);
  return (
    <>
      <canvas
        ref={canvas}
        role="img"
        aria-label={`Live screen of ${name}`}
        className="w-full h-full object-contain"
        style={{ display: shown && !failed ? 'block' : 'none' }}
      />
      {(!shown || failed) && (
        <span className="text-xs leading-4 text-text-muted px-4 text-center">
          {failed ?? 'Starting stream'}
        </span>
      )}
    </>
  );
}
