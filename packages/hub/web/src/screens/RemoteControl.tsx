import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  Btn,
  EmptyState,
  FieldError,
  IconAlert,
  IconDevices,
  IconDownload,
  IconSearch,
  Input,
  Platform as PlatformBadge,
  STATE_COLOR,
  Status,
} from '../primitives';
import {
  ArrowLeft,
  Camera,
  ChevronRight,
  CircleDot,
  Clipboard,
  Download,
  Eye,
  Home,
  Keyboard as KeyboardIcon,
  LayoutGrid,
  MousePointerClick,
  PanelLeftClose,
  PanelLeftOpen,
  Power,
  RotateCw,
  ScanSearch,
  Square,
  Tv,
  Volume1,
  Volume2,
} from 'lucide-react';
import { PageTitle } from './Sessions';
import type { StateTone } from '../primitives';
import {
  artifactDownloadUrl,
  deviceCan,
  fetchFarmDevices,
  fetchRecentManualSessions,
  keepSession,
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
  liveVideoUnavailableHere,
  type ScreenDecoder,
  type ScreenMessage,
} from '../screenStream';
import { reconnectDelayMs, STREAM_STABLE_MS } from '../reconnect';
import { canvasMaxHeight, stageWidth } from '../stageFit';
import { deviceKey } from '../inputKeys';
import { addWheel } from '../wheelScroll';
import { ShareViewLink } from './ShareViewLink';
import { DeviceLogPanel } from './DeviceLogPanel';
import { DeviceAppsDialog } from './DeviceAppsDialog';
import { DeviceSettingsPanel } from './DeviceSettingsPanel';
import { NetworkControlPanel } from './NetworkControlPanel';
import { toast } from '../toast';
import { canRotate, configErrorText, rotateTarget, rotationNote } from '../deviceConfigModel';
import { configureSessionDevice } from '../api';
import type { FarmDevice } from '../api';
import { useMe } from '../LoginGate';
import { InspectorOverlay, InspectorPanel, useInspector } from './Inspector';
import {
  failureWords,
  keptLine,
  keptStateOf,
  mayStartManual,
  unkeptLine,
  withKeepNotice,
} from '../manualSessionModel';

// Android key codes.
/** The protocol's bound on one paste. */
const PASTE_MAX_CHARS = 5000;
const KEY_BACK = 4;
const KEY_HOME = 3;
const KEY_RECENTS = 187;
const KEY_VOLUME_UP = 24;
const KEY_VOLUME_DOWN = 25;
// Power: locks the screen, or wakes it when it is off.
const KEY_POWER = 26;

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

/** The connection the dashboard shows: a dropped Node makes every device unreachable at once. */
const connectionOf = (d: FarmDevice) => (d.nodeOnline ? d.connectionState : 'DISCONNECTED');

const viewable = (d: FarmDevice) =>
  connectionOf(d) === 'CONNECTED' &&
  (d.platform === 'android' || d.platform === 'ios') &&
  // An iPhone on a Node without the capture helper cannot be streamed (ADR-0019).
  deviceCan(d, 'stream.open', true) &&
  d.state !== 'DISCOVERED';

export const RemoteControlScreen = ({
  attach = null,
  onAttachUsed,
}: {
  /** A running test to attach the inspector to, read only (ADR-0042, amended 2026-11-29). */
  attach?: { sessionId: string; udid: string } | null;
  /** Called once the viewer has taken `attach`, so a later visit does not attach again. */
  onAttachUsed?: () => void;
} = {}) => {
  const { data: devices, refetch } = useResource(fetchFarmDevices);
  const [selected, setSelected] = useState<string | null>(
    () => attach?.udid ?? (localStorage.getItem('xenon.remote.udid') || null),
  );
  /** Set by the viewer while you control or inspect: the list then folds away. */
  const [focus, setFocus] = useState(false);
  const [railPref, setRailPref] = useState<'auto' | 'open' | 'closed'>('auto');
  const [q, setQ] = useState('');
  // One udid can be on two Nodes (an old row left behind when a phone moved): the reachable one.
  const device =
    devices.find((d) => d.udid === selected && viewable(d)) ??
    devices.find((d) => d.udid === selected) ??
    null;

  useEffect(() => {
    if (selected) localStorage.setItem('xenon.remote.udid', selected);
  }, [selected]);

  const viewableCount = devices.filter(viewable).length;
  const collapsed = railPref === 'closed' || (railPref === 'auto' && focus);
  const needle = q.trim().toLowerCase();
  const groups = (['ios', 'android'] as const).map((os) => ({
    os,
    items: devices
      .filter(
        (d) =>
          d.platform === os &&
          (!needle ||
            `${d.name ?? ''} ${d.udid} ${d.nodeName ?? ''}`.toLowerCase().includes(needle)),
      )
      .sort((a, b) => (a.name ?? a.udid).localeCompare(b.name ?? b.udid)),
  }));
  const statusOf = (d: FarmDevice) => {
    const conn = connectionOf(d);
    return conn === 'CONNECTED' ? deviceState(d.state) : connectionState(conn);
  };

  return (
    <div
      className={`flex-1 flex flex-col min-h-0 overflow-y-auto lg:overflow-hidden px-4 sm:px-8 ${
        focus ? 'py-4' : 'py-6'
      }`}
    >
      {/* The console starts at the sidebar's edge: the stage is as wide as the phone, and the tools take the rest. */}
      <div
        className={`flex min-h-0 w-full max-w-[1600px] flex-1 flex-col ${
          focus ? 'gap-4' : 'gap-5'
        }`}
      >
        <header className="flex flex-wrap items-end gap-4 flex-none">
          <div className="min-w-0 flex-1">
            <PageTitle>Remote control</PageTitle>
            {!focus && (
              <p className="m-0 mt-1 text-[13px] text-text-muted">
                Watch a device live, and take control when you need to touch it. {viewableCount} of{' '}
                {devices.length} can be viewed.
              </p>
            )}
          </div>
          <Btn
            variant="secondary"
            size="md"
            icon={<Tv size={16} />}
            onClick={() => {
              window.location.hash = '#/wall';
            }}
            title="Every device on one screen, for a lab display"
          >
            Wall view
          </Btn>
        </header>

        <div className="flex-none lg:flex-1 lg:min-h-0 flex flex-col lg:flex-row overflow-hidden rounded-card border border-line bg-raised">
          {/* On a phone the list is a picker above the viewer, so the screen is not a long scroll
            away. */}
          {!collapsed && devices.length > 0 && (
            <div className="flex flex-none items-center gap-2 border-b border-line p-3 lg:hidden">
              <label htmlFor="remote-device" className="text-xs font-medium text-text-muted">
                Device
              </label>
              <select
                id="remote-device"
                value={device?.id ?? ''}
                onChange={(e) =>
                  setSelected(devices.find((d) => d.id === e.target.value)?.udid ?? null)
                }
                className="h-9 min-w-0 flex-1 rounded-control border border-line-control bg-raised px-2 text-sm text-ink"
              >
                {!device && <option value="">Pick a device</option>}
                {devices.map((d) => (
                  <option key={d.id} value={d.id} disabled={!viewable(d) && d.id !== device?.id}>
                    {`${d.name ?? d.udid} · ${statusOf(d).label}${d.nodeName ? ` · ${d.nodeName}` : ''}`}
                  </option>
                ))}
              </select>
            </div>
          )}
          {collapsed ? (
            <aside
              aria-label="Devices"
              className="flex flex-none items-center gap-1 overflow-x-auto border-b border-line p-2 lg:w-16 lg:flex-col lg:overflow-x-visible lg:overflow-y-auto lg:border-b-0 lg:border-r lg:p-0"
            >
              <div className="grid shrink-0 place-items-center lg:h-14 lg:w-full lg:border-b lg:border-line">
                <button
                  type="button"
                  onClick={() => setRailPref('open')}
                  aria-label="Show device list"
                  title="Show device list"
                  className="grid h-9 w-9 place-items-center rounded-control text-text-muted transition-colors duration-150 ease-out hover:bg-inset hover:text-ink"
                >
                  <PanelLeftOpen size={16} aria-hidden="true" />
                </button>
              </div>
              <span className="mx-1 h-6 w-px shrink-0 bg-line lg:hidden" />
              <div className="flex items-center gap-1 lg:flex-col lg:pt-2">
                {devices.map((d) => {
                  const on = d.id === device?.id;
                  const st = statusOf(d);
                  return (
                    <button
                      key={d.id}
                      type="button"
                      disabled={!viewable(d) && !on}
                      onClick={() => setSelected(d.udid)}
                      aria-pressed={on}
                      aria-label={`Watch ${d.name ?? d.udid}`}
                      title={`${d.name ?? d.udid} · ${st.label}`}
                      className={`relative grid h-10 w-10 shrink-0 place-items-center rounded-control border transition-colors duration-150 ease-out disabled:cursor-not-allowed disabled:opacity-40 ${
                        on
                          ? 'border-brand/40 bg-brand-soft text-brand-ink'
                          : 'border-transparent text-text-secondary hover:bg-inset'
                      }`}
                    >
                      {d.platform === 'ios' || d.platform === 'android' ? (
                        <PlatformBadge os={d.platform} size={14} />
                      ) : null}
                      <span
                        aria-hidden="true"
                        className="absolute bottom-1 right-1 h-2 w-2 rounded-full border-[1.5px] border-raised"
                        style={{ background: STATE_COLOR[st.tone] }}
                      />
                    </button>
                  );
                })}
              </div>
            </aside>
          ) : (
            <aside
              aria-label="Devices"
              className="hidden lg:flex flex-none flex-col min-h-0 lg:max-h-none lg:w-[200px] xl:w-[264px] border-b lg:border-b-0 lg:border-r border-line"
            >
              <div className="flex h-14 flex-none items-center gap-2 border-b border-line pl-4 pr-2">
                <h2 className="m-0 text-sm font-semibold text-ink">Devices</h2>
                <span className="ml-auto text-xs tabnum text-text-muted">
                  {viewableCount} viewable
                </span>
                <button
                  type="button"
                  onClick={() => setRailPref('closed')}
                  aria-label="Hide device list"
                  title="Hide device list for more room"
                  className="hidden lg:grid h-8 w-8 place-items-center rounded-control text-text-muted transition-colors duration-150 ease-out hover:bg-inset hover:text-ink"
                >
                  <PanelLeftClose size={16} aria-hidden="true" />
                </button>
              </div>
              <div className="flex-none p-3 pb-0">
                <Input
                  placeholder="Filter by name or node"
                  aria-label="Filter devices"
                  icon={<IconSearch size={14} style={{ color: 'var(--text-muted)' }} />}
                  value={q}
                  onChange={(e) => setQ(e.target.value)}
                />
              </div>
              <div className="flex-1 min-h-0 overflow-y-auto px-2 pb-2 pt-3">
                {devices.length === 0 ? (
                  <EmptyState
                    compact
                    icon={IconDevices}
                    title="No devices yet"
                    note="Start a Node agent and connect a phone; it appears here."
                  />
                ) : (
                  groups.map(
                    (g) =>
                      g.items.length > 0 && (
                        <section key={g.os} className="mb-3">
                          <h3 className="m-0 flex justify-between px-2 pb-1 text-xs leading-4 font-medium text-text-muted">
                            <span>{g.os === 'ios' ? 'iOS' : 'Android'}</span>
                            <span className="tabnum text-text-muted">{g.items.length}</span>
                          </h3>
                          <ul
                            aria-label={g.os === 'ios' ? 'iOS devices' : 'Android devices'}
                            className="m-0 p-0 list-none"
                          >
                            {g.items.map((d) => {
                              const on = d.id === device?.id;
                              const st = statusOf(d);
                              const can = viewable(d);
                              return (
                                <li key={d.id}>
                                  <button
                                    type="button"
                                    onClick={() => setSelected(d.udid)}
                                    disabled={!can}
                                    aria-pressed={on}
                                    title={
                                      can
                                        ? `Watch ${d.name ?? d.udid}`
                                        : `${st.label}: cannot be viewed now`
                                    }
                                    className={`w-full flex items-center gap-3 rounded-control px-2 py-2 text-left transition-colors duration-150 ease-out disabled:cursor-not-allowed disabled:opacity-50 ${
                                      on ? 'bg-brand-soft' : 'hover:bg-inset'
                                    }`}
                                  >
                                    <span
                                      className={`relative grid h-8 w-8 flex-none place-items-center rounded-control border ${
                                        on
                                          ? 'border-brand/30 bg-raised text-brand-ink'
                                          : 'border-line bg-inset text-text-secondary'
                                      }`}
                                    >
                                      {g.os && <PlatformBadge os={g.os} size={14} />}
                                      <span
                                        aria-hidden="true"
                                        className="absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full border-2 border-raised"
                                        style={{ background: STATE_COLOR[st.tone] }}
                                      />
                                    </span>
                                    <span className="min-w-0 flex-1">
                                      <span className="block truncate text-[13px] font-medium text-ink">
                                        {d.name ?? d.udid}
                                      </span>
                                      <span className="block truncate text-xs leading-4 text-text-muted">
                                        {st.label}
                                        {d.nodeName ? (
                                          <>
                                            {' · '}
                                            <span className="mono text-xs">{d.nodeName}</span>
                                          </>
                                        ) : null}
                                      </span>
                                    </span>
                                    {on && (
                                      <ChevronRight
                                        size={16}
                                        className="flex-none text-brand-ink"
                                        aria-hidden="true"
                                      />
                                    )}
                                  </button>
                                </li>
                              );
                            })}
                          </ul>
                        </section>
                      ),
                  )
                )}
              </div>
            </aside>
          )}

          {device && viewable(device) ? (
            <DeviceViewer
              key={device.udid}
              device={device}
              onChanged={refetch}
              onFocus={setFocus}
              attachTo={attach?.udid === device.udid ? attach.sessionId : null}
              onAttachUsed={onAttachUsed}
            />
          ) : (
            <div className="flex-1 min-w-0 min-h-[420px] grid place-items-center p-6">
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
      </div>
    </div>
  );
};

type ViewerState = 'connecting' | 'starting' | 'streaming' | 'ended' | 'error';

function DeviceViewer({
  device,
  onChanged,
  onFocus,
  attachTo = null,
  onAttachUsed,
}: {
  device: FarmDevice;
  onChanged: () => void;
  /** Tells the page that the viewer is being controlled or inspected, so it can make room. */
  onFocus: (focus: boolean) => void;
  /** A running test's session to attach the inspector to on opening, read only. */
  attachTo?: string | null;
  onAttachUsed?: () => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const socketRef = useRef<WebSocket | null>(null);
  const [state, setState] = useState<ViewerState>('connecting');
  const [message, setMessage] = useState<string | null>(null);
  const [fps, setFps] = useState(0);
  const [control, setControl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** The last screenshot taken under the current control session, to offer as a download. */
  const [shot, setShot] = useState<{ id: string; name: string; url?: string } | null>(null);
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
  // A stream this browser cannot decode is reopened only by hand.
  const [unsupported, setUnsupported] = useState(false);
  const reconnectNow = () => {
    failures.current = 0;
    setAttempt((n) => n + 1);
  };
  const supported = decoderSupported();
  // Control leases a session and sends input: hidden without both permissions (the Hub enforces).
  const { can, me, mode: signIn } = useMe();
  const mayControl = can('devices:control') && can('sessions:create');
  // The live inspector's own Appium session (docs/adr/0042); input goes under it while it runs.
  const inspector = useInspector(device.udid, device.platform === 'ios' ? 'ios' : 'android');
  const inspecting = !!inspector.session;
  /** Attached to a running test: reads only, so no touch, key, text or app reaches the device. */
  const attached = inspector.attached;
  const inputSession =
    control ?? (inspector.session && !attached ? inspector.session.sessionId : null);
  /** Library apps go under the session that holds the device: control, or the inspector's. */
  const appsSession = inputSession;
  const selecting = inspecting && (attached || inspector.mode === 'select');
  // Attach once, on opening from a running session; the request is then spent.
  const attachedOnce = useRef(false);
  /** Set while attaching: the page's request is spent at once, the attach takes a moment. */
  const [attaching, setAttaching] = useState(false);
  useEffect(() => {
    if (!attachTo || attachedOnce.current) return;
    attachedOnce.current = true;
    onAttachUsed?.();
    setAttaching(true);
    void inspector.attach(attachTo).finally(() => setAttaching(false));
  }, [attachTo]);
  /**
   * The room the phone has (the stage minus its padding), from 1024px up where the stage has a
   * height of its own; null below, where the page scrolls and the viewport decides.
   */
  const stageRef = useRef<HTMLDivElement>(null);
  const [stageH, setStageH] = useState<number | null>(null);
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      const h = entries[0]?.contentRect.height ?? 0;
      setStageH(window.innerWidth >= 1024 && h > 0 ? h : null);
    });
    observer.observe(stage);
    return () => observer.disconnect();
  }, []);
  /**
   * The picture's own pixels, read from the canvas the decoder sizes, so it changes with the first
   * frame after the device turns and not before. A phone's shape until there is a frame.
   */
  const [picture, setPicture] = useState({ width: 360, height: 780 });
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || typeof MutationObserver === 'undefined') return;
    const observer = new MutationObserver(() =>
      setPicture({ width: canvas.width, height: canvas.height }),
    );
    observer.observe(canvas, { attributes: true, attributeFilter: ['width', 'height'] });
    return () => observer.disconnect();
  }, []);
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
    setUnsupported(false);

    const onMessage = (msg: ScreenMessage) => {
      if (msg.type === 'status') setState(msg.state === 'streaming' ? 'streaming' : 'starting');
      else if (msg.type === 'meta') {
        setState('streaming');
        // An error from the attempt before is over once a picture is back.
        setMessage(null);
        setSize({ w: msg.width!, h: msg.height! });
      } else if (msg.type === 'error') {
        // A decoder that failed closes the socket next, and a release made after that is lost: a
        // finger still down is lifted now, or the phone keeps it down.
        if (pressed.current && lastSent.current) {
          pressed.current = false;
          ws?.send(JSON.stringify({ t: 'touch', a: 1, ...lastSent.current }));
        }
        if (msg.unsupported) setUnsupported(true);
        setMessage(msg.message ?? null);
      } else if (msg.type === 'ended') {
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
    // Frames over the time that really passed: a timer in a background tab fires late, and
    // counting its frames as one second's would show hundreds of fps.
    let last = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      const frames = screen?.takeFrameCount() ?? 0;
      setFps(Math.min(120, Math.round((frames * 1000) / Math.max(1, now - last))));
      last = now;
    }, 1000);

    return () => {
      closed = true;
      clearInterval(timer);
      ws?.close();
      screen?.close();
    };
  }, [device.udid, inputSession, supported, attempt]);

  // A stream that stays up resets the back-off; one picture does not, or a device that shows a
  // frame and drops again would be retried every second for good.
  useEffect(() => {
    if (state !== 'streaming') return;
    const timer = setTimeout(() => {
      failures.current = 0;
    }, STREAM_STABLE_MS);
    return () => clearTimeout(timer);
  }, [state]);

  // A stream that ended or failed is opened again after a back-off. The countdown stands still
  // while the tab is hidden: a forgotten tab does not keep restarting the device's capture.
  useEffect(() => {
    if ((state !== 'ended' && state !== 'error') || unsupported) {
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
  }, [state, unsupported]);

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
        const outcome = await takeControl(device.udid, { manual: mayStartManual(me, signIn) });
        if (outcome.ok) {
          setControlManual(outcome.manual);
          setControl(outcome.sessionId);
        } else setMessage(outcome.reason);
      }
    } finally {
      setBusy(false);
      setTimeout(onChanged, 500);
      // The lease and the device's state settle a moment later.
      setTimeout(onChanged, 2500);
    }
  };

  // A screenshot belongs to the control session it was taken under, as does a clipboard read.
  useEffect(() => {
    setShot(null);
    setClip(null);
  }, [control]);
  // When control was taken, for the "held for" note.
  const [heldSince, setHeldSince] = useState<number | null>(null);
  useEffect(() => {
    setHeldSince(control ? Date.now() : null);
    if (!control) setConfirmRelease(false);
  }, [control]);

  // Take control is a manual session: no history unless the tester keeps it. One this tab just
  // took starts unkept; it is kept by Keep or by storing evidence here (a screenshot). The Hub is
  // asked only for its grace period, never the keep route just to ask (that would keep it).
  const [kept, setKept] = useState<{ reason: string | null } | null>(null);
  /** The held session is manual: only then is there anything to keep, or a line about it. */
  const [controlManual, setControlManual] = useState(false);
  const [graceHours, setGraceHours] = useState<number | null>(null);
  const [keeping, setKeeping] = useState(false);
  const [keepError, setKeepError] = useState<string | null>(null);
  /** The session held now, for answers that arrive after control changed. */
  const controlRef = useRef(control);
  controlRef.current = control;
  useEffect(() => {
    setKept(null);
    setKeepError(null);
    if (!control || !controlManual) return;
    let live = true;
    fetchRecentManualSessions()
      .then((r) => live && setGraceHours(r.graceHours))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [control, controlManual]);
  /** The tester's own storing action succeeded: the Hub kept the session for that reason. */
  // Only for the session still held: an answer that arrives after control changed is another's.
  const keptBy = (sessionId: string, reason: string) => {
    if (controlRef.current === sessionId) setKept((k) => k ?? { reason });
  };
  const keepNow = async () => {
    if (!control) return;
    const sessionId = control;
    setKeeping(true);
    setKeepError(null);
    try {
      const answer = await keepSession(sessionId);
      if (controlRef.current === sessionId) setKept({ reason: answer.keptReason });
    } catch (err) {
      if (controlRef.current === sessionId) {
        setKeepError(failureWords(err, 'The session could not be kept'));
      }
    } finally {
      setKeeping(false);
    }
  };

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
      keptBy(control, 'screenshot');
      setShot({ id: taken.id, name: taken.name ?? 'screenshot.png' });
      // A preview from the same signed link a download uses; none if it cannot be made.
      artifactDownloadUrl(taken.id)
        .then((url) => setShot((s) => (s && s.id === taken.id ? { ...s, url } : s)))
        .catch(() => undefined);
    } catch (err: any) {
      setMessage(failureWords(err, 'The screenshot failed'));
      // The Hub keeps the session before the Node captures, so a failed capture may still have
      // kept it: no longer among the caller's unkept sessions means kept.
      const sessionId = control;
      if (controlManual) {
        fetchRecentManualSessions()
          .then((r) => {
            if (controlRef.current === sessionId && keptStateOf(sessionId, r.sessions).kept) {
              setKept((k) => k ?? { reason: null });
            }
          })
          .catch(() => undefined);
      }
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

  const point = (e: { clientX: number; clientY: number }) => {
    const canvas = canvasRef.current!;
    const rect = canvas.getBoundingClientRect();
    return {
      x: Math.round(((e.clientX - rect.left) * canvas.width) / rect.width),
      y: Math.round(((e.clientY - rect.top) * canvas.height) / rect.height),
    };
  };
  const pressed = useRef(false);
  const screenChanged = useRef<() => void>(() => {});
  screenChanged.current = () => inspector.screenChanged();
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
  // A native listener: React's wheel handler is passive, so the page would scroll as well.
  const wheelOn = !!inputSession && !selecting && deviceCan(device, 'screen.scroll', false);
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !wheelOn) return;
    let pending = { dx: 0, dy: 0 };
    let at = { x: 0, y: 0 };
    let frame = 0;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey) return; // the browser's own zoom
      e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      at = {
        x: Math.round(((e.clientX - rect.left) * canvas.width) / rect.width),
        y: Math.round(((e.clientY - rect.top) * canvas.height) / rect.height),
      };
      pending = addWheel(pending, e);
      // A trackpad fires many times a frame; the device is told once.
      frame ||= requestAnimationFrame(() => {
        frame = 0;
        send({ t: 'scroll', ...at, ...pending });
        pending = { dx: 0, dy: 0 };
        screenChanged.current();
      });
    };
    canvas.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      canvas.removeEventListener('wheel', onWheel);
      cancelAnimationFrame(frame);
    };
  }, [wheelOn, send]);
  // The browser's own paste event: no clipboard permission, and Ctrl or Cmd+V is never taken.
  const onPaste = (e: React.ClipboardEvent<HTMLCanvasElement>) => {
    if (!inputSession || selecting || !deviceCan(device, 'screen.paste', false)) return;
    const s = e.clipboardData.getData('text/plain');
    if (!s) return;
    e.preventDefault();
    if ([...s].length > PASTE_MAX_CHARS) {
      toast('Too long to paste: at most 5,000 characters', 'error');
      return;
    }
    send({ t: 'paste', s });
    inspector.screenChanged();
  };
  const onKeyDown = (e: React.KeyboardEvent<HTMLCanvasElement>) => {
    if (!inputSession || selecting || e.metaKey || e.ctrlKey) return;
    const code = deviceKey(e, device.platform !== 'ios');
    if (code !== null) send({ t: 'key', code });
    else if (e.key.length === 1) send({ t: 'text', s: e.key });
    else return;
    e.preventDefault();
  };

  const statusText: Record<ViewerState, string> = {
    connecting: 'Connecting…',
    starting: 'Starting the device stream…',
    streaming: `${fps} fps`,
    ended: 'Stream ended',
    error: 'Not connected',
  };

  const canInput = deviceCan(device, 'screen.input', true);
  // Before devices reported capabilities only Android Nodes took stills (STR-011).
  const canScreenshot = deviceCan(device, 'device.screenshot', device.platform !== 'ios');
  // Only Nodes that report these offer them (ADR-0029).
  const canClipboard = deviceCan(device, 'device.clipboard', false);
  const canLogs = deviceCan(device, 'device.logs.open', false);
  // Said wherever Tab goes to the phone, so a keyboard user knows the way out.
  const leave = device.platform === 'ios' ? '' : ' Shift+Tab leaves the screen.';
  const hint = inspector.starting
    ? attaching
      ? 'Attaching to the running test.'
      : 'Starting an Appium session on the device. A first session can take a minute or more.'
    : attached
      ? 'Attached to a running test — read only. Click the screen to pick an element; nothing is sent to the device.'
      : inspecting
        ? selecting
          ? 'Inspecting. Click the screen to pick an element.'
          : `Inspecting. Clicks and keys go to the device.${leave}`
        : control
          ? canInput
            ? deviceCan(device, 'screen.paste', false)
              ? `You are in control. Click, drag or scroll on the screen; type or paste text.${leave}`
              : `You are in control. Click and drag on the screen; type to send text.${leave}`
            : 'You hold this device. Its Node cannot send touches or keys to it.'
          : mayControl
            ? 'View only. Nothing you do here reaches the device.'
            : 'View only. Your role can watch but not control devices.';

  const mode: 'view' | 'control' | 'inspect' = control
    ? 'control'
    : inspecting
      ? 'inspect'
      : 'view';
  const focus = mode !== 'view';
  useEffect(() => {
    onFocus(focus);
    return () => onFocus(false);
  }, [focus, onFocus]);
  const [tab, setTab] = useState<'tools' | 'logs'>('tools');
  const [text, setText] = useState('');
  const [rotating, setRotating] = useState(false);
  const [confirmRelease, setConfirmRelease] = useState(false);
  const pendingMode = useRef<'view' | 'control' | 'inspect'>('view');
  // The mode buttons: Control and Inspect are separate sessions, so changing between them lets
  // go of one before taking the other.
  const chooseMode = async (next: 'view' | 'control' | 'inspect', confirmed = false) => {
    if (next === mode || busy || inspector.starting) return;
    // Leaving Control gives the lease back: someone else may take the device at once, so a
    // click on Watch or Inspect asks first.
    if (control && !confirmed) {
      setConfirmRelease(true);
      pendingMode.current = next;
      return;
    }
    setConfirmRelease(false);
    if (next === 'view') {
      if (control) await toggleControl();
      else await inspector.stop();
    } else if (next === 'control') {
      if (inspecting) await inspector.stop();
      await toggleControl();
    } else {
      if (control) await toggleControl();
      await inspector.start();
    }
  };
  const sendText = () => {
    if (!text || !inputSession) return;
    send({ t: 'text', s: text });
    setText('');
    inspector.screenChanged();
  };

  const ended = state === 'ended' || state === 'error';
  const banner = message ?? (!inspecting ? inspector.error : null);
  const showBanner = ended || focus || !!banner || inspector.starting || !mayControl;
  const keys: [string, number][] = !canInput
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
        ];
  const KEY_ICON: Record<string, typeof Home> = {
    Back: ArrowLeft,
    Home,
    Recents: Square,
    'App switcher': Square,
    'Volume down': Volume1,
    'Volume up': Volume2,
    Power,
  };
  const rotatable = canRotate(device.capabilities ?? null, !!control);
  const rotate = async () => {
    if (!control || rotating) return;
    setRotating(true);
    try {
      const answer = await configureSessionDevice(control, {
        orientation: rotateTarget(picture.width, picture.height),
      });
      const note = rotationNote(answer);
      if (note) toast(note);
      inspector.screenChanged();
    } catch (err) {
      const e = err as { code?: string; message?: string };
      toast(
        e.code ? configErrorText(e.code) : (e.message ?? 'Could not rotate the device'),
        'error',
      );
    } finally {
      setRotating(false);
    }
  };
  const osLabel = device.platform === 'ios' ? 'iOS' : 'Android';
  const toolBtn =
    'flex w-full items-center gap-3 border-b border-line px-3 py-2.5 text-left transition-colors duration-150 ease-out last:border-b-0 hover:bg-canvas disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent';

  const tool = (
    Ic: typeof Camera,
    label: string,
    note: string,
    onClick: () => void,
    disabled: boolean,
    title?: string,
  ) => (
    <button
      key={label}
      type="button"
      disabled={disabled}
      onClick={onClick}
      title={title}
      className={toolBtn}
    >
      <span className="grid h-8 w-8 flex-none place-items-center rounded-control bg-inset text-text-secondary">
        <Ic size={16} aria-hidden="true" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium text-ink">{label}</span>
        <span className="block truncate text-xs leading-4 text-text-muted">{note}</span>
      </span>
    </button>
  );
  const group = (title: string, items: ReactNode[]) =>
    items.length > 0 && (
      <div>
        <div className="mb-1.5 text-xs font-medium text-text-muted">{title}</div>
        <div className="overflow-hidden rounded-control border border-line">{items}</div>
      </div>
    );

  return (
    <>
      <section
        aria-label="Device"
        // From 1024px the stage is as wide as the picture and its keys, not the room left over. A
        // row with less room narrows the stage (down to its minimum) before it narrows the tools.
        // Below 1280px the list, this minimum and the tools' basis are all smaller: together they
        // must fit the 742px a 1024px window leaves beside the sidebar, or the tools are cut off.
        // Not while inspecting: the list folds away then, the read-only mode switch needs the
        // 440px, and the inspector keeps its own basis.
        style={{ '--stage-w': `${stageWidth(picture, stageH)}px` } as React.CSSProperties}
        className={`flex min-h-[560px] lg:min-h-0 min-w-0 flex-1 flex-col lg:grow-0 lg:shrink-[999] lg:basis-[var(--stage-w)] ${
          inspecting
            ? 'lg:min-w-[min(440px,60%)]'
            : 'lg:min-w-[min(300px,60%)] xl:min-w-[min(440px,60%)]'
        }`}
      >
        <div className="flex min-h-14 flex-none flex-wrap items-center gap-x-4 gap-y-2 border-b border-line px-4 py-2">
          <div className="min-w-0 flex-1 basis-40">
            <div className="flex items-center gap-2">
              <h2 className="m-0 truncate text-[15px] font-semibold text-ink">
                {device.name ?? device.udid}
              </h2>
              {state === 'streaming' ? (
                <Status tone="ok" size="sm">
                  Live
                </Status>
              ) : ended ? (
                <Status tone="off" size="sm">
                  {statusText[state]}
                </Status>
              ) : (
                <Status tone="warn" size="sm">
                  {statusText[state]}
                </Status>
              )}
            </div>
            <div className="truncate text-xs leading-4 text-text-muted">
              {osLabel} {device.osVersion} · <span className="mono text-xs">{device.udid}</span>
            </div>
          </div>
          <div className="ml-auto flex flex-wrap items-center gap-2">
            {can('streams:share') && <ShareViewLink udid={device.udid} />}
            {mayControl && (
              <div
                role="group"
                aria-label="Mode"
                className="inline-flex h-9 items-center rounded-control border border-line bg-inset p-0.5"
              >
                {(
                  [
                    ['view', 'Watch', Eye],
                    ['control', 'Control', MousePointerClick],
                    ['inspect', 'Inspect', ScanSearch],
                  ] as const
                ).map(([key, label, Ic]) => {
                  const active = mode === key;
                  return (
                    <button
                      key={key}
                      type="button"
                      aria-pressed={active}
                      disabled={
                        busy ||
                        inspector.starting ||
                        (ended && key !== 'view') ||
                        // The device belongs to the running test: detach (Watch) first.
                        (attached && key !== 'view')
                      }
                      title={
                        attached && key !== 'view'
                          ? 'The device belongs to the running test. Watch detaches first.'
                          : undefined
                      }
                      onClick={() => void chooseMode(key)}
                      className={`flex h-full items-center gap-1.5 whitespace-nowrap rounded px-2.5 text-xs font-medium transition-colors duration-150 ease-out disabled:cursor-not-allowed disabled:opacity-40 ${
                        active
                          ? key === 'control'
                            ? 'bg-brand text-on-brand'
                            : 'bg-raised text-ink'
                          : 'text-text-secondary hover:text-ink'
                      }`}
                      style={
                        active && key !== 'control'
                          ? { boxShadow: '0 0 0 1px var(--line-control)' }
                          : undefined
                      }
                    >
                      <Ic size={14} aria-hidden="true" />
                      {inspector.starting && key === 'inspect' && !attaching
                        ? 'Starting…'
                        : attached && key === 'inspect'
                          ? 'Inspect (read only)'
                          : label}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {showBanner && (
          <div
            role="status"
            className="flex flex-none flex-wrap items-center gap-x-3 gap-y-1 border-b border-line px-4 py-2 text-xs"
            style={{
              background:
                ended || banner
                  ? 'color-mix(in srgb, var(--state-warn) 8%, var(--surface-raised))'
                  : control
                    ? 'var(--brand-soft)'
                    : 'var(--surface-canvas)',
              color: control && !ended && !banner ? 'var(--brand-ink)' : 'var(--text-secondary)',
            }}
          >
            {ended || banner ? (
              <IconAlert size={14} style={{ color: 'var(--state-warn-text)' }} />
            ) : control ? (
              <CircleDot size={14} aria-hidden="true" />
            ) : (
              <ScanSearch size={14} aria-hidden="true" />
            )}
            <span className="min-w-[12rem] flex-1 basis-60">
              {confirmRelease
                ? 'Release control? Your session ends and anyone can take the device.'
                : (banner ??
                  (ended ? 'The stream ended. It reconnects on its own, or reconnect now.' : hint))}
            </span>
            {control && !ended && !confirmRelease && <Held since={heldSince} />}
            {confirmRelease && control ? (
              <span className="flex gap-2">
                <Btn
                  type="button"
                  variant="primary"
                  size="sm"
                  disabled={busy}
                  onClick={() => void chooseMode(pendingMode.current, true)}
                >
                  Release
                </Btn>
                <Btn
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => setConfirmRelease(false)}
                >
                  Keep control
                </Btn>
              </span>
            ) : ended ? (
              <>
                {retryIn !== null && (
                  <span className="tabnum whitespace-nowrap text-text-muted">
                    {/* The ticking number would be read out every second in the live region. */}
                    <span aria-hidden="true">Reconnecting in {retryIn} s</span>
                    <span className="sr-only">Reconnecting automatically</span>
                  </span>
                )}
                <Btn type="button" variant="primary" size="sm" onClick={reconnectNow}>
                  Reconnect now
                </Btn>
              </>
            ) : inspecting ? (
              <Btn
                type="button"
                variant="secondary"
                size="sm"
                disabled={busy || inspector.starting}
                onClick={() => void chooseMode('view')}
              >
                {attached ? 'Detach' : 'Stop inspecting'}
              </Btn>
            ) : null}
          </div>
        )}

        {!supported ? (
          <div className="p-6">
            <FieldError style={{ fontSize: 14, lineHeight: '20px' }}>
              {liveVideoUnavailableHere()}
            </FieldError>
          </div>
        ) : (
          <div
            ref={stageRef}
            className={`relative flex min-h-0 flex-1 flex-col items-center justify-center gap-4 overflow-hidden bg-rail px-4 pt-4 sm:flex-row transition-shadow duration-200 ${
              mode === 'view' && mayControl && !ended ? 'pb-16' : 'pb-4'
            }`}
            style={control ? { boxShadow: 'inset 0 0 0 2px var(--brand)' } : undefined}
          >
            {/* The inset frame lives on this wrapper: a border or padding on the canvas itself
              would skew the pointer-to-device mapping in point(). */}
            <div
              className="min-w-0 rounded-[30px] border border-white/10 bg-rail-2"
              style={{
                padding: 10,
                outline: inputSession ? '2px solid rgba(255,255,255,0.8)' : 'none',
                outlineOffset: 3,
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
                  onPaste={onPaste}
                  style={{
                    display: 'block',
                    // The frame around the canvas adds 22px; the phone fits the stage, so nothing
                    // above or below it is covered.
                    // Only maximums, so the canvas keeps the picture's shape in either orientation
                    // and point() maps it without letterbox bars.
                    maxHeight: canvasMaxHeight(stageH, focus),
                    maxWidth: '100%',
                    borderRadius: 20,
                    background: 'var(--rail)',
                    cursor: selecting ? 'pointer' : inputSession ? 'crosshair' : 'default',
                    touchAction: 'none',
                  }}
                />
                {inspecting && <InspectorOverlay inspector={inspector} shown={shown} />}
              </div>
            </div>
            {/* Hardware keys sit beside the phone, where they are on a real one. */}
            {(keys.length > 0 || rotatable) && (
              <div
                role="group"
                aria-label="Hardware keys"
                className="flex shrink-0 flex-wrap items-center justify-center gap-1 rounded-card border border-white/10 bg-rail-2 p-1 sm:flex-col"
              >
                {keys.map(([label, code]) => {
                  const Ic = KEY_ICON[label] ?? Square;
                  return (
                    <button
                      key={label}
                      type="button"
                      disabled={!inputSession}
                      aria-label={label}
                      title={inputSession ? label : `${label}: take control to use`}
                      onClick={() => {
                        send({ t: 'key', code });
                        inspector.screenChanged();
                      }}
                      className="grid h-9 w-9 place-items-center rounded-control text-rail-ink transition-colors duration-150 ease-out hover:bg-white/10 hover:text-white disabled:opacity-35 disabled:hover:bg-transparent"
                    >
                      <Ic size={16} aria-hidden="true" />
                    </button>
                  );
                })}
                {rotatable && (
                  <button
                    type="button"
                    disabled={rotating}
                    aria-label="Rotate"
                    title="Rotate"
                    onClick={() => void rotate()}
                    className="grid h-9 w-9 place-items-center rounded-control text-rail-ink transition-colors duration-150 ease-out hover:bg-white/10 hover:text-white disabled:opacity-35 disabled:hover:bg-transparent"
                  >
                    <RotateCw size={16} aria-hidden="true" />
                  </button>
                )}
              </div>
            )}
            {mode === 'view' && mayControl && !ended && (
              <button
                type="button"
                onClick={() => void chooseMode('control')}
                disabled={busy}
                className="absolute bottom-4 left-1/2 inline-flex h-9 -translate-x-1/2 items-center gap-2 whitespace-nowrap rounded-control bg-white px-3.5 text-[13px] font-medium text-rail shadow-lg transition-colors duration-150 ease-out hover:bg-white/90 disabled:opacity-50"
              >
                <MousePointerClick size={16} aria-hidden="true" />
                Take control
              </button>
            )}
          </div>
        )}

        {/* Stream health */}
        <div className="flex flex-none flex-wrap items-center gap-x-5 gap-y-1 border-t border-rail-line bg-rail px-4 py-2 mono text-xs tabnum text-rail-muted">
          <span className="inline-flex items-center gap-1.5">
            <span
              aria-hidden="true"
              className="h-1.5 w-1.5 rounded-full"
              style={{
                background: state === 'streaming' ? 'var(--state-ok)' : 'var(--rail-muted)',
              }}
            />
            {state === 'streaming' ? 'Streaming' : statusText[state]}
          </span>
          {state === 'streaming' && <span>{statusText.streaming}</span>}
          {size && <span>{`${size.w}×${size.h}`}</span>}
          {device.viewers > 0 && (
            <span className="ml-auto inline-flex items-center gap-1.5">
              <Eye size={12} aria-hidden="true" />
              {device.viewers} watching
            </span>
          )}
        </div>
      </section>

      <aside
        aria-label={inspecting ? 'Inspector' : 'Tools'}
        className={`flex flex-none flex-col max-h-[60vh] lg:max-h-none border-t lg:border-t-0 lg:border-l border-line lg:min-w-0 lg:flex-1 ${
          inspecting ? 'lg:basis-[480px]' : 'lg:basis-[240px] xl:basis-[288px]'
        }`}
      >
        {inspecting ? (
          <div className="flex-1 min-h-0 overflow-y-auto p-4 flex flex-col">
            <InspectorPanel inspector={inspector} onOpenApps={() => setAppsOpen(true)} />
          </div>
        ) : (
          <>
            <div
              role="tablist"
              aria-label="Tools"
              className="flex h-14 flex-none items-end gap-1 border-b border-line px-3"
            >
              {(
                [['tools', 'Tools'], ...(canLogs ? [['logs', 'Device log']] : [])] as [
                  typeof tab,
                  string,
                ][]
              ).map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  role="tab"
                  aria-selected={tab === k}
                  onClick={() => setTab(k)}
                  className={`relative flex h-12 items-center px-2.5 text-sm font-medium transition-colors duration-150 ease-out ${
                    tab === k ? 'text-ink' : 'text-text-muted hover:text-ink'
                  }`}
                >
                  {label}
                  {tab === k && (
                    <span className="absolute inset-x-2 bottom-0 h-0.5 rounded-full bg-ink" />
                  )}
                </button>
              ))}
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto p-4">
              {tab === 'logs' && canLogs ? (
                control ? (
                  <DeviceLogPanel sessionId={control} platform={device.platform ?? 'android'} />
                ) : (
                  <p className="m-0 py-8 text-center text-xs leading-5 text-text-muted">
                    The device log appears while you hold the device.
                  </p>
                )
              ) : (
                <div className="flex flex-col gap-5">
                  <section>
                    <div className="mb-1 text-xs font-medium text-text-muted">Session</div>
                    <dl className="m-0">
                      {(
                        [
                          ['Controller', control ? 'You' : inspecting ? 'Inspector' : 'Nobody'],
                          ['Session', inputSession ? inputSession.slice(0, 8) : 'None'],
                          ['Node', device.nodeName ?? 'unknown'],
                        ] as const
                      ).map(([k, v]) => (
                        <div
                          key={k}
                          className="flex items-center justify-between gap-3 border-b border-line py-2 last:border-b-0"
                        >
                          <dt className="text-sm text-text-muted">{k}</dt>
                          <dd
                            className={`m-0 truncate text-sm font-medium ${k !== 'Controller' ? 'mono text-xs' : ''}`}
                          >
                            {v}
                          </dd>
                        </div>
                      ))}
                    </dl>
                    {control && controlManual && (
                      <div
                        role="status"
                        className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-control border border-line px-3 py-2"
                      >
                        <span className="min-w-0 flex-1 basis-40 text-xs leading-5 text-text-secondary">
                          {kept ? keptLine(kept.reason) : unkeptLine(graceHours)}
                        </span>
                        {!kept && (
                          <Btn
                            type="button"
                            variant="secondary"
                            size="sm"
                            disabled={keeping}
                            title="Keep this session in Sessions, with anything stored under it"
                            onClick={() => void keepNow()}
                          >
                            {keeping ? 'Keeping…' : 'Keep'}
                          </Btn>
                        )}
                        {keepError && (
                          <FieldError style={{ flexBasis: '100%' }}>{keepError}</FieldError>
                        )}
                      </div>
                    )}
                  </section>
                  {!control && mayControl && (
                    <p className="m-0 rounded-control bg-inset px-3 py-2.5 text-xs leading-5 text-text-muted">
                      Take control to capture, manage apps or send text.
                    </p>
                  )}
                  {group(
                    'Capture',
                    [
                      canScreenshot &&
                        tool(
                          Camera,
                          shooting ? 'Taking…' : 'Screenshot',
                          'Saved to this session',
                          () => void screenshot(),
                          !control || shooting,
                          withKeepNotice(
                            'Save a still of the screen to this session',
                            !!control && controlManual && !kept,
                          ),
                        ),
                      control &&
                        can('artifacts:read') &&
                        tool(
                          Download,
                          reporting ? 'Building…' : 'Bug report (60 s)',
                          'Commands, screenshots and logs as a ZIP',
                          () => void bugReport(),
                          reporting,
                          "A ZIP of this session's last 60 seconds: commands, screenshots, logs and where the recording is",
                        ),
                    ].filter(Boolean) as ReactNode[],
                  )}
                  {group(
                    'Device',
                    [
                      control &&
                        can('devices:control') &&
                        (device.platform === 'android' || device.platform === 'ios') &&
                        tool(
                          LayoutGrid,
                          'Apps',
                          'Install, open, close or remove',
                          () => setAppsOpen(true),
                          false,
                          'Install, open, close or remove a library app on this device',
                        ),
                      canClipboard &&
                        tool(
                          Clipboard,
                          reading ? 'Reading…' : 'Read clipboard',
                          'Shown here, never stored',
                          () => void clipboard(),
                          !control || reading,
                        ),
                    ].filter(Boolean) as ReactNode[],
                  )}
                  {control && can('devices:control') && (
                    <div>
                      <div className="mb-1.5 text-xs font-medium text-text-muted">
                        Device settings
                      </div>
                      <DeviceSettingsPanel sessionId={control} capabilities={device.capabilities} />
                    </div>
                  )}
                  {control && can('devices:control') && (
                    <div>
                      <div className="mb-1.5 text-xs font-medium text-text-muted">Network</div>
                      <NetworkControlPanel
                        sessionId={control}
                        capabilities={device.capabilities}
                        deviceType={device.deviceType}
                      />
                    </div>
                  )}
                  {canInput && (
                    <div>
                      <div className="mb-1.5 text-xs font-medium text-text-muted">Send text</div>
                      <form
                        className="flex gap-2"
                        onSubmit={(e) => {
                          e.preventDefault();
                          sendText();
                        }}
                      >
                        <label
                          className={`flex h-8 min-w-0 flex-1 items-center gap-2 rounded-control border border-line-control bg-raised px-2.5 text-text-muted focus-within:border-line-control-strong ${
                            inputSession ? '' : 'opacity-45'
                          }`}
                        >
                          <KeyboardIcon size={14} aria-hidden="true" />
                          <input
                            aria-label="Text to send to the focused field"
                            placeholder="Type into the focused field"
                            value={text}
                            disabled={!inputSession}
                            onChange={(e) => setText(e.target.value)}
                            className="min-w-0 flex-1 border-0 bg-transparent text-sm text-ink outline-none placeholder:text-text-placeholder disabled:cursor-not-allowed"
                          />
                        </label>
                        <Btn
                          type="submit"
                          variant="secondary"
                          size="md"
                          disabled={!inputSession || !text}
                        >
                          Send
                        </Btn>
                      </form>
                    </div>
                  )}
                  {shot && (
                    <div
                      role="status"
                      className="flex items-center gap-3 rounded-control border border-line p-2 text-xs text-text-secondary"
                    >
                      {shot.url && (
                        <img
                          src={shot.url}
                          alt="The screenshot just taken"
                          className="h-16 w-9 flex-none rounded-[4px] border border-line object-cover object-top"
                        />
                      )}
                      <span className="min-w-0 flex-1 truncate">
                        Saved <span className="mono">{shot.name}</span> to this session
                      </span>
                      <Btn
                        variant="secondary"
                        size="sm"
                        icon={<IconDownload size={16} />}
                        onClick={downloadShot}
                      >
                        Download
                      </Btn>
                    </div>
                  )}
                  {clip && (
                    <div role="status" className="rounded-control border border-line p-3">
                      <div className="mb-1 flex items-center text-xs text-text-muted">
                        <span>Device clipboard{clip.truncated ? ' (first 64 KB)' : ''}</span>
                        <span className="ml-auto flex gap-1">
                          {clip.text && (
                            <Btn
                              variant="secondary"
                              size="sm"
                              onClick={() => void navigator.clipboard?.writeText(clip.text)}
                            >
                              Copy
                            </Btn>
                          )}
                          <Btn variant="secondary" size="sm" onClick={() => setClip(null)}>
                            Hide
                          </Btn>
                        </span>
                      </div>
                      {clip.text ? (
                        <pre className="mono m-0 max-h-40 overflow-auto whitespace-pre-wrap break-words text-xs leading-[18px] text-ink">
                          {clip.text}
                        </pre>
                      ) : (
                        <span className="text-sm text-text-muted">The clipboard is empty.</span>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          </>
        )}
      </aside>
      {appsOpen && appsSession && (device.platform === 'android' || device.platform === 'ios') && (
        <DeviceAppsDialog
          sessionId={appsSession}
          platform={device.platform}
          deviceType={device.deviceType}
          deviceName={device.name ?? device.udid}
          onClose={() => setAppsOpen(false)}
          onChanged={() => inspector.screenChanged()}
        />
      )}
    </>
  );
}

/** How long control has been held, ticking each second. */
function Held({ since }: { since: number | null }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  if (since === null) return null;
  const s = Math.max(0, Math.floor((now - since) / 1000));
  return (
    <span className="hidden sm:inline whitespace-nowrap tabnum opacity-80">
      Held {String(Math.floor(s / 60)).padStart(2, '0')}:{String(s % 60).padStart(2, '0')} · others
      see view only
    </span>
  );
}
