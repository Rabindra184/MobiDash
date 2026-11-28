// ⌘K / Ctrl-K global command palette: the pages, the wall view, and the organisation's devices
// and builds (read when it opens). Each word typed must appear in an entry. Esc or a click outside
// closes it.

import { useEffect, useRef, useState } from 'react';
import { Hammer, Smartphone, Tv } from 'lucide-react';
import { GROUP_LABEL, ROUTES } from './shell';
import type { Route } from './shell';
import { useFocusTrap } from './primitives';
import { fetchFarmDevices, fetchV1Builds } from './api';

/** One thing the palette can open. `key` is a route key, `wall`, `device:<udid>` or `build:<name>`. */
interface Entry extends Route {
  /** What else matches besides the label, such as a udid. */
  also?: string;
}

/** The routes, plus places that are not in the sidebar: the wall view (presentation mode). */
const PLACES: readonly Entry[] = [
  ...ROUTES,
  { key: 'wall', label: 'Wall view', icon: Tv, group: 'fleet' },
];

/** Where each kind of entry is shown, in the column at the right. */
const KIND_LABEL: Record<string, string> = { device: 'Device', build: 'Build' };

const matches = (e: Entry, words: string[]) => {
  const hay = `${e.label} ${e.also ?? ''}`.toLowerCase();
  return words.every((w) => hay.includes(w));
};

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

  // Devices and builds, read each time the palette opens; a list the viewer may not read is
  // simply left out.
  const [found, setFound] = useState<Entry[]>([]);
  useEffect(() => {
    if (!open) return;
    let live = true;
    void Promise.allSettled([fetchFarmDevices(), fetchV1Builds({})]).then(([devices, builds]) => {
      if (!live) return;
      setFound([
        ...(devices.status === 'fulfilled' ? devices.value : []).map(
          (d): Entry => ({
            key: `device:${d.udid}`,
            label: d.name ?? d.udid,
            also: `${d.udid} ${d.nodeName ?? ''} ${d.platform ?? ''} ${d.osVersion ?? ''}`,
            icon: Smartphone,
            group: 'device',
          }),
        ),
        // Builds open by name, and two runs can share one: list each name once.
        ...[...new Set((builds.status === 'fulfilled' ? builds.value : []).map((b) => b.name))].map(
          (name): Entry => ({ key: `build:${name}`, label: name, icon: Hammer, group: 'build' }),
        ),
      ]);
    });
    return () => {
      live = false;
    };
  }, [open]);

  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  // Pages first; devices and builds only once something is typed, at most 20 of them.
  const filtered: Entry[] = [
    ...PLACES.filter((e) => matches(e, words)),
    ...(words.length ? found.filter((e) => matches(e, words)).slice(0, 20) : []),
  ];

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
          placeholder="Search pages, devices and builds…"
          aria-label="Search pages, devices and builds"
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
                  <span
                    style={{
                      flex: 1,
                      minWidth: 0,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {r.label}
                  </span>
                  <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                    {KIND_LABEL[r.group] ?? GROUP_LABEL[r.group] ?? r.group}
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
