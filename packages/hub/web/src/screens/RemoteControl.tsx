import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Btn,
  EmptyState,
  FieldError,
  IconAlert,
  IconCamera,
  IconCopy,
  IconDevices,
  IconDownload,
  Panel,
  Platform as PlatformBadge,
  Status,
  IconApps,
} from '../primitives';
import { Tv } from 'lucide-react';
import type { StateTone } from '../primitives';
import {
  artifactDownloadUrl,
  deviceCan,
  fetchFarmDevices,
  openScreen,
  readClipboard,
  releaseControl,
  renewControl,
  takeControl,
  takeScreenshot,
  useResource,
  downloadBugReport,
} from '../api';
import {
  decodeScreen,
  decoderSupported,
  type ScreenDecoder,
  type ScreenMessage,
} from '../screenStream';
import { reconnectDelayMs } from '../reconnect';
import { ShareViewLink } from './ShareViewLink';
import { DeviceLogPanel } from './DeviceLogPanel';
import { DeviceAppsDialog } from './DeviceAppsDialog';
import { toast } from '../toast';
import type { FarmDevice } from '../api';
import { useMe } from '../LoginGate';
import { InspectorOverlay, InspectorPanel, useInspector } from './Inspector';

// Android key codes.
const KEY_BACK = 4;
const KEY_HOME = 3;
const KEY_RECENTS = 187;
const KEY_VOLUME_UP = 24;
const KEY_VOLUME_DOWN = 25;
// Power: locks the screen, or wakes it when it is off.
const KEY_POWER = 26;
const KEY_DEL = 67;
const KEY_ENTER = 66;

/** Lifecycle state → design-system state color and the word shown beside it. */
export const DEVICE_STATE: Record<string, { tone: StateTone; label: string }> = {
  AVAILABLE: { tone: 'ok', label: 'Available' },
  LEASED: { tone: 'busy', label: 'Leased' },
  EXECUTING: { tone: 'busy', label: 'Executing' },
  RESERVED: { tone: 'held', label: 'Reserved' },
  CLEANUP: { tone: 'busy', label: 'Cleaning' },
  MAINTENANCE: { tone: 'warn', label: 'Maintenance' },
  QUARANTINED: { tone: 'error', label: 'Quarantined' },
  REGISTERED: { tone: 'off', label: 'Registered' },
};

/** Connection state → state color and word. Separate from the lifecycle (XEN-101). */
export const CONNECTION_STATE: Record<string, { tone: StateTone; label: string }> = {
  CONNECTED: { tone: 'ok', label: 'Connected' },
  NOT_READY: { tone: 'warn', label: 'Not ready' },
  DISCONNECTED: { tone: 'off', label: 'Disconnected' },
};

export const connectionState = (state: string): { tone: StateTone; label: string } =>
  CONNECTION_STATE[state] ?? CONNECTION_STATE.DISCONNECTED;

export const deviceState = (state: string): { tone: StateTone; label: string } =>
  DEVICE_STATE[state] ?? {
    tone: 'off',
    label: state.charAt(0) + state.slice(1).toLowerCase(),
  };

const PLATFORM_LABEL: Record<string, string> = { android: 'Android', ios: 'iOS' };

/** The connection the dashboard shows: a dropped Node makes every device unreachable at once. */
const connectionOf = (d: FarmDevice) => (d.nodeOnline ? d.connectionState : 'DISCONNECTED');

const viewable = (d: FarmDevice) =>
  connectionOf(d) === 'CONNECTED' &&
  (d.platform === 'android' || d.platform === 'ios') &&
  // An iPhone on a Node without the capture helper cannot be streamed (ADR-0019).
  deviceCan(d, 'stream.open', true) &&
  d.state !== 'DISCOVERED';

export const RemoteControlScreen = () => {
  const { data: devices, refetch } = useResource(fetchFarmDevices);
  const [selected, setSelected] = useState<string | null>(
    () => localStorage.getItem('xenon.remote.udid') || null,
  );
  // One udid can be on two Nodes (an old row left behind when a phone moved): the reachable one.
  const device =
    devices.find((d) => d.udid === selected && viewable(d)) ??
    devices.find((d) => d.udid === selected) ??
    null;

  useEffect(() => {
    if (selected) localStorage.setItem('xenon.remote.udid', selected);
  }, [selected]);

  return (
    // The list beside the viewer from 1024px; above it on narrower screens (tokens.css).
    <div className="remote-layout">
      <Panel
        title="Devices"
        subtitle={`${devices.filter(viewable).length} of ${devices.length} can be viewed`}
        right={
          <Btn
            variant="secondary"
            size="sm"
            icon={<Tv size={16} />}
            onClick={() => {
              window.location.hash = '#/wall';
            }}
            title="Every device on one screen, for a lab display"
          >
            Wall view
          </Btn>
        }
        noPad
      >
        {devices.length === 0 ? (
          <EmptyState
            compact
            icon={IconDevices}
            title="No devices yet"
            note="Start a Node agent and connect a phone; it appears here."
          />
        ) : (
          <ul aria-label="Devices" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
            {devices.map((d, i) => {
              const st = deviceState(d.state);
              const conn = connectionOf(d);
              const link = connectionState(conn);
              const isSelected = d.udid === selected;
              return (
                <li key={d.id} style={{ borderTop: i === 0 ? 0 : '1px solid var(--line)' }}>
                  <button
                    onClick={() => setSelected(d.udid)}
                    disabled={!viewable(d)}
                    aria-pressed={isSelected}
                    className={viewable(d) ? 'hover:bg-inset' : undefined}
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      width: '100%',
                      gap: 2,
                      padding: 'calc(var(--row-py) + 2px) 16px',
                      textAlign: 'left',
                      background: isSelected ? 'var(--surface-inset)' : undefined,
                      opacity: viewable(d) ? 1 : 0.55,
                      cursor: viewable(d) ? 'pointer' : 'not-allowed',
                    }}
                  >
                    <span style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
                      <span
                        style={{
                          flex: 1,
                          minWidth: 0,
                          fontSize: 14,
                          fontWeight: isSelected ? 500 : 400,
                          color: 'var(--text-primary)',
                          whiteSpace: 'nowrap',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                        }}
                      >
                        {d.name ?? d.udid}
                      </span>
                      <Status tone={st.tone} size="sm">
                        {st.label}
                      </Status>
                    </span>
                    <span style={{ fontSize: 12, lineHeight: '16px', color: 'var(--text-muted)' }}>
                      {PLATFORM_LABEL[d.platform ?? ''] ?? d.platform} {d.osVersion} ·{' '}
                      {d.nodeName ?? 'unknown Node'}
                    </span>
                    {conn !== 'CONNECTED' && (
                      <Status tone={link.tone} size="sm">
                        {link.label}
                      </Status>
                    )}
                    <span
                      className="mono"
                      style={{
                        fontSize: 12,
                        lineHeight: '16px',
                        color: 'var(--text-muted)',
                        whiteSpace: 'nowrap',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                      }}
                    >
                      {d.udid}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </Panel>

      {device && viewable(device) ? (
        <DeviceViewer key={device.udid} device={device} onChanged={refetch} />
      ) : (
        <div
          style={{
            flex: 1,
            minWidth: 0,
            alignSelf: 'stretch',
            display: 'grid',
            placeItems: 'center',
          }}
        >
          <EmptyState
            icon={IconDevices}
            title={device ? 'This device cannot be viewed right now' : 'No device selected'}
            note={
              !device
                ? 'Pick a device from the list to see its screen.'
                : deviceCan(device, 'stream.open', true)
                  ? 'Its Node is offline or the device is not ready. Pick another device.'
                  : 'Its Node is not set up to stream this device. Pick another device.'
            }
          />
        </div>
      )}
    </div>
  );
};

type ViewerState = 'connecting' | 'starting' | 'streaming' | 'ended' | 'error';

function DeviceViewer({ device, onChanged }: { device: FarmDevice; onChanged: () => void }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const socketRef = useRef<WebSocket | null>(null);
  const [state, setState] = useState<ViewerState>('connecting');
  const [message, setMessage] = useState<string | null>(null);
  const [fps, setFps] = useState(0);
  const [control, setControl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** The last screenshot taken under the current control session, to offer as a download. */
  const [shot, setShot] = useState<{ id: string; name: string } | null>(null);
  const [shooting, setShooting] = useState(false);
  const [appsOpen, setAppsOpen] = useState(false);
  const [reporting, setReporting] = useState(false);
  /** The clipboard as last read, shown until hidden or control ends; never stored. */
  const [clip, setClip] = useState<{ text: string; truncated: boolean } | null>(null);
  const [reading, setReading] = useState(false);
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  const [attempt, setAttempt] = useState(0);
  // Automatic reconnection (STR-008): tries in a row without a picture, and the seconds left
  // before the next one (null when none is waiting).
  const failures = useRef(0);
  const [retryIn, setRetryIn] = useState<number | null>(null);
  const reconnectNow = () => {
    failures.current = 0;
    setAttempt((n) => n + 1);
  };
  const supported = decoderSupported();
  // Control leases a session and sends input: hidden without both permissions (the Hub enforces).
  const { can } = useMe();
  const mayControl = can('devices:control') && can('sessions:create');
  // The live inspector's own Appium session (docs/adr/0042); input goes under it while it runs.
  const inspector = useInspector(device.udid, device.platform === 'ios' ? 'ios' : 'android');
  const inspecting = !!inspector.session;
  const inputSession = control ?? inspector.session?.sessionId ?? null;
  const selecting = inspecting && inspector.mode === 'select';
  /** The canvas as shown, for the inspector's outlines. */
  const [shown, setShown] = useState<{ width: number; height: number } | null>(null);
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() =>
      setShown({ width: canvas.clientWidth, height: canvas.clientHeight }),
    );
    observer.observe(canvas);
    return () => observer.disconnect();
  }, []);

  // The stream: reconnects when control is taken or released, so the Hub knows the session.
  useEffect(() => {
    if (!supported) return;
    const canvas = canvasRef.current!;
    let closed = false;
    let ws: WebSocket | null = null;
    let screen: ScreenDecoder | null = null;
    setState('connecting');
    setMessage(null);

    const onMessage = (msg: ScreenMessage) => {
      if (msg.type === 'status') setState(msg.state === 'streaming' ? 'streaming' : 'starting');
      else if (msg.type === 'meta') {
        setState('streaming');
        setSize({ w: msg.width!, h: msg.height! });
      } else if (msg.type === 'error') setMessage(msg.message ?? null);
      else if (msg.type === 'ended') {
        setState('ended');
        setMessage(msg.reason ?? null);
      }
    };

    // Key sign-in first mints a view-only stream token, so opening is asynchronous.
    openScreen(device.udid, inputSession).then(
      (socket) => {
        if (closed) {
          socket.close();
          return;
        }
        ws = socket;
        socketRef.current = socket;
        screen = decodeScreen(socket, canvas, onMessage);
        socket.onerror = () => !closed && setState('error');
        socket.onclose = (e) => {
          if (closed) return;
          setState((s) => (s === 'ended' ? s : 'error'));
          if (e.code !== 1000) setMessage((m) => m ?? `Connection closed (${e.code})`);
        };
      },
      (err: Error) => {
        if (closed) return;
        setState('error');
        setMessage(err?.message ?? 'Could not open the stream');
      },
    );
    const timer = setInterval(() => setFps(screen?.takeFrameCount() ?? 0), 1000);

    return () => {
      closed = true;
      clearInterval(timer);
      ws?.close();
      screen?.close();
    };
  }, [device.udid, inputSession, supported, attempt]);

  // A picture resets the back-off.
  useEffect(() => {
    if (state === 'streaming') failures.current = 0;
  }, [state]);

  // A stream that ended or failed is opened again after a back-off. The countdown stands still
  // while the tab is hidden: a forgotten tab does not keep restarting the device's capture.
  useEffect(() => {
    if (state !== 'ended' && state !== 'error') {
      setRetryIn(null);
      return;
    }
    let left = reconnectDelayMs(failures.current);
    setRetryIn(Math.ceil(left / 1000));
    const tick = setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      left -= 1000;
      if (left > 0) {
        setRetryIn(Math.ceil(left / 1000));
        return;
      }
      clearInterval(tick);
      failures.current += 1;
      setAttempt((n) => n + 1);
    }, 1000);
    return () => clearInterval(tick);
  }, [state]);

  // Keep the lease alive while in control; give it back when leaving the screen.
  useEffect(() => {
    if (!control) return;
    const renew = setInterval(() => {
      renewControl(control).catch(() => {
        setControl(null);
        setMessage('Control lease ended');
      });
    }, 45_000);
    const onUnload = () => void releaseControl(control);
    window.addEventListener('pagehide', onUnload);
    return () => {
      clearInterval(renew);
      window.removeEventListener('pagehide', onUnload);
      void releaseControl(control);
    };
  }, [control]);

  const toggleControl = async () => {
    setBusy(true);
    setMessage(null);
    try {
      if (control) {
        setControl(null);
      } else {
        const outcome = await takeControl(device.udid);
        if (outcome.ok) setControl(outcome.sessionId);
        else setMessage(outcome.reason);
      }
    } finally {
      setBusy(false);
      setTimeout(onChanged, 500);
    }
  };

  // A screenshot belongs to the control session it was taken under, as does a clipboard read.
  useEffect(() => {
    setShot(null);
    setClip(null);
  }, [control]);

  const clipboard = async () => {
    if (!control) return;
    setReading(true);
    setMessage(null);
    try {
      setClip(await readClipboard(control));
    } catch (err: any) {
      setMessage(err?.message ?? 'The clipboard could not be read');
    } finally {
      setReading(false);
    }
  };

  const screenshot = async () => {
    if (!control) return;
    setShooting(true);
    setMessage(null);
    try {
      const taken = await takeScreenshot(control);
      setShot({ id: taken.id, name: taken.name ?? 'screenshot.png' });
    } catch (err: any) {
      setMessage(err?.message ?? 'The screenshot failed');
    } finally {
      setShooting(false);
    }
  };

  const downloadShot = () => {
    if (!shot) return;
    artifactDownloadUrl(shot.id)
      .then((url) => {
        window.location.href = url;
      })
      .catch((err) => setMessage(err?.message ?? 'The download failed'));
  };

  const bugReport = async () => {
    if (!control) return;
    setReporting(true);
    try {
      await downloadBugReport(control, 'slice', 60);
      toast('Bug report saved');
    } catch (err: any) {
      toast(`Could not build the bug report: ${err?.message ?? 'the request failed'}`, 'error');
    } finally {
      setReporting(false);
    }
  };

  const send = useCallback((msg: object) => {
    const ws = socketRef.current;
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  }, []);

  const point = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current!;
    const rect = canvas.getBoundingClientRect();
    return {
      x: Math.round(((e.clientX - rect.left) * canvas.width) / rect.width),
      y: Math.round(((e.clientY - rect.top) * canvas.height) / rect.height),
    };
  };
  const pressed = useRef(false);
  const lastMove = useRef(0);
  /** Last position the device was told about, so a lift never jumps without a move. */
  const lastSent = useRef<{ x: number; y: number } | null>(null);

  const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (selecting) {
      // A click picks the element under it instead of touching the device.
      const canvas = canvasRef.current!;
      const at = point(e);
      if (inspector.window) {
        inspector.selectAt(
          (at.x * inspector.window.width) / canvas.width,
          (at.y * inspector.window.height) / canvas.height,
        );
      }
      return;
    }
    if (!inputSession) return;
    pressed.current = true;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* pointer already released */
    }
    e.currentTarget.focus();
    lastSent.current = point(e);
    send({ t: 'touch', a: 0, ...lastSent.current });
  };
  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!pressed.current) return;
    const now = performance.now();
    if (now - lastMove.current < 16) return; // about one move per frame
    lastMove.current = now;
    lastSent.current = point(e);
    send({ t: 'touch', a: 2, ...lastSent.current });
  };
  const onPointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!pressed.current) return;
    pressed.current = false;
    const at = point(e);
    // Moves dropped by the throttle would otherwise turn a fast swipe into a tap.
    if (lastSent.current && (lastSent.current.x !== at.x || lastSent.current.y !== at.y)) {
      send({ t: 'touch', a: 2, ...at });
    }
    send({ t: 'touch', a: 1, ...at });
    inspector.screenChanged();
    lastSent.current = null;
  };
  const onKeyDown = (e: React.KeyboardEvent<HTMLCanvasElement>) => {
    if (!inputSession || selecting || e.metaKey || e.ctrlKey) return;
    if (e.key.length === 1) send({ t: 'text', s: e.key });
    else if (e.key === 'Backspace') send({ t: 'key', code: KEY_DEL });
    else if (e.key === 'Enter') send({ t: 'key', code: KEY_ENTER });
    else return;
    e.preventDefault();
  };

  const statusText: Record<ViewerState, string> = {
    connecting: 'Connecting…',
    starting: 'Starting the device stream…',
    streaming: `${fps} fps${size ? ` · ${size.w}×${size.h}` : ''}`,
    ended: 'Stream ended',
    error: 'Not connected',
  };

  const canInput = deviceCan(device, 'screen.input', true);
  // Before devices reported capabilities only Android Nodes took stills (STR-011).
  const canScreenshot = deviceCan(device, 'device.screenshot', device.platform !== 'ios');
  // Only Nodes that report these offer them (ADR-0029).
  const canClipboard = deviceCan(device, 'device.clipboard', false);
  const canLogs = deviceCan(device, 'device.logs.open', false);
  const hint = inspector.starting
    ? 'Starting an Appium session on the device. A first session can take a minute or more.'
    : inspecting
      ? selecting
        ? 'Inspecting. Click the screen to pick an element.'
        : 'Inspecting. Clicks and keys go to the device.'
      : control
        ? canInput
          ? 'You are in control. Click and drag on the screen; type to send text.'
          : 'You hold this device. Its Node cannot send touches or keys to it.'
        : mayControl
          ? 'View only. Take control to interact.'
          : 'View only. Your role can watch but not control devices.';

  return (
    <Panel
      title={device.name ?? device.udid}
      subtitle={
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <PlatformBadge os={device.platform === 'ios' ? 'ios' : 'android'} showLabel />
          <span>{device.osVersion}</span>
          <span className="mono">{device.udid}</span>
        </span>
      }
      right={
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'flex-end',
            flexWrap: 'wrap',
            gap: 8,
            columnGap: 16,
            // May shrink below its content so its items wrap instead of crowding the title.
            flex: '0 1 auto',
            minWidth: 0,
          }}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            {state === 'streaming' ? (
              <Status tone="busy" size="sm">
                Live
              </Status>
            ) : state === 'ended' || state === 'error' ? (
              <Status tone="off" size="sm">
                {statusText[state]}
              </Status>
            ) : (
              <Status tone="warn" size="sm">
                {statusText[state]}
              </Status>
            )}
            {state === 'streaming' && (
              <span className="tabnum" style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                {statusText.streaming}
              </span>
            )}
            {device.viewers > 1 && (
              <span className="tabnum" style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                · {device.viewers} watching
              </span>
            )}
          </span>
          {can('streams:share') && <ShareViewLink udid={device.udid} />}
          {mayControl && !control && !inspecting && (
            <Btn
              variant="secondary"
              size="md"
              onClick={() => void inspector.start()}
              disabled={busy || inspector.starting}
            >
              {inspector.starting ? 'Starting…' : 'Inspect'}
            </Btn>
          )}
          {mayControl && !inspecting && (
            <Btn
              variant={control ? 'secondary' : 'primary'}
              size="md"
              onClick={toggleControl}
              disabled={busy || inspector.starting}
            >
              {control ? 'Release control' : 'Take control'}
            </Btn>
          )}
        </div>
      }
      style={{ flex: 1, minWidth: 0 }}
    >
      {!supported ? (
        <FieldError style={{ fontSize: 14, lineHeight: '20px' }}>
          This browser cannot decode the stream (WebCodecs is missing). Use a current Chrome, Edge
          or Safari.
        </FieldError>
      ) : (
        <div style={{ display: 'flex', gap: 24, alignItems: 'flex-start', flexWrap: 'wrap' }}>
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              gap: 16,
              flex: '0 1 360px',
              minWidth: 0,
            }}
          >
            <div
              role={message ? 'status' : undefined}
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                gap: 8,
                fontSize: 14,
                color: 'var(--text-secondary)',
                minHeight: 20,
              }}
            >
              {(message || (!inspecting && inspector.error)) && (
                <IconAlert size={16} style={{ color: 'var(--state-warn)' }} />
              )}
              {/* The message takes the line; the countdown and button wrap under a long one. */}
              <span style={{ flex: '1 1 220px', minWidth: 0, overflowWrap: 'anywhere' }}>
                {message ?? (!inspecting && inspector.error ? inspector.error : null) ?? hint}
              </span>
              {(state === 'ended' || state === 'error') && (
                <>
                  {retryIn !== null && (
                    <span
                      className="tabnum"
                      style={{ color: 'var(--text-muted)', whiteSpace: 'nowrap' }}
                    >
                      {/* The ticking number would be read out every second in the live region. */}
                      <span aria-hidden="true">Reconnecting in {retryIn} s</span>
                      <span className="sr-only">Reconnecting automatically</span>
                    </span>
                  )}
                  <Btn type="button" variant="secondary" size="md" onClick={reconnectNow}>
                    Reconnect now
                  </Btn>
                </>
              )}
            </div>
            {/* The inset frame lives on this wrapper: a border or padding on the canvas itself
              would skew the pointer-to-device mapping in point(). */}
            <div
              style={{
                padding: 12,
                background: 'var(--surface-inset)',
                border: '1px solid var(--line)',
                borderRadius: 12,
                outline: inputSession ? '2px solid var(--text-primary)' : 'none',
                outlineOffset: 2,
                lineHeight: 0,
                maxWidth: '100%',
              }}
            >
              {/* Constant width/height attributes give a phone-shaped placeholder before the first
                frame; React never rewrites them, so the decoder's own sizing wins afterwards. */}
              <div style={{ position: 'relative', display: 'inline-block', maxWidth: '100%' }}>
                <canvas
                  ref={canvasRef}
                  width={360}
                  height={780}
                  tabIndex={0}
                  aria-label={`Screen of ${device.name ?? device.udid}${
                    selecting
                      ? ', click to pick an element'
                      : inputSession
                        ? ', you are in control'
                        : ''
                  }`}
                  onPointerDown={onPointerDown}
                  onPointerMove={onPointerMove}
                  onPointerUp={onPointerUp}
                  onPointerCancel={onPointerUp}
                  onKeyDown={onKeyDown}
                  style={{
                    display: 'block',
                    maxHeight: 'calc(100vh - 380px)',
                    maxWidth: '100%',
                    borderRadius: 8,
                    background: 'var(--surface-raised)',
                    cursor: selecting ? 'pointer' : inputSession ? 'crosshair' : 'default',
                    touchAction: 'none',
                  }}
                />
                {inspecting && <InspectorOverlay inspector={inspector} shown={shown} />}
              </div>
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: 8 }}>
              {(!canInput
                ? []
                : device.platform === 'ios'
                  ? // iOS has no Back key; Recents opens the app switcher.
                    [
                      ['Home', KEY_HOME],
                      ['App switcher', KEY_RECENTS],
                    ]
                  : // Any Android key code reaches the phone through scrcpy; the iOS input runner
                    // maps only Home and the app switcher, so these stay Android-only.
                    [
                      ['Back', KEY_BACK],
                      ['Home', KEY_HOME],
                      ['Recents', KEY_RECENTS],
                      ['Volume down', KEY_VOLUME_DOWN],
                      ['Volume up', KEY_VOLUME_UP],
                      ['Power', KEY_POWER],
                    ]
              ).map(([label, code]) => (
                <Btn
                  key={label}
                  variant="secondary"
                  size="md"
                  disabled={!inputSession}
                  onClick={() => {
                    send({ t: 'key', code });
                    inspector.screenChanged();
                  }}
                >
                  {label}
                </Btn>
              ))}
              {canScreenshot && (
                <Btn
                  variant="secondary"
                  size="md"
                  icon={<IconCamera size={16} />}
                  disabled={!control || shooting}
                  onClick={screenshot}
                >
                  {shooting ? 'Taking…' : 'Screenshot'}
                </Btn>
              )}
              {control &&
                can('devices:control') &&
                (device.platform === 'android' || device.platform === 'ios') && (
                  <Btn
                    variant="secondary"
                    size="md"
                    icon={<IconApps size={16} />}
                    onClick={() => setAppsOpen(true)}
                    title="Install, open, close or remove a library app on this device"
                  >
                    Apps
                  </Btn>
                )}
              {control && can('artifacts:read') && (
                <Btn
                  variant="secondary"
                  size="md"
                  icon={<IconDownload size={16} />}
                  disabled={reporting}
                  onClick={() => void bugReport()}
                  title="A ZIP of this session's last 60 seconds: commands, screenshots, logs and where the recording is"
                >
                  {reporting ? 'Building…' : 'Bug report (60 s)'}
                </Btn>
              )}
              {canClipboard && (
                <Btn
                  variant="secondary"
                  size="md"
                  icon={<IconCopy size={16} />}
                  disabled={!control || reading}
                  onClick={clipboard}
                >
                  {reading ? 'Reading…' : 'Read clipboard'}
                </Btn>
              )}
            </div>
            {clip && (
              <div
                role="status"
                style={{
                  width: '100%',
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: 8,
                  padding: 12,
                  border: '1px solid var(--line)',
                  borderRadius: 8,
                  background: 'var(--surface-raised)',
                  fontSize: 14,
                }}
              >
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ color: 'var(--text-secondary)', marginBottom: 4 }}>
                    Device clipboard{clip.truncated ? ' (first 64 KB)' : ''}
                  </div>
                  {clip.text ? (
                    <pre
                      className="mono"
                      style={{
                        margin: 0,
                        fontSize: 12,
                        lineHeight: '18px',
                        whiteSpace: 'pre-wrap',
                        wordBreak: 'break-word',
                        maxHeight: 160,
                        overflow: 'auto',
                      }}
                    >
                      {clip.text}
                    </pre>
                  ) : (
                    <span style={{ color: 'var(--text-muted)' }}>The clipboard is empty.</span>
                  )}
                </div>
                {clip.text && (
                  <Btn
                    variant="ghost"
                    size="sm"
                    onClick={() => void navigator.clipboard?.writeText(clip.text)}
                  >
                    Copy
                  </Btn>
                )}
                <Btn variant="ghost" size="sm" onClick={() => setClip(null)}>
                  Hide
                </Btn>
              </div>
            )}
            {control && canLogs && (
              <DeviceLogPanel sessionId={control} platform={device.platform ?? 'android'} />
            )}
            {shot && (
              <div
                role="status"
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  fontSize: 14,
                  color: 'var(--text-secondary)',
                }}
              >
                <span>
                  Saved <span className="mono">{shot.name}</span> to this session
                </span>
                <Btn
                  variant="ghost"
                  size="sm"
                  icon={<IconDownload size={16} />}
                  onClick={downloadShot}
                >
                  Download
                </Btn>
              </div>
            )}
          </div>
          {inspecting && <InspectorPanel inspector={inspector} />}
        </div>
      )}
      {appsOpen && control && (device.platform === 'android' || device.platform === 'ios') && (
        <DeviceAppsDialog
          sessionId={control}
          platform={device.platform}
          deviceName={device.name ?? device.udid}
          onClose={() => setAppsOpen(false)}
          onChanged={() => inspector.screenChanged()}
        />
      )}
    </Panel>
  );
}
