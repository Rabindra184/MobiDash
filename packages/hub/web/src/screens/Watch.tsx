import { useEffect, useRef, useState } from 'react';
import { screenSocketUrl } from '../api';
import { PRODUCT_NAME } from '../brand';
import { Btn, FieldError, IconAlert, Status } from '../primitives';
import {
  decodeScreen,
  decoderSupported,
  liveVideoUnavailableHere,
  streamTokenClaims,
} from '../screenStream';
import { reconnectDelayMs, STREAM_STABLE_MS } from '../reconnect';

type WatchState = 'connecting' | 'starting' | 'streaming' | 'ended' | 'error';

/**
 * `#/watch/<token>`: a share link (ADR-0015). Anyone with it sees one device's live screen, view
 * only, with no account and no sign-in; the token is the only credential and the Hub refuses it
 * once it expires or its minter loses access.
 */
export function WatchScreen({ token }: { token: string }) {
  const claims = streamTokenClaims(token);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [state, setState] = useState<WatchState>('connecting');
  const [message, setMessage] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  // Automatic reconnection (STR-008), as on Remote control: tries in a row without a picture, the
  // seconds before the next, and whether the Hub refused the link for good (4401).
  const failures = useRef(0);
  const [retryIn, setRetryIn] = useState<number | null>(null);
  const [refused, setRefused] = useState(false);
  // A link whose minter lost access is refused before the socket opens (1006, not 4401): after a
  // few in a row with no picture, stop trying on our own and leave it to "Reconnect now".
  const refusedUpgrades = useRef(0);
  const [auto, setAuto] = useState(true);
  const supported = decoderSupported();
  const expired = !!claims && Date.now() >= claims.exp;

  // Another link is another verdict: what the last one was refused for says nothing about it.
  useEffect(() => {
    failures.current = 0;
    refusedUpgrades.current = 0;
    setRefused(false);
    setAuto(true);
  }, [token]);

  useEffect(() => {
    if (!claims || !supported || expired) return;
    const ws = new WebSocket(screenSocketUrl(claims.udid, { token }));
    const screen = decodeScreen(ws, canvasRef.current!, (msg) => {
      if (msg.type === 'status') setState(msg.state === 'streaming' ? 'streaming' : 'starting');
      else if (msg.type === 'meta') {
        refusedUpgrades.current = 0;
        setState('streaming');
      } else if (msg.type === 'error') {
        if (msg.unsupported) setAuto(false);
        setMessage(msg.message ?? null);
      } else if (msg.type === 'ended') {
        setState('ended');
        setMessage(msg.reason ?? null);
      }
    });
    let closed = false;
    setState('connecting');
    setMessage(null);
    ws.onerror = () => !closed && setState('error');
    ws.onclose = (e) => {
      if (closed) return;
      setState((s) => (s === 'ended' ? s : 'error'));
      // 4401: the link expired or was revoked. 4409: the link is good but the device is offline.
      // 1006: the upgrade was refused (the link, or the Hub is not answering).
      if (e.code === 4401) {
        setRefused(true);
        setMessage('This link has expired or is no longer valid. Ask for a new one.');
      } else if (e.code === 4409) {
        refusedUpgrades.current = 0;
        setMessage('The device is offline right now. This page keeps trying.');
      } else if (e.code === 1006) {
        refusedUpgrades.current += 1;
        if (refusedUpgrades.current >= 3) setAuto(false);
        setMessage(
          'Could not open the screen: the link may have expired, or the device is offline. Try again or ask for a new link.',
        );
      } else if (e.code !== 1000) setMessage((m) => m ?? `Connection closed (${e.code})`);
    };
    return () => {
      closed = true;
      ws.close();
      screen.close();
    };
    // `claims` is derived from `token`.
  }, [token, supported, expired, attempt]);

  // A stream that stays up resets the back-off; one picture does not, or a screen that shows one
  // and drops again would be retried every second for good.
  useEffect(() => {
    if (state !== 'streaming') return;
    const timer = setTimeout(() => {
      failures.current = 0;
    }, STREAM_STABLE_MS);
    return () => clearTimeout(timer);
  }, [state]);

  // A dropped screen opens again after a back-off, paused while the tab is hidden; never once the
  // link has expired or the Hub refused it.
  useEffect(() => {
    if ((state !== 'ended' && state !== 'error') || refused || !auto || !claims) {
      setRetryIn(null);
      return;
    }
    let left = reconnectDelayMs(failures.current);
    setRetryIn(Math.ceil(left / 1000));
    const tick = setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      if (Date.now() >= claims.exp) {
        clearInterval(tick);
        setRetryIn(null);
        setRefused(true);
        setMessage('This link has expired. Ask for a new one.');
        return;
      }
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
    // `claims` is derived from `token`.
  }, [state, refused, auto, token]);

  const until = claims
    ? new Date(claims.exp).toLocaleString(undefined, {
        weekday: 'short',
        hour: '2-digit',
        minute: '2-digit',
      })
    : null;

  return (
    <div
      style={{
        minHeight: '100vh',
        background: 'var(--surface-canvas)',
        color: 'var(--text-primary)',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        gap: 16,
        padding: '24px 16px',
        boxSizing: 'border-box',
      }}
    >
      <header
        style={{
          width: '100%',
          maxWidth: 520,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
          <span style={{ fontSize: 16, fontWeight: 600, letterSpacing: '-0.32px' }}>
            {PRODUCT_NAME}
          </span>
          {claims && (
            <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              <span className="mono">{claims.udid}</span> · view only · until {until}
            </span>
          )}
        </div>
        {state === 'streaming' ? (
          <Status tone="busy" size="sm">
            Live
          </Status>
        ) : state === 'ended' || state === 'error' || expired || !claims || !supported ? (
          <Status tone="off" size="sm">
            Not connected
          </Status>
        ) : (
          <Status tone="warn" size="sm">
            Connecting…
          </Status>
        )}
      </header>

      {!claims ? (
        <FieldError>This link is not a valid view link.</FieldError>
      ) : expired ? (
        <FieldError>This link has expired. Ask for a new one.</FieldError>
      ) : !supported ? (
        <FieldError>{liveVideoUnavailableHere()}</FieldError>
      ) : (
        <>
          {message && (
            <div
              role="status"
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                gap: 8,
                fontSize: 14,
                color: 'var(--text-secondary)',
                maxWidth: 520,
              }}
            >
              <IconAlert size={16} style={{ color: 'var(--state-warn-text)' }} />
              <span style={{ flex: '1 1 220px', minWidth: 0 }}>{message}</span>
              {(state === 'ended' || state === 'error') && !refused && (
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
                  <Btn
                    type="button"
                    variant="secondary"
                    size="md"
                    onClick={() => {
                      failures.current = 0;
                      refusedUpgrades.current = 0;
                      setRefused(false);
                      setAuto(true);
                      setAttempt((n) => n + 1);
                    }}
                  >
                    Reconnect now
                  </Btn>
                </>
              )}
            </div>
          )}
          <div
            style={{
              padding: 12,
              background: 'var(--surface-inset)',
              border: '1px solid var(--line)',
              borderRadius: 12,
              lineHeight: 0,
              maxWidth: '100%',
            }}
          >
            <canvas
              ref={canvasRef}
              width={360}
              height={780}
              aria-label={`Live screen of ${claims.udid}, view only`}
              style={{
                display: 'block',
                maxHeight: 'calc(100vh - 160px)',
                maxWidth: '100%',
                borderRadius: 8,
                background: 'var(--surface-raised)',
              }}
            />
          </div>
        </>
      )}
    </div>
  );
}
