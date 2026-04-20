// Browser-side auth gate. Shown until a working X-Xenon-API-Key is stored.
// Probes /xenon/api/nodes to verify the key; reacts to xenon:unauthorized.

import { useEffect, useState, useCallback, ReactNode } from 'react';
import { apiFetch, getApiKey, setApiKey, UNAUTH_EVENT } from './api';

type Phase = 'probing' | 'login' | 'authed';

export function LoginGate({ children }: { children: ReactNode }) {
  const [phase, setPhase] = useState<Phase>(getApiKey() ? 'probing' : 'login');
  const [keyInput, setKey] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const probe = useCallback(async () => {
    setPhase('probing');
    try {
      await apiFetch('/nodes');
      setPhase('authed');
      setError(null);
    } catch (err: any) {
      if (err?.status === 401) {
        setPhase('login');
        setError('API key rejected.');
      } else {
        // Network/server error — let the app render anyway; retries happen downstream.
        setPhase('authed');
      }
    }
  }, []);

  useEffect(() => {
    if (getApiKey()) probe();
    const onUnauth = () => {
      setPhase('login');
      setError('Session expired. Re-enter key.');
    };
    window.addEventListener(UNAUTH_EVENT, onUnauth);
    return () => window.removeEventListener(UNAUTH_EVENT, onUnauth);
  }, [probe]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!keyInput.trim()) return;
    setBusy(true);
    setApiKey(keyInput.trim());
    try {
      await apiFetch('/nodes');
      // Full reload so Socket.io reconnects with the new auth key.
      window.location.reload();
    } catch (err: any) {
      setApiKey(null);
      setError(err?.status === 401 ? 'Invalid API key.' : `Probe failed: ${err?.message ?? err}`);
      setBusy(false);
    }
  };

  if (phase === 'authed') return <>{children}</>;
  if (phase === 'probing')
    return (
      <GateFrame>
        <div style={muted}>Verifying API key…</div>
      </GateFrame>
    );

  return (
    <GateFrame>
      <form
        onSubmit={submit}
        style={{ display: 'flex', flexDirection: 'column', gap: 12, width: 360 }}
      >
        <div style={{ fontSize: 18, color: 'var(--fg-0)', fontWeight: 600 }}>
          Xenon Orchestrator
        </div>
        <div style={muted}>
          Enter your <code style={{ fontFamily: 'var(--font-mono)' }}>XENON_API_KEY</code> to
          continue.
        </div>
        <input
          autoFocus
          type="password"
          placeholder="paste api key"
          value={keyInput}
          onChange={(e) => setKey(e.target.value)}
          style={{
            background: 'var(--bg-2-solid)',
            border: '1px solid var(--line-1)',
            borderRadius: 5,
            color: 'var(--fg-0)',
            padding: '8px 10px',
            fontSize: 13,
            fontFamily: 'var(--font-mono)',
            outline: 'none',
          }}
        />
        {error && <div style={{ color: 'var(--fail)', fontSize: 12 }}>{error}</div>}
        <button
          type="submit"
          disabled={busy || !keyInput.trim()}
          style={{
            padding: '8px 10px',
            background: 'var(--accent)',
            color: '#000',
            border: 0,
            borderRadius: 5,
            fontWeight: 600,
            fontSize: 13,
            cursor: busy ? 'wait' : 'pointer',
            opacity: busy || !keyInput.trim() ? 0.6 : 1,
          }}
        >
          {busy ? 'Verifying…' : 'Unlock'}
        </button>
      </form>
    </GateFrame>
  );
}

const muted: React.CSSProperties = { color: 'var(--fg-2)', fontSize: 12 };

function GateFrame({ children }: { children: ReactNode }) {
  return (
    <div
      style={{
        height: '100vh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        background: 'var(--bg-0)',
        color: 'var(--fg-0)',
        fontFamily: 'var(--font-sans)',
      }}
    >
      <div
        style={{
          padding: 28,
          border: '1px solid var(--line-1)',
          borderRadius: 8,
          background: 'var(--bg-1)',
        }}
      >
        {children}
      </div>
    </div>
  );
}
