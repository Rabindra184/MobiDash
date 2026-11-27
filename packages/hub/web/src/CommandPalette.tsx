// ⌘K / Ctrl-K global command palette.
// Jumps between routes; filters by label. Esc/click-outside closes.

import { useEffect, useRef, useState } from 'react';
import { Tv } from 'lucide-react';
import { GROUP_LABEL, ROUTES } from './shell';
import type { Route } from './shell';
import { useFocusTrap } from './primitives';

/** The routes, plus places that are not in the sidebar: the wall view (presentation mode). */
const ENTRIES: readonly Route[] = [
  ...ROUTES,
  { key: 'wall', label: 'Wall view', icon: Tv, group: 'fleet' },
];

export interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  onJump: (routeKey: string) => void;
}

export function CommandPalette({ open, onClose, onJump }: CommandPaletteProps) {
  const [q, setQ] = useState('');
  const [cursor, setCur] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const box = useRef<HTMLDivElement>(null);
  useFocusTrap(box, open);

  useEffect(() => {
    if (!open) return;
    setQ('');
    setCur(0);
    const t = setTimeout(() => inputRef.current?.focus(), 10);
    return () => clearTimeout(t);
  }, [open]);

  const filtered = ENTRIES.filter((r) => r.label.toLowerCase().includes(q.toLowerCase()));

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setCur((c) => Math.min(filtered.length - 1, c + 1));
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setCur((c) => Math.max(0, c - 1));
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        const pick = filtered[cursor];
        if (pick) {
          onJump(pick.key);
          onClose();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, filtered, cursor, onClose, onJump]);

  if (!open) return null;

  return (
    <div
      onClick={onClose}
      style={{
        position: 'fixed',
        inset: 0,
        background: 'color-mix(in srgb, var(--surface-canvas) 70%, transparent)',
        display: 'flex',
        alignItems: 'flex-start',
        justifyContent: 'center',
        paddingTop: '15vh',
        zIndex: 200,
      }}
    >
      <div
        ref={box}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        style={{
          width: 520,
          maxWidth: 'calc(100vw - 32px)',
          background: 'var(--surface-raised)',
          border: '1px solid var(--line-menu)',
          borderRadius: 12,
          boxShadow: 'var(--shadow-menu)',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
        }}
      >
        <input
          ref={inputRef}
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setCur(0);
          }}
          placeholder="Type to search routes…"
          aria-label="Search routes"
          style={{
            padding: '12px 14px',
            background: 'transparent',
            border: 0,
            borderBottom: '1px solid var(--line)',
            color: 'var(--text-primary)',
            fontSize: 14,
            outline: 'none',
          }}
        />
        <div style={{ maxHeight: 320, overflowY: 'auto' }}>
          {filtered.length === 0 ? (
            <div
              style={{ padding: 20, fontSize: 14, color: 'var(--text-muted)', textAlign: 'center' }}
            >
              No matches
            </div>
          ) : (
            filtered.map((r, i) => {
              const Ic = r.icon;
              const active = i === cursor;
              return (
                <button
                  key={r.key}
                  onClick={() => {
                    onJump(r.key);
                    onClose();
                  }}
                  onMouseEnter={() => setCur(i)}
                  style={{
                    width: '100%',
                    padding: '10px 14px',
                    display: 'flex',
                    alignItems: 'center',
                    gap: 10,
                    background: active ? 'var(--surface-inset)' : 'transparent',
                    color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                    fontSize: 14,
                    textAlign: 'left',
                  }}
                >
                  <Ic size={14} />
                  <span style={{ flex: 1 }}>{r.label}</span>
                  <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                    {GROUP_LABEL[r.group] ?? r.group}
                  </span>
                </button>
              );
            })
          )}
        </div>
        <div
          style={{
            padding: '8px 14px',
            borderTop: '1px solid var(--line)',
            fontSize: 12,
            color: 'var(--text-muted)',
            display: 'flex',
            gap: 14,
          }}
        >
          <span>↑↓ navigate</span>
          <span>↵ open</span>
          <span>esc close</span>
        </div>
      </div>
    </div>
  );
}
