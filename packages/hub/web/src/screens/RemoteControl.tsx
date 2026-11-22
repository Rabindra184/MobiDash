import { useCallback, useEffect, useRef, useState } from 'react';
import { Btn, Panel, Platform as PlatformBadge, StatusDot, Tag } from '../primitives';
import {
  fetchFarmDevices,
  releaseControl,
  renewControl,
  screenUrl,
  takeControl,
  useResource,
} from '../api';
import type { FarmDevice } from '../api';
import { useMe } from '../LoginGate';

// Android key codes.
const KEY_BACK = 4;
const KEY_HOME = 3;
const KEY_RECENTS = 187;
const KEY_DEL = 67;
const KEY_ENTER = 66;

const STATE_COLOR: Record<string, string> = {
  AVAILABLE: 'var(--pass)',
  RESERVED: 'var(--acc-400)',
  LEASED: 'var(--warn)',
  EXECUTING: 'var(--warn)',
  DISCONNECTED: 'var(--fg-3)',
  MAINTENANCE: 'var(--fg-3)',
  QUARANTINED: 'var(--fail)',
};

const PLATFORM_LABEL: Record<string, string> = { android: 'Android', ios: 'iOS' };

const viewable = (d: FarmDevice) =>
  d.nodeOnline &&
  (d.platform === 'android' || d.platform === 'ios') &&
  !['DISCONNECTED', 'RECOVERING', 'DISCOVERED'].includes(d.state);

export const RemoteControlScreen = () => {
  const { data: devices, refetch } = useResource(fetchFarmDevices);
  const [selected, setSelected] = useState<string | null>(
    () => localStorage.getItem('xenon.remote.udid') || null,
  );
  const device = devices.find((d) => d.udid === selected) ?? null;

  useEffect(() => {
    if (selected) localStorage.setItem('xenon.remote.udid', selected);
  }, [selected]);

  return (
    <div style={{ flex: 1, overflow: 'auto', padding: 16, display: 'flex', gap: 16, minHeight: 0 }}>
      <Panel
        title="Devices"
        subtitle={`${devices.filter(viewable).length} viewable`}
        style={{ width: 300, flex: 'none', alignSelf: 'flex-start' }}
        noPad
      >
        {devices.length === 0 && (
          <div style={{ padding: 16, fontSize: 12, color: 'var(--fg-2)' }}>
            No devices. Start a Node agent and connect a phone.
          </div>
        )}
        {devices.map((d) => (
          <button
            key={d.id}
            onClick={() => setSelected(d.udid)}
            disabled={!viewable(d)}
            style={{
              display: 'flex',
              width: '100%',
              gap: 10,
              alignItems: 'center',
              padding: '10px 14px',
              textAlign: 'left',
              background: d.udid === selected ? 'var(--bg-3)' : 'transparent',
              borderTop: '1px solid var(--line-1)',
              opacity: viewable(d) ? 1 : 0.5,
              cursor: viewable(d) ? 'pointer' : 'not-allowed',
            }}
          >
            <StatusDot color={STATE_COLOR[d.state] ?? 'var(--fg-2)'} />
            <div style={{ flex: 1, minWidth: 0 }}>
              <div
                style={{
                  fontSize: 13,
                  color: 'var(--fg-0)',
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                }}
              >
                {d.name ?? d.udid}
              </div>
              <div style={{ fontSize: 11, color: 'var(--fg-2)' }}>
                {PLATFORM_LABEL[d.platform ?? ''] ?? d.platform} {d.osVersion} ·{' '}
                {d.nodeName ?? 'unknown node'}
              </div>
            </div>
            <Tag tone={d.state === 'AVAILABLE' ? 'accent' : 'muted'}>{d.state.toLowerCase()}</Tag>
          </button>
        ))}
      </Panel>

      {device && viewable(device) ? (
        <DeviceViewer key={device.udid} device={device} onChanged={refetch} />
      ) : (
        <div
          style={{
            flex: 1,
            display: 'grid',
            placeItems: 'center',
            color: 'var(--fg-2)',
            fontSize: 13,
          }}
        >
          {device ? 'This device cannot be viewed right now.' : 'Pick a device to see its screen.'}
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
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const supported = typeof window !== 'undefined' && 'VideoDecoder' in window;
  // Control leases a session and sends input: hidden without both permissions (the Hub enforces).
  const { can } = useMe();
  const mayControl = can('devices:control') && can('sessions:create');

  // The stream: reconnects when control is taken or released, so the Hub knows the session.
  useEffect(() => {
    if (!supported) return;
    const canvas = canvasRef.current!;
    const ctx = canvas.getContext('2d')!;
    let decoder: VideoDecoder | null = null;
    let config: Uint8Array | null = null;
    let needKey = true;
    let shown = 0;
    let closed = false;

    const codecFromSps = (u8: Uint8Array) => {
      const hex = (b: number) => b.toString(16).padStart(2, '0');
      for (let i = 0; i + 7 < u8.length; i++) {
        if (
          u8[i] === 0 &&
          u8[i + 1] === 0 &&
          u8[i + 2] === 0 &&
          u8[i + 3] === 1 &&
          (u8[i + 4] & 0x1f) === 7
        ) {
          return `avc1.${hex(u8[i + 5])}${hex(u8[i + 6])}${hex(u8[i + 7])}`;
        }
      }
      return 'avc1.42e01e';
    };
    const resetDecoder = () => {
      if (decoder && decoder.state !== 'closed') decoder.close();
      decoder = new VideoDecoder({
        output: (frame) => {
          if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
            canvas.width = frame.displayWidth;
            canvas.height = frame.displayHeight;
          }
          ctx.drawImage(frame, 0, 0);
          frame.close();
          shown++;
        },
        error: (e) => console.warn('decoder', e),
      });
      decoder.configure({ codec: codecFromSps(config!), optimizeForLatency: true });
      needKey = true;
    };

    const ws = new WebSocket(screenUrl(device.udid, control));
    ws.binaryType = 'arraybuffer';
    socketRef.current = ws;
    setState('connecting');
    setMessage(null);

    ws.onmessage = (event) => {
      if (typeof event.data === 'string') {
        const msg = JSON.parse(event.data);
        if (msg.type === 'status') setState(msg.state === 'streaming' ? 'streaming' : 'starting');
        else if (msg.type === 'meta') {
          setState('streaming');
          setSize({ w: msg.width, h: msg.height });
        } else if (msg.type === 'error') setMessage(msg.message);
        else if (msg.type === 'ended') {
          setState('ended');
          setMessage(msg.reason);
        }
        return;
      }
      const bytes = new Uint8Array(event.data);
      const flags = bytes[0];
      const pts = Number(new DataView(event.data).getBigUint64(1));
      const data = bytes.subarray(9);
      if (flags & 1) {
        config = data.slice();
        resetDecoder();
        return;
      }
      if (!decoder || !config) return;
      const key = (flags & 2) !== 0;
      if (needKey && !key) return;
      let payload = data;
      if (key) {
        payload = new Uint8Array(config.length + data.length);
        payload.set(config);
        payload.set(data, config.length);
        needKey = false;
      }
      decoder.decode(
        new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp: pts, data: payload }),
      );
    };
    ws.onerror = () => !closed && setState('error');
    ws.onclose = (e) => {
      if (closed) return;
      setState((s) => (s === 'ended' ? s : 'error'));
      if (e.code !== 1000) setMessage((m) => m ?? `Connection closed (${e.code})`);
    };
    const timer = setInterval(() => {
      setFps(shown);
      shown = 0;
    }, 1000);

    return () => {
      closed = true;
      clearInterval(timer);
      ws.close();
      if (decoder && decoder.state !== 'closed') decoder.close();
    };
  }, [device.udid, control, supported, attempt]);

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
    if (!control) return;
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
    lastSent.current = null;
  };
  const onKeyDown = (e: React.KeyboardEvent<HTMLCanvasElement>) => {
    if (!control || e.metaKey || e.ctrlKey) return;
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

  return (
    <Panel
      title={device.name ?? device.udid}
      subtitle={
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <PlatformBadge os={device.platform === 'ios' ? 'ios' : 'android'} />
          {statusText[state]}
          {device.viewers > 1 && ` · ${device.viewers} watching`}
        </span>
      }
      right={
        mayControl ? (
          <Btn
            variant={control ? 'outline' : 'primary'}
            size="sm"
            onClick={toggleControl}
            disabled={busy}
          >
            {control ? 'Release control' : 'Take control'}
          </Btn>
        ) : undefined
      }
      style={{ flex: 1, minWidth: 0, alignSelf: 'flex-start' }}
    >
      {!supported ? (
        <div style={{ padding: 16, fontSize: 13, color: 'var(--fail)' }}>
          This browser cannot decode the stream (WebCodecs is missing). Use a current Chrome, Edge
          or Safari.
        </div>
      ) : (
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: 12,
            padding: 12,
          }}
        >
          {(state === 'ended' || state === 'error') && (
            <Btn variant="secondary" size="sm" onClick={() => setAttempt((n) => n + 1)}>
              Reconnect
            </Btn>
          )}
          <div
            style={{ fontSize: 12, color: message ? 'var(--warn)' : 'var(--fg-2)', minHeight: 16 }}
          >
            {message ??
              (control
                ? 'You are in control. Click and drag on the screen.'
                : mayControl
                  ? 'View only. Take control to interact.'
                  : 'View only. Your role can watch but not control devices.')}
          </div>
          <canvas
            ref={canvasRef}
            tabIndex={0}
            aria-label={`Screen of ${device.name ?? device.udid}`}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
            onKeyDown={onKeyDown}
            style={{
              maxHeight: 'calc(100vh - 260px)',
              maxWidth: '100%',
              borderRadius: 14,
              background: '#000',
              outline: control ? '2px solid var(--acc-500)' : '1px solid var(--line-2)',
              cursor: control ? 'crosshair' : 'default',
              touchAction: 'none',
            }}
          />
          <div style={{ display: 'flex', gap: 8 }}>
            {(device.platform === 'ios'
              ? // iOS has no Back key; Recents opens the app switcher.
                [
                  ['Home', KEY_HOME],
                  ['App switcher', KEY_RECENTS],
                ]
              : [
                  ['Back', KEY_BACK],
                  ['Home', KEY_HOME],
                  ['Recents', KEY_RECENTS],
                ]
            ).map(([label, code]) => (
              <Btn
                key={label}
                variant="secondary"
                size="sm"
                disabled={!control}
                onClick={() => send({ t: 'key', code })}
              >
                {label}
              </Btn>
            ))}
          </div>
        </div>
      )}
    </Panel>
  );
}
