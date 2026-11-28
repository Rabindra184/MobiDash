// The sign-in pages' look: a form on one side and, on wide screens, a quiet panel that says what
// the Hub is. LoginGate keeps the logic; this file holds only presentation.

import { ArrowLeft, Loader2 } from 'lucide-react';
import type { ButtonHTMLAttributes, ReactNode } from 'react';

const INPUT =
  'h-11 w-full rounded-control border border-line-strong bg-raised px-3.5 text-[14px] text-ink outline-none transition-[border-color] duration-150 placeholder:text-text-faint focus:border-ink';
export const gateInput = INPUT;

export function GateFrame({
  children,
  reachable = true,
}: {
  children: ReactNode;
  /** False when the Hub did not answer: the footer says so instead of "Connected". */
  reachable?: boolean;
}) {
  const host = window.location.host;
  return (
    <div className="grid min-h-screen bg-raised text-ink lg:grid-cols-[minmax(0,1fr)_minmax(0,0.9fr)]">
      <div className="flex min-h-screen flex-col px-6 py-6 sm:px-10">
        <div className="flex items-center gap-2.5">
          <span className="grid h-8 w-8 place-items-center rounded-control bg-ink text-on-primary">
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path
                d="M2 2L8 8M8 8L14 14M8 8L14 2M8 8L2 14"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
              />
            </svg>
          </span>
          <span className="text-base font-semibold tracking-[-0.02em]">Xenon</span>
        </div>
        <main className="mx-auto flex w-full max-w-[380px] flex-1 flex-col justify-center py-12">
          {children}
        </main>
        <footer className="flex items-center gap-2 text-xs text-text-muted">
          <span
            aria-hidden="true"
            className="h-1.5 w-1.5 rounded-full"
            style={{ background: reachable ? 'var(--state-ok)' : 'var(--state-error)' }}
          />
          {reachable ? 'Connected to' : 'Cannot reach'}{' '}
          <span className="mono text-text-secondary">{host}</span>
        </footer>
      </div>
      <aside className="relative hidden flex-col justify-between overflow-hidden bg-rail p-10 text-rail-ink lg:flex xl:p-14">
        <h2 className="m-0 max-w-[440px] text-[30px] font-semibold leading-[1.15] tracking-[-0.03em] text-white xl:text-[34px]">
          Every real device your team tests on, in one place.
        </h2>
        <div className="my-8 flex min-h-0 flex-1 items-center justify-center">
          <div className="aspect-square w-full max-w-[460px]">
            <HubIllustration />
          </div>
        </div>
        <p className="m-0 text-[12.5px] text-rail-muted">
          Self-hosted: your devices and data stay on your own infrastructure.
        </p>
      </aside>
    </div>
  );
}

export function Head({ title, note }: { title: string; note?: ReactNode }) {
  return (
    <div>
      <h1 className="m-0 text-[28px] font-semibold leading-[1.15] tracking-[-0.035em] text-ink">
        {title}
      </h1>
      {note && <p className="m-0 mt-2 text-sm leading-relaxed text-text-secondary">{note}</p>}
    </div>
  );
}

export function GateField({
  label,
  aside,
  hint,
  children,
}: {
  label: string;
  aside?: ReactNode;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <label className="block">
      <span className="mb-1.5 flex items-baseline justify-between gap-3">
        <span className="text-[13px] font-medium text-ink">{label}</span>
        {aside}
      </span>
      {children}
      {hint && (
        <span className="mt-1.5 block text-[12.5px] leading-snug text-text-muted">{hint}</span>
      )}
    </label>
  );
}

export function PrimaryButton({
  busy,
  busyLabel,
  children,
  ...rest
}: {
  busy: boolean;
  busyLabel: string;
  children: ReactNode;
} & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="submit"
      {...rest}
      className="flex h-11 w-full items-center justify-center gap-2 rounded-control bg-ink text-sm font-medium text-on-primary transition-opacity duration-150 hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
      style={{ cursor: busy ? 'wait' : undefined }}
    >
      {busy && <Loader2 size={16} className="animate-spin" aria-hidden="true" />}
      {busy ? busyLabel : children}
    </button>
  );
}

export function SecondaryButton({
  children,
  icon,
  ...rest
}: { children: ReactNode; icon?: ReactNode } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      {...rest}
      className="flex h-11 w-full items-center justify-center gap-2 rounded-control bg-raised text-sm font-medium text-ink transition-colors duration-150 hover:bg-canvas"
      style={{ boxShadow: 'inset 0 0 0 1px var(--line-strong)' }}
    >
      {icon}
      {children}
    </button>
  );
}

export function BackLink({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="-ml-1 inline-flex items-center gap-1.5 rounded px-1 py-0.5 text-[13px] font-medium text-text-secondary transition-colors duration-150 hover:text-ink"
    >
      <ArrowLeft size={14} aria-hidden="true" />
      {children}
    </button>
  );
}

export function Divider() {
  return (
    <div className="flex items-center gap-3 text-xs text-text-faint" aria-hidden="true">
      <span className="h-px flex-1 bg-line" />
      or
      <span className="h-px flex-1 bg-line" />
    </div>
  );
}

export function GateAlert({ children }: { children: ReactNode }) {
  return (
    <div
      role="alert"
      className="rounded-control px-3.5 py-3 text-[13px] leading-snug text-ink"
      style={{
        background: 'color-mix(in srgb, var(--state-error) 8%, var(--surface-raised))',
        boxShadow: 'inset 0 0 0 1px color-mix(in srgb, var(--state-error) 30%, var(--line))',
      }}
    >
      {children}
    </div>
  );
}

export function GateNotice({ children }: { children: ReactNode }) {
  return (
    <div
      role="status"
      className="rounded-control bg-canvas px-3.5 py-3 text-[13px] leading-snug text-text-secondary"
      style={{ boxShadow: 'inset 0 0 0 1px var(--line)' }}
    >
      {children}
    </div>
  );
}

const C = { x: 240, y: 240 };
const polar = (r: number, deg: number) => ({
  x: Math.round((C.x + r * Math.cos((deg * Math.PI) / 180)) * 10) / 10,
  y: Math.round((C.y + r * Math.sin((deg * Math.PI) / 180)) * 10) / 10,
});
const NODES = [-90, 30, 150].map((a) => polar(112, a));
const DEVICES = [
  { node: 0, a: -122, busy: false },
  { node: 0, a: -90, busy: true },
  { node: 0, a: -58, busy: false },
  { node: 1, a: 2, busy: false },
  { node: 1, a: 30, busy: false },
  { node: 1, a: 58, busy: true },
  { node: 2, a: 135, busy: false },
  { node: 2, a: 170, busy: false },
].map((d) => ({ ...d, ...polar(200, d.a) }));

/**
 * The shape of the system, drawn still: a Hub, the machines (Nodes) the phones are plugged into,
 * and the phones. It stands for the layout, not for this lab's numbers, so it carries no labels.
 */
function HubIllustration() {
  const line = 'var(--rail-line)';
  return (
    <svg viewBox="0 0 480 480" className="h-full w-full" aria-hidden="true">
      {[112, 200].map((r, i) => (
        <circle
          key={r}
          cx={C.x}
          cy={C.y}
          r={r}
          fill="none"
          stroke={line}
          strokeDasharray={i === 0 ? '2 6' : '1 9'}
        />
      ))}
      {NODES.map((n, i) => (
        <line key={i} x1={C.x} y1={C.y} x2={n.x} y2={n.y} stroke={line} />
      ))}
      {DEVICES.map((d, i) => (
        <line key={i} x1={NODES[d.node].x} y1={NODES[d.node].y} x2={d.x} y2={d.y} stroke={line} />
      ))}
      {NODES.map((n, i) => (
        <g key={i}>
          <rect
            x={n.x - 14}
            y={n.y - 14}
            width={28}
            height={28}
            rx={7}
            fill="var(--rail-2)"
            stroke={line}
          />
          {[-5, 0, 5].map((dy) => (
            <rect
              key={dy}
              x={n.x - 7}
              y={n.y + dy - 1}
              width={14}
              height={2}
              rx={1}
              fill="var(--rail-muted)"
            />
          ))}
        </g>
      ))}
      {DEVICES.map((d, i) => (
        <g key={i}>
          <rect
            x={d.x - 11}
            y={d.y - 18}
            width={22}
            height={36}
            rx={5}
            fill="var(--rail)"
            stroke="var(--rail-muted)"
            strokeOpacity={0.5}
          />
          <rect
            x={d.x - 8}
            y={d.y - 14}
            width={16}
            height={26}
            rx={2.5}
            fill={d.busy ? 'var(--state-warn)' : 'var(--state-ok)'}
            opacity={d.busy ? 0.6 : 0.35}
          />
        </g>
      ))}
      <rect x={C.x - 28} y={C.y - 28} width={56} height={56} rx={14} fill="#ffffff" />
      <path
        d={`M${C.x - 9} ${C.y - 9}L${C.x + 9} ${C.y + 9}M${C.x + 9} ${C.y - 9}L${C.x - 9} ${C.y + 9}`}
        stroke="var(--rail)"
        strokeWidth={3.5}
        strokeLinecap="round"
      />
    </svg>
  );
}
