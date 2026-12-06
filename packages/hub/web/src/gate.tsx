// The sign-in pages' look: a form on one side and, on wide screens, a quiet panel that says what
// the Hub is. LoginGate keeps the logic; this file holds only presentation.

import { motion, useReducedMotion } from 'framer-motion';
import { AlertCircle, ArrowLeft, Eye, EyeOff, Loader2 } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactNode } from 'react';

// Sizes follow docs/spec/design-system.md: 36px controls in forms, 6px radius, --line-control.
export const gateInput =
  'h-9 w-full rounded-control border border-line-control bg-raised px-3 text-[14px] text-ink transition-[border-color] duration-150 placeholder:text-text-placeholder hover:border-line-control-strong focus:border-ink';
const BUTTON =
  'flex h-9 w-full items-center justify-center gap-2 rounded-control text-[13px] font-medium disabled:cursor-not-allowed';

export function GateFrame({ children }: { children: ReactNode }) {
  return (
    // Its own scroll container: the body never scrolls (tokens.css), and a tall step (two-step
    // enrolment on a phone, a short window, browser zoom) must stay reachable.
    <div className="h-full overflow-y-auto bg-raised text-ink">
      <div className="grid min-h-full lg:grid-cols-[minmax(0,1fr)_minmax(0,0.9fr)]">
        <div className="flex min-w-0 flex-col px-6 py-6 sm:px-10">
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
            <span className="text-[14px] font-semibold tracking-[-0.02em]">Xenon</span>
          </div>
          <main className="mx-auto flex w-full max-w-[380px] flex-1 flex-col justify-center py-12">
            {children}
          </main>
        </div>
        {/* Stays one window tall while a long form scrolls beside it. */}
        <aside className="sticky top-0 hidden h-screen flex-col justify-center self-start overflow-hidden bg-rail p-10 text-rail-ink lg:flex xl:p-14">
          <div className="flex min-h-0 flex-1 items-center justify-center">
            <div className="aspect-square w-full max-w-[460px]">
              <HubIllustration />
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}

export function Head({
  title,
  note,
  focus = false,
}: {
  title: string;
  note?: ReactNode;
  /** For a step with no field to focus: the heading takes focus, so it is read out. */
  focus?: boolean;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (focus) heading.current?.focus();
  }, [focus, title]);
  return (
    <div>
      <h1
        ref={heading}
        tabIndex={focus ? -1 : undefined}
        // A heading is not a control: no focus ring around it.
        style={focus ? { outline: 'none' } : undefined}
        className="m-0 text-[24px] font-semibold leading-8 tracking-[-0.96px] text-ink"
      >
        {title}
      </h1>
      {note && <p className="m-0 mt-2 text-[14px] leading-5 text-text-secondary">{note}</p>}
    </div>
  );
}

/** What a field's input needs to be named and described by its `GateField`. */
export interface FieldAttrs {
  id: string;
  'aria-describedby'?: string;
  'aria-invalid'?: true;
}

export function GateField({
  label,
  aside,
  hint,
  errorId,
  children,
}: {
  label: string;
  /** A link beside the label. Outside the `<label>`, and after the input in the tab order. */
  aside?: ReactNode;
  hint?: string;
  /** The alert that is about this field, while there is one. */
  errorId?: string;
  children: (field: FieldAttrs) => ReactNode;
}) {
  const id = useId();
  const hintId = `${id}-hint`;
  const describedBy = [hint ? hintId : null, errorId ?? null].filter(Boolean).join(' ');
  return (
    <div className="relative">
      <label htmlFor={id} className="mb-1.5 block text-[13px] font-medium text-ink">
        {label}
      </label>
      {children({
        id,
        ...(describedBy ? { 'aria-describedby': describedBy } : {}),
        ...(errorId ? { 'aria-invalid': true as const } : {}),
      })}
      {aside && <span className="absolute right-0 top-0 flex">{aside}</span>}
      {hint && (
        <span id={hintId} className="mt-1.5 block text-[12px] leading-4 text-text-muted">
          {hint}
        </span>
      )}
    </div>
  );
}

/** A password input with a show/hide button. */
export function PasswordInput(props: InputHTMLAttributes<HTMLInputElement>) {
  const [show, setShow] = useState(false);
  return (
    <span className="relative block">
      <input {...props} type={show ? 'text' : 'password'} className={`${gateInput} pr-10`} />
      <button
        type="button"
        aria-label={show ? 'Hide password' : 'Show password'}
        onClick={() => setShow(!show)}
        className="absolute right-0.5 top-1/2 grid h-8 w-8 -translate-y-1/2 place-items-center rounded-control text-text-muted transition-colors duration-150 hover:bg-inset hover:text-ink"
      >
        {show ? <EyeOff size={16} aria-hidden="true" /> : <Eye size={16} aria-hidden="true" />}
      </button>
    </span>
  );
}

export function PrimaryButton({
  busy,
  busyLabel,
  children,
  disabled,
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
      // Disabled while busy, so a second Enter cannot send it again.
      disabled={busy || disabled}
      aria-busy={busy || undefined}
      className={`${BUTTON} bg-ink text-on-primary transition-opacity duration-150 hover:opacity-90 ${
        busy ? '' : 'disabled:opacity-50'
      }`}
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
      className={`${BUTTON} border border-line-control bg-raised text-ink transition-colors duration-150 hover:border-line-control-strong disabled:opacity-50`}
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
    <div className="flex items-center gap-3 text-[12px] text-text-muted" aria-hidden="true">
      <span className="h-px flex-1 bg-line" />
      or
      <span className="h-px flex-1 bg-line" />
    </div>
  );
}

export function GateAlert({ id, children }: { id?: string; children: ReactNode }) {
  return (
    <div
      id={id}
      role="alert"
      className="flex gap-2 rounded-control px-3 py-2.5 text-[13px] leading-5 text-state-error-text"
      style={{
        background: 'color-mix(in srgb, var(--state-error) 8%, var(--surface-raised))',
        boxShadow: 'inset 0 0 0 1px color-mix(in srgb, var(--state-error) 30%, var(--line))',
      }}
    >
      <AlertCircle size={16} aria-hidden="true" className="mt-0.5 flex-none" />
      <span className="min-w-0 break-words">{children}</span>
    </div>
  );
}

export function GateNotice({ children }: { children: ReactNode }) {
  return (
    <div
      role="status"
      className="rounded-control bg-canvas px-3 py-2.5 text-[13px] leading-5 text-text-secondary"
      style={{ boxShadow: 'inset 0 0 0 1px var(--line)' }}
    >
      {children}
    </div>
  );
}

const C = { x: 240, y: 240 };
const NODE_R = 112;
const DEVICE_R = 200;
const polar = (r: number, deg: number) => ({
  x: Math.round((C.x + r * Math.cos((deg * Math.PI) / 180)) * 10) / 10,
  y: Math.round((C.y + r * Math.sin((deg * Math.PI) / 180)) * 10) / 10,
});
const NODES = [-90, 30, 150].map((a) => polar(NODE_R, a));
const TRAVEL = 1.4;
const DEVICES = [
  { node: 0, a: -122, busy: false },
  { node: 0, a: -90, busy: true },
  { node: 0, a: -58, busy: false },
  { node: 1, a: 2, busy: false },
  { node: 1, a: 30, busy: false },
  { node: 1, a: 58, busy: true },
  { node: 2, a: 135, busy: false },
  { node: 2, a: 170, busy: false },
].map((d, i) => {
  const rest = 2.2 + ((i * 7) % 5) * 0.45;
  const period = TRAVEL + rest;
  return { ...d, ...polar(DEVICE_R, d.a), period, f: TRAVEL / period, delay: i * 0.55 };
});

const EASE = [0.23, 1, 0.32, 1] as const;
const centred = { transformBox: 'fill-box', transformOrigin: 'center' } as const;
/** The comet's trail: the head and eleven followers, each smaller and fainter, a hair behind. */
const TRAIL = Array.from({ length: 12 }, (_, k) => k);

/**
 * The shape of the system: a Hub, the machines (Nodes) the phones are plugged into, and the
 * phones. On load the wiring draws itself out from the Hub and the Nodes and phones appear in
 * turn; then sessions travel out as glowing comets, each phone wakes and ripples as one
 * arrives, and a soft light breathes behind the Hub. It stands for the layout, not for this
 * lab's numbers, so it carries no labels. With reduced motion it is drawn still.
 */
function HubIllustration() {
  const reduce = !!useReducedMotion();
  const line = 'var(--rail-line)';
  const enter = (delay: number) =>
    reduce
      ? {}
      : {
          initial: { opacity: 0, scale: 0.6 },
          animate: { opacity: 1, scale: 1 },
          transition: { duration: 0.6, delay, ease: EASE },
        };
  return (
    <svg viewBox="0 0 480 480" className="h-full w-full" aria-hidden="true">
      <defs>
        <radialGradient id="gate-hub-glow" cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor="#ffffff" stopOpacity="0.2" />
          <stop offset="45%" stopColor="#ffffff" stopOpacity="0.05" />
          <stop offset="100%" stopColor="#ffffff" stopOpacity="0" />
        </radialGradient>
        <linearGradient id="gate-device" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#1d222c" />
          <stop offset="100%" stopColor="#0f1218" />
        </linearGradient>
        <linearGradient id="gate-node" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#262c38" />
          <stop offset="100%" stopColor="#181b23" />
        </linearGradient>
        <filter id="gate-comet" x="-200%" y="-200%" width="500%" height="500%">
          <feGaussianBlur stdDeviation="2" result="blur" />
          <feMerge>
            <feMergeNode in="blur" />
            <feMergeNode in="SourceGraphic" />
          </feMerge>
        </filter>
      </defs>

      {/* A soft light behind the Hub, breathing slowly. */}
      <motion.circle
        cx={C.x}
        cy={C.y}
        r={230}
        fill="url(#gate-hub-glow)"
        style={centred}
        animate={reduce ? undefined : { scale: [0.94, 1.06, 0.94], opacity: [0.75, 1, 0.75] }}
        transition={{ duration: 7, ease: 'easeInOut', repeat: Infinity }}
      />

      {[NODE_R, DEVICE_R].map((r, i) => (
        <motion.circle
          key={r}
          cx={C.x}
          cy={C.y}
          r={r}
          fill="none"
          stroke={line}
          strokeWidth={1}
          strokeDasharray={i === 0 ? '2 6' : '1 9'}
          style={{ transformOrigin: `${C.x}px ${C.y}px` }}
          animate={reduce ? undefined : { rotate: i === 0 ? 360 : -360 }}
          transition={{ duration: i === 0 ? 90 : 140, ease: 'linear', repeat: Infinity }}
        />
      ))}

      {/* Wiring draws itself outward from the Hub, then from each Node. */}
      {NODES.map((n, i) => (
        <motion.line
          key={i}
          x1={C.x}
          y1={C.y}
          x2={n.x}
          y2={n.y}
          stroke={line}
          strokeWidth={1}
          initial={reduce ? false : { pathLength: 0 }}
          animate={{ pathLength: 1 }}
          transition={{ duration: 0.7, delay: 0.15 + i * 0.1, ease: EASE }}
        />
      ))}
      {DEVICES.map((d, i) => (
        <motion.line
          key={i}
          x1={NODES[d.node].x}
          y1={NODES[d.node].y}
          x2={d.x}
          y2={d.y}
          stroke={line}
          strokeWidth={1}
          initial={reduce ? false : { pathLength: 0 }}
          animate={{ pathLength: 1 }}
          transition={{ duration: 0.7, delay: 0.55 + i * 0.07, ease: EASE }}
        />
      ))}

      {/* Sessions travel Hub → Node → phone as comets with a fading trail. */}
      {!reduce &&
        DEVICES.map((d, i) => {
          const n = NODES[d.node];
          return TRAIL.map((k) => (
            <motion.circle
              key={`c-${i}-${k}`}
              r={Math.max(0.5, 2.6 - k * 0.18)}
              fill="#ffffff"
              filter={k === 0 ? 'url(#gate-comet)' : undefined}
              initial={{ cx: C.x, cy: C.y, opacity: 0 }}
              animate={{
                cx: [C.x, n.x, d.x, d.x],
                cy: [C.y, n.y, d.y, d.y],
                opacity: [0, 1 - k * 0.075, 1 - k * 0.075, 0, 0],
              }}
              transition={{
                duration: d.period,
                delay: 1.6 + d.delay + k * 0.022,
                repeat: Infinity,
                ease: 'linear',
                times: [0, d.f / 2, d.f, 1],
                opacity: {
                  duration: d.period,
                  delay: 1.6 + d.delay + k * 0.022,
                  repeat: Infinity,
                  ease: 'linear',
                  times: [0, 0.04, d.f - 0.02, d.f, 1],
                },
              }}
            />
          ));
        })}

      {/* Nodes */}
      {NODES.map((n, i) => (
        <motion.g key={i} style={centred} {...enter(0.35 + i * 0.1)}>
          <rect
            x={n.x - 14}
            y={n.y - 14}
            width={28}
            height={28}
            rx={7}
            fill="url(#gate-node)"
            stroke={line}
          />
          <rect
            x={n.x - 13}
            y={n.y - 13}
            width={26}
            height={1}
            rx={0.5}
            fill="#ffffff"
            opacity={0.08}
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
        </motion.g>
      ))}

      {/* Phones: a screen that wakes, and a ripple, when a session arrives. */}
      {DEVICES.map((d, i) => (
        <motion.g key={i} style={centred} {...enter(0.8 + i * 0.07)}>
          <rect
            x={d.x - 11}
            y={d.y - 18}
            width={22}
            height={36}
            rx={5}
            fill="url(#gate-device)"
            stroke="var(--rail-muted)"
            strokeOpacity={0.5}
          />
          <motion.rect
            x={d.x - 8}
            y={d.y - 14}
            width={16}
            height={26}
            rx={2.5}
            fill={d.busy ? 'var(--state-busy)' : 'var(--state-ok)'}
            initial={{ opacity: 0.18 }}
            animate={
              reduce ? { opacity: d.busy ? 0.6 : 0.3 } : { opacity: [0.18, 0.18, 0.9, 0.5, 0.18] }
            }
            transition={
              reduce
                ? undefined
                : {
                    duration: d.period,
                    delay: 1.6 + d.delay,
                    repeat: Infinity,
                    ease: 'easeOut',
                    times: [0, d.f, d.f + 0.03, d.f + 0.12, 1],
                  }
            }
          />
          <rect
            x={d.x - 3}
            y={d.y - 16}
            width={6}
            height={1.5}
            rx={0.75}
            fill="#000000"
            opacity={0.35}
          />
          {!reduce && (
            <motion.circle
              cx={d.x}
              cy={d.y}
              fill="none"
              stroke={d.busy ? 'var(--state-busy)' : 'var(--state-ok)'}
              strokeWidth={1}
              initial={{ r: 10, opacity: 0 }}
              animate={{ r: [10, 10, 10, 30], opacity: [0, 0, 0.6, 0] }}
              transition={{
                duration: d.period,
                delay: 1.6 + d.delay,
                repeat: Infinity,
                ease: 'easeOut',
                times: [0, d.f, d.f + 0.001, Math.min(0.98, d.f + 0.22)],
              }}
            />
          )}
        </motion.g>
      ))}

      {/* The Hub: two rings that go out in turn, and the mark. */}
      {!reduce &&
        [0, 1.2].map((delay) => (
          <motion.circle
            key={delay}
            cx={C.x}
            cy={C.y}
            fill="none"
            stroke="var(--rail-muted)"
            strokeWidth={1}
            initial={{ r: 30, opacity: 0.6 }}
            animate={{ r: 70, opacity: 0 }}
            transition={{ duration: 2.4, delay: 1 + delay, ease: EASE, repeat: Infinity }}
          />
        ))}
      <motion.g style={centred} {...enter(0)}>
        <rect x={C.x - 28} y={C.y - 28} width={56} height={56} rx={14} fill="#ffffff" />
        <rect
          x={C.x - 27}
          y={C.y - 27}
          width={54}
          height={54}
          rx={13}
          fill="none"
          stroke="#000000"
          strokeOpacity={0.06}
        />
        <path
          d={`M${C.x - 9} ${C.y - 9}L${C.x + 9} ${C.y + 9}M${C.x + 9} ${C.y - 9}L${C.x - 9} ${C.y + 9}`}
          stroke="var(--rail)"
          strokeWidth={3.5}
          strokeLinecap="round"
        />
      </motion.g>
    </svg>
  );
}
