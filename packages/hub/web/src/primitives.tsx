/* Core primitives: icons, status, tags, buttons, fields, panels. See docs/spec/design-system.md. */

import type {
  ReactNode,
  CSSProperties,
  ComponentType,
  MouseEventHandler,
  ChangeEventHandler,
} from 'react';
import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent, RefObject } from 'react';
import type { Platform as PlatformOS } from './types';

// ======================== ICONS ========================
// Tiny inline SVGs. stroke=1.5, 14x14 default. Line icons at 1.6 stroke.

export interface IconProps {
  size?: number;
  stroke?: number | string;
  fill?: string;
  style?: CSSProperties;
  viewBox?: string;
  children?: ReactNode;
}

interface IconHelperProps extends IconProps {
  d?: string;
}

export const Icon = ({
  d,
  size = 14,
  stroke = 1.6,
  fill = 'none',
  viewBox = '0 0 24 24',
  children,
  style,
}: IconHelperProps) => (
  <svg
    width={size}
    height={size}
    viewBox={viewBox}
    fill={fill}
    stroke="currentColor"
    strokeWidth={stroke}
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
    focusable="false"
    style={{ flex: 'none', ...style }}
  >
    {d ? <path d={d} /> : children}
  </svg>
);

export const IconHome = (p: IconProps) => <Icon {...p} d="M3 11 12 4l9 7M5 10v10h14V10" />;
export const IconSessions = (p: IconProps) => (
  <Icon {...p}>
    <rect x="3" y="4" width="18" height="16" rx="2" />
    <path d="M3 9h18M7 13h6M7 16h10" />
  </Icon>
);
export const IconBuilds = (p: IconProps) => (
  <Icon {...p} d="M4 7l8-4 8 4-8 4-8-4Zm0 5 8 4 8-4M4 17l8 4 8-4" />
);
export const IconDevices = (p: IconProps) => (
  <Icon {...p}>
    <rect x="6" y="2" width="12" height="20" rx="2" />
    <path d="M10 18h4" />
  </Icon>
);
export const IconNodes = (p: IconProps) => (
  <Icon {...p}>
    <rect x="3" y="3" width="8" height="8" rx="1" />
    <rect x="13" y="3" width="8" height="8" rx="1" />
    <rect x="3" y="13" width="8" height="8" rx="1" />
    <rect x="13" y="13" width="8" height="8" rx="1" />
  </Icon>
);
export const IconReserve = (p: IconProps) => (
  <Icon {...p}>
    <rect x="3" y="5" width="18" height="16" rx="2" />
    <path d="M3 10h18M8 3v4M16 3v4M9 14l2 2 4-4" />
  </Icon>
);
export const IconApps = (p: IconProps) => (
  <Icon {...p}>
    <rect x="3" y="3" width="7" height="7" rx="1" />
    <rect x="14" y="3" width="7" height="7" rx="1" />
    <rect x="3" y="14" width="7" height="7" rx="1" />
    <rect x="14" y="14" width="7" height="7" rx="1" />
  </Icon>
);
export const IconWebhooks = (p: IconProps) => (
  <Icon
    {...p}
    d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07L12 5M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.47-1.47"
  />
);
export const IconSettings = (p: IconProps) => (
  <Icon {...p}>
    <circle cx="12" cy="12" r="3" />
    <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z" />
  </Icon>
);

export const IconSearch = (p: IconProps) => (
  <Icon {...p}>
    <circle cx="11" cy="11" r="7" />
    <path d="m21 21-4.3-4.3" />
  </Icon>
);
export const IconFilter = (p: IconProps) => <Icon {...p} d="M3 5h18l-7 9v5l-4 2v-7L3 5Z" />;
export const IconChevDown = (p: IconProps) => <Icon {...p} d="m6 9 6 6 6-6" />;
export const IconChevRight = (p: IconProps) => <Icon {...p} d="m9 6 6 6-6 6" />;
export const IconChevUp = (p: IconProps) => <Icon {...p} d="m6 15 6-6 6 6" />;
export const IconX = (p: IconProps) => <Icon {...p} d="M18 6 6 18M6 6l12 12" />;
export const IconPlus = (p: IconProps) => <Icon {...p} d="M12 5v14M5 12h14" />;
export const IconCheck = (p: IconProps) => <Icon {...p} d="m5 12 5 5L20 7" />;
export const IconAlert = (p: IconProps) => (
  <Icon {...p}>
    <path d="M12 9v4M12 17h.01" />
    <path d="M10.3 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z" />
  </Icon>
);
export const IconPlay = (p: IconProps) => <Icon {...p} fill="currentColor" d="M6 4v16l14-8Z" />;
export const IconPause = (p: IconProps) => (
  <Icon {...p} fill="currentColor" stroke="none">
    <rect x="6" y="5" width="4" height="14" rx="1" />
    <rect x="14" y="5" width="4" height="14" rx="1" />
  </Icon>
);
export const IconStop = (p: IconProps) => (
  <Icon {...p} fill="currentColor" stroke="none">
    <rect x="6" y="6" width="12" height="12" rx="1" />
  </Icon>
);
export const IconDownload = (p: IconProps) => <Icon {...p} d="M12 3v12m0 0-4-4m4 4 4-4M4 21h16" />;
export const IconUpload = (p: IconProps) => <Icon {...p} d="M12 21V9m0 0-4 4m4-4 4 4M4 3h16" />;
export const IconCopy = (p: IconProps) => (
  <Icon {...p}>
    <rect x="8" y="8" width="12" height="12" rx="2" />
    <path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3" />
  </Icon>
);
export const IconMore = (p: IconProps) => (
  <Icon {...p} fill="currentColor" stroke="none">
    <circle cx="5" cy="12" r="1.5" />
    <circle cx="12" cy="12" r="1.5" />
    <circle cx="19" cy="12" r="1.5" />
  </Icon>
);
export const IconSpark = (p: IconProps) => <Icon {...p} d="M3 17l5-8 4 5 4-10 5 11" />;
export const IconBolt = (p: IconProps) => (
  <Icon {...p} fill="currentColor" stroke="none" d="M13 2 3 14h8l-2 8 10-12h-8l2-8Z" />
);
export const IconHeal = (p: IconProps) => (
  <Icon {...p}>
    <path d="M9 11v6m0-6h6m-6 0H3m6 0 V5a3 3 0 0 1 6 0v6" />
    <path d="M21 15h-6m0 0v6" />
  </Icon>
);
export const IconVideo = (p: IconProps) => (
  <Icon {...p}>
    <rect x="2" y="6" width="14" height="12" rx="2" />
    <path d="m22 8-6 4 6 4V8Z" />
  </Icon>
);
export const IconCamera = (p: IconProps) => (
  <Icon {...p}>
    <path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3Z" />
    <circle cx="12" cy="13" r="3" />
  </Icon>
);
export const IconClock = (p: IconProps) => (
  <Icon {...p}>
    <circle cx="12" cy="12" r="9" />
    <path d="M12 7v5l3 2" />
  </Icon>
);
export const IconLink = (p: IconProps) => (
  <Icon
    {...p}
    d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07L12 5M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.47-1.47"
  />
);
export const IconBattery = (p: IconProps) => (
  <Icon {...p}>
    <rect x="2" y="7" width="18" height="10" rx="2" />
    <path d="M22 11v2" />
  </Icon>
);
export const IconThermal = (p: IconProps) => (
  <Icon {...p} d="M14 14.76V3.5a2.5 2.5 0 0 0-5 0v11.26a4 4 0 1 0 5 0Z" />
);
export const IconMenu = (p: IconProps) => <Icon {...p} d="M4 6h16M4 12h16M4 18h16" />;
export const IconCollapse = (p: IconProps) => <Icon {...p} d="M9 6l-6 6 6 6M21 6v12" />;
export const IconExpand = (p: IconProps) => <Icon {...p} d="M15 6l6 6-6 6M3 6v12" />;
export const IconTerm = (p: IconProps) => <Icon {...p} d="m4 7 4 5-4 5M12 17h8" />;
export const IconGrid = (p: IconProps) => (
  <Icon {...p}>
    <rect x="3" y="3" width="7" height="7" />
    <rect x="14" y="3" width="7" height="7" />
    <rect x="3" y="14" width="7" height="7" />
    <rect x="14" y="14" width="7" height="7" />
  </Icon>
);
export const IconList = (p: IconProps) => (
  <Icon {...p} d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01" />
);
export const IconRefresh = (p: IconProps) => (
  <Icon {...p} d="M3 12a9 9 0 0 1 15-6.7L21 8M21 3v5h-5M21 12a9 9 0 0 1-15 6.7L3 16M3 21v-5h5" />
);
export const IconExternal = (p: IconProps) => (
  <Icon {...p} d="M15 3h6v6M10 14 21 3M21 14v7H3V3h7" />
);

// Platform glyphs — our own stylized marks (not real trademark logos)
interface PlatformGlyphProps {
  size?: number;
}

export const IconAndroid = ({ size = 12 }: PlatformGlyphProps) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor">
    <path d="M17.5 11.5a1 1 0 1 1 0-2 1 1 0 0 1 0 2Zm-11 0a1 1 0 1 1 0-2 1 1 0 0 1 0 2Zm10.8-5.3 1.4-2.4a.3.3 0 0 0-.5-.3L16.7 6A8 8 0 0 0 12 5a8 8 0 0 0-4.7 1L5.8 3.5a.3.3 0 0 0-.5.3l1.4 2.4A7 7 0 0 0 4 12h16a7 7 0 0 0-2.7-5.8ZM4 13v6a2 2 0 0 0 2 2h.5v2.3a.7.7 0 0 0 1.4 0V21h2v2.3a.7.7 0 0 0 1.4 0V21h1.4v2.3a.7.7 0 0 0 1.4 0V21h2v2.3a.7.7 0 0 0 1.4 0V21h.5a2 2 0 0 0 2-2v-6H4Z" />
  </svg>
);
export const IconApple = ({ size = 12 }: PlatformGlyphProps) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor">
    <path d="M17.6 12.5c0-2.8 2.3-4.1 2.4-4.2-1.3-1.9-3.3-2.2-4-2.2-1.7-.2-3.3 1-4.2 1s-2.2-1-3.6-1c-1.9 0-3.6 1.1-4.5 2.8-2 3.4-.5 8.4 1.4 11.2.9 1.4 2 2.9 3.5 2.8 1.4-.1 1.9-.9 3.6-.9s2.2.9 3.6.9c1.5 0 2.5-1.4 3.4-2.7a12 12 0 0 0 1.5-3.2c-.1 0-3-1.1-3-4.5ZM14.8 4.5c.8-.9 1.3-2.2 1.2-3.5-1.1 0-2.4.7-3.2 1.6-.7.8-1.3 2.1-1.1 3.3 1.2.1 2.4-.6 3.1-1.4Z" />
  </svg>
);

// ======================== STATUS ========================
// Status is always a dot followed by a word (docs/spec/design-system.md): color is never the
// only cue.

/** The six state colors of the design system. */
export type StateTone = 'ok' | 'busy' | 'held' | 'warn' | 'error' | 'off';

export const STATE_COLOR: Record<StateTone, string> = {
  ok: 'var(--state-ok)',
  busy: 'var(--state-busy)',
  held: 'var(--state-held)',
  warn: 'var(--state-warn)',
  error: 'var(--state-error)',
  off: 'var(--state-off)',
};

export interface StatusProps {
  tone: StateTone;
  children: ReactNode;
  size?: 'sm' | 'md';
  style?: CSSProperties;
}

/** A state dot and the word that names the state. */
export const Status = ({ tone, children, size = 'md', style }: StatusProps) => (
  <span
    style={{
      display: 'inline-flex',
      alignItems: 'center',
      gap: 6,
      fontSize: size === 'sm' ? 12 : 14,
      lineHeight: size === 'sm' ? '16px' : '20px',
      color: 'var(--text-secondary)',
      whiteSpace: 'nowrap',
      ...style,
    }}
  >
    <StatusDot color={STATE_COLOR[tone]} />
    {children}
  </span>
);

export type StatusKey =
  | 'success'
  | 'passed'
  | 'running'
  | 'pending'
  | 'failed'
  | 'free'
  | 'busy'
  | 'offline'
  | 'blocked'
  | 'reserved'
  | 'healed'
  | 'degraded'
  | 'healthy'
  | 'connected';

const STATUS_MAP: Record<StatusKey, { tone: StateTone; label: string }> = {
  success: { tone: 'ok', label: 'Success' },
  passed: { tone: 'ok', label: 'Passed' },
  running: { tone: 'busy', label: 'Running' },
  pending: { tone: 'warn', label: 'Pending' },
  failed: { tone: 'error', label: 'Failed' },
  free: { tone: 'ok', label: 'Available' },
  busy: { tone: 'busy', label: 'Busy' },
  offline: { tone: 'off', label: 'Offline' },
  // Blocking puts a device in maintenance, which the spec colors as a warning.
  blocked: { tone: 'warn', label: 'Blocked' },
  reserved: { tone: 'held', label: 'Reserved' },
  healed: { tone: 'held', label: 'Healed' },
  degraded: { tone: 'warn', label: 'Degraded' },
  healthy: { tone: 'ok', label: 'Healthy' },
  connected: { tone: 'ok', label: 'Connected' },
};

export interface StatusBadgeProps {
  status: StatusKey | string;
  size?: 'sm' | 'md';
  style?: CSSProperties;
  children?: ReactNode;
}

/** A known status key as dot + word; unknown keys show their own text beside a grey dot. */
export const StatusBadge = ({ status, size = 'md', style, children }: StatusBadgeProps) => {
  const cfg = STATUS_MAP[status as StatusKey] ?? { tone: 'off' as const, label: status };
  return (
    <Status tone={cfg.tone} size={size} style={style}>
      {children || cfg.label}
    </Status>
  );
};

export interface CountChip {
  key: string;
  label: string;
  /** Left out while it is not known yet. */
  count?: number;
  /** A status dot beside the word; none for "All". */
  tone?: StateTone;
}

/**
 * A one-click filter: each choice with how many it holds now (the plugin's status bar). For a
 * handful of choices only; a longer list belongs in a FilterPill.
 */
export const CountChips = ({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: string;
  onChange: (key: string) => void;
  options: CountChip[];
}) => (
  <div
    role="group"
    aria-label={label}
    className="flex-none max-w-full overflow-x-auto inline-flex items-center gap-0.5 p-0.5 rounded-control border border-line bg-inset"
  >
    {options.map((o) => {
      const on = value === o.key;
      return (
        <button
          key={o.key}
          type="button"
          aria-pressed={on}
          onClick={() => onChange(o.key)}
          className={`h-7 px-2.5 rounded inline-flex items-center gap-1.5 text-[13px] whitespace-nowrap transition-colors duration-150 ease-out ${
            on ? 'bg-raised text-ink font-medium' : 'text-text-secondary hover:text-ink'
          }`}
          style={on ? { boxShadow: '0 0 0 1px var(--line-control)' } : undefined}
        >
          {o.tone && <StatusDot color={STATE_COLOR[o.tone]} size={6} />}
          {o.label}
          {o.count !== undefined && (
            <span className="tabnum text-text-muted">{o.count.toLocaleString()}</span>
          )}
        </button>
      );
    })}
  </div>
);

export interface StatusDotProps {
  color?: string;
  size?: number;
}

export const StatusDot = ({ color = 'var(--state-off)', size = 8 }: StatusDotProps) => (
  <span
    aria-hidden="true"
    style={{
      width: size,
      height: size,
      borderRadius: 999,
      background: color,
      flex: 'none',
    }}
  />
);

// ======================== TAGS ========================
export interface TagProps {
  children?: ReactNode;
  /** All tones render alike: a neutral outline. Color is reserved for data and state. */
  tone?: 'default' | 'muted' | 'accent';
  style?: CSSProperties;
  onClick?: MouseEventHandler<HTMLSpanElement>;
}

/** A user-defined label such as a device tag: neutral outline, never a colored pill. */
export const Tag = ({ children, style, onClick }: TagProps) => (
  <span
    onClick={onClick}
    style={{
      display: 'inline-flex',
      alignItems: 'center',
      gap: 4,
      height: 20,
      padding: '0 6px',
      borderRadius: 4,
      fontSize: 12,
      lineHeight: '16px',
      color: 'var(--text-secondary)',
      border: '1px solid var(--line)',
      cursor: onClick ? 'pointer' : 'default',
      whiteSpace: 'nowrap',
      ...style,
    }}
  >
    {children}
  </span>
);

// ======================== BUTTONS ========================
export interface BtnProps {
  children?: ReactNode;
  /**
   * `outline` is the same as `secondary`; `danger` is error-colored text on a raised button;
   * `destructive` is the filled red button, only for the confirm inside a confirming dialog.
   * `ghost` (no border, no fill) is for icon buttons; a button with a label left unset is
   * `secondary`, since a bare label reads as text, not as something to press.
   */
  variant?: 'primary' | 'secondary' | 'ghost' | 'outline' | 'danger' | 'destructive';
  size?: 'sm' | 'md' | 'lg';
  icon?: ReactNode;
  iconRight?: ReactNode;
  style?: CSSProperties;
  onClick?: MouseEventHandler<HTMLButtonElement>;
  active?: boolean;
  title?: string;
  disabled?: boolean;
  /** Left unset, a Btn inside a form submits it, as before. */
  type?: 'button' | 'submit';
  /** Extra classes, such as responsive visibility (`hidden md:inline-flex`). */
  className?: string;
  /** Accessible name when the visible label can be hidden (a label shown only at some widths). */
  ariaLabel?: string;
  /**
   * A toggle's state and a disclosure's, passed to the button. Named here because JSX accepts
   * any hyphenated attribute on a component, so an unnamed one compiles and is silently dropped.
   */
  'aria-pressed'?: boolean;
  'aria-expanded'?: boolean;
}

const BTN_VARIANT: Record<NonNullable<BtnProps['variant']>, string> = {
  primary: 'bg-brand text-on-brand border border-brand hover:bg-brand-ink hover:border-brand-ink',
  secondary:
    'bg-raised text-ink border border-line-control hover:bg-inset hover:border-line-control-strong',
  outline:
    'bg-raised text-ink border border-line-control hover:bg-inset hover:border-line-control-strong',
  ghost:
    'bg-transparent text-text-secondary border border-transparent hover:bg-inset hover:text-ink',
  danger:
    'bg-raised text-state-error-text border border-line-control hover:bg-inset hover:border-line-control-strong',
  destructive: 'bg-state-error text-on-primary border border-state-error hover:bg-state-error/85',
};

// 28px in table rows and toolbars (sm), 32px elsewhere (md), 36px in forms (lg).
const BTN_SIZE: Record<NonNullable<BtnProps['size']>, string> = {
  sm: 'h-7 px-2.5 text-[13px]',
  md: 'h-8 px-3 text-[13px]',
  lg: 'h-9 px-4 text-sm',
};

export const Btn = ({
  children,
  variant,
  size = 'md',
  icon,
  iconRight,
  style,
  onClick,
  active,
  title,
  disabled,
  type,
  className = '',
  ariaLabel,
  'aria-pressed': ariaPressed,
  'aria-expanded': ariaExpanded,
}: BtnProps) => (
  <button
    type={type}
    onClick={onClick}
    title={title}
    aria-label={ariaLabel ?? (!children ? title : undefined)}
    aria-pressed={ariaPressed}
    aria-expanded={ariaExpanded}
    disabled={disabled}
    className={`inline-flex items-center justify-center gap-1.5 rounded-control font-medium whitespace-nowrap transition-colors duration-150 ease-out disabled:opacity-40 disabled:cursor-not-allowed disabled:pointer-events-none ${BTN_SIZE[size]} ${BTN_VARIANT[variant ?? (children ? 'secondary' : 'ghost')]} ${active ? '!bg-inset' : ''} ${className}`}
    style={style}
  >
    {icon}
    {children}
    {iconRight}
  </button>
);

// ======================== FIELDS ========================
/** A raised, 1px-bordered control for inputs and selects in forms (36px tall). */
export const controlStyle: CSSProperties = {
  height: 36,
  padding: '0 12px',
  background: 'var(--surface-raised)',
  border: '1px solid var(--line-control)',
  borderRadius: 6,
  color: 'var(--text-primary)',
  fontSize: 14,
};

export interface FieldProps {
  label: string;
  children: ReactNode;
  /** Helper text below the control, in caption size. */
  help?: ReactNode;
  /** Error text below the control; the control keeps what was entered. */
  error?: ReactNode;
}

/**
 * A small set of mutually exclusive views or modes (List | Calendar, Day | Week): pressed
 * buttons in an inset track, the chosen one raised.
 */
export function Segmented<K extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: K;
  options: readonly (readonly [K, string])[];
  onChange: (k: K) => void;
}) {
  return (
    <div
      role="group"
      aria-label={label}
      className="inline-flex h-8 flex-none items-center rounded-control border border-line bg-inset p-0.5"
    >
      {options.map(([k, text]) => (
        <button
          key={k}
          type="button"
          aria-pressed={value === k}
          onClick={() => onChange(k)}
          className={`h-full whitespace-nowrap rounded px-2.5 text-xs font-medium transition-colors duration-150 ease-out ${
            value === k ? 'bg-raised text-ink' : 'text-text-secondary hover:text-ink'
          }`}
          style={value === k ? { boxShadow: '0 0 0 1px var(--line-control)' } : undefined}
        >
          {text}
        </button>
      ))}
    </div>
  );
}

/** A visible label above its control, with optional helper or error text below. */
export const Field = ({ label, children, help, error }: FieldProps) => (
  <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
    <span
      style={{
        fontSize: 14,
        lineHeight: '20px',
        fontWeight: 500,
        letterSpacing: '-0.28px',
        color: 'var(--text-primary)',
      }}
    >
      {label}
    </span>
    {children}
    {error ? (
      <FieldError>{error}</FieldError>
    ) : help ? (
      <span style={{ fontSize: 12, lineHeight: '16px', color: 'var(--text-muted)' }}>{help}</span>
    ) : null}
  </label>
);

/** An error line: icon and text in the error color. */
export const FieldError = ({ children, style }: { children: ReactNode; style?: CSSProperties }) => (
  <span
    role="alert"
    style={{
      display: 'inline-flex',
      alignItems: 'flex-start',
      gap: 6,
      fontSize: 12,
      lineHeight: '16px',
      color: 'var(--state-error-text)',
      ...style,
    }}
  >
    <IconAlert size={14} style={{ marginTop: 1 }} />
    <span>{children}</span>
  </span>
);

export interface InputProps {
  icon?: ReactNode;
  placeholder?: string;
  value?: string;
  onChange?: ChangeEventHandler<HTMLInputElement>;
  style?: CSSProperties;
  kbd?: ReactNode;
}

/** A compact (32px) text input for toolbars such as search. */
export const Input = ({ icon, placeholder, value, onChange, style, kbd }: InputProps) => (
  <label
    className="inline-flex items-center gap-2 h-8 px-2.5 bg-raised border border-line-control rounded-control text-text-muted focus-within:border-line-control-strong has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-focus"
    style={style}
  >
    {icon}
    {/* The ring is drawn on the bordered box above, not inside it. */}
    <input
      placeholder={placeholder}
      aria-label={placeholder}
      value={value}
      onChange={onChange}
      className="bg-transparent border-0 text-ink placeholder:text-text-placeholder w-full text-sm min-w-0 focus-visible:outline-none"
    />
    {kbd && <Kbd>{kbd}</Kbd>}
  </label>
);

export interface KbdProps {
  children?: ReactNode;
}

export const Kbd = ({ children }: KbdProps) => (
  <kbd
    style={{
      padding: '0 5px',
      fontSize: 12,
      lineHeight: '18px',
      fontFamily: 'inherit',
      color: 'var(--text-muted)',
      border: '1px solid var(--line)',
      borderRadius: 4,
      background: 'var(--surface-raised)',
    }}
  >
    {children}
  </kbd>
);

// ======================== CARD / PANEL ========================
export interface PanelProps {
  title?: ReactNode;
  subtitle?: ReactNode;
  right?: ReactNode;
  children?: ReactNode;
  style?: CSSProperties;
  bodyStyle?: CSSProperties;
  noPad?: boolean;
}

/** A card for one real group (a device, a form, a table): raised, 1px line, 12px radius. */
export const Panel = ({
  title,
  subtitle,
  right,
  children,
  style,
  bodyStyle,
  noPad,
}: PanelProps) => (
  <section
    className="bg-raised border border-line rounded-card flex flex-col min-h-0"
    style={style}
  >
    {(title || right) && (
      // The right-hand controls wrap under the title when the panel is too narrow for both.
      <header className="flex flex-wrap items-center gap-3 px-4 py-2.5 border-b border-line flex-none">
        <div className="flex-1 min-w-[min(100%,12rem)]">
          {title && (
            <h2 className="m-0 text-[14px] leading-5 font-semibold tracking-[-0.14px] text-ink">
              {title}
            </h2>
          )}
          {subtitle && <div className="text-xs leading-4 text-text-muted mt-0.5">{subtitle}</div>}
        </div>
        {right}
      </header>
    )}
    <div className={noPad ? 'flex-1 min-h-0' : 'flex-1 min-h-0 p-4'} style={bodyStyle}>
      {children}
    </div>
  </section>
);

// ======================== Live marker ========================
export interface LiveDotProps {
  label?: string;
}

/** A still dot and the word Live (no pulsing animation). */
export const LiveDot = ({ label = 'Live' }: LiveDotProps) => (
  <Status tone="busy" size="sm">
    {label}
  </Status>
);

// ======================== PLATFORM ICON ========================
export interface PlatformProps {
  os: PlatformOS;
  size?: number;
  showLabel?: boolean;
}

/** Platform glyph in the surrounding text color; with `showLabel`, the platform name. */
export const Platform = ({ os, size = 12, showLabel }: PlatformProps) => {
  const Comp = os === 'android' ? IconAndroid : IconApple;
  return (
    <span
      style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color: 'var(--text-muted)' }}
      aria-label={os === 'android' ? 'Android' : 'iOS'}
    >
      <Comp size={size} />
      {showLabel && <span style={{ fontSize: 12 }}>{os === 'android' ? 'Android' : 'iOS'}</span>}
    </span>
  );
};

// ======================== Sparkline ========================
// Small inline SVG sparkline. data: number[], w/h in px. Flat fill, no gradient.
export interface SparklineProps {
  data: number[];
  w?: number;
  h?: number;
  color?: string;
  fill?: boolean;
  strokeW?: number;
  showDot?: boolean;
}

export const Sparkline = ({
  data,
  w = 120,
  h = 28,
  color = 'var(--chart-1)',
  fill = true,
  strokeW = 1.5,
  showDot,
}: SparklineProps) => {
  if (!data || data.length === 0) return null;
  const min = Math.min(...data),
    max = Math.max(...data);
  const range = max - min || 1;
  const step = w / (data.length - 1 || 1);
  const pts: [number, number][] = data.map((d, i) => [
    i * step,
    h - ((d - min) / range) * (h - 4) - 2,
  ]);
  const path = pts
    .map((p, i) => `${i === 0 ? 'M' : 'L'}${p[0].toFixed(1)},${p[1].toFixed(1)}`)
    .join(' ');
  const area = `${path} L${w},${h} L0,${h} Z`;
  const last = pts[pts.length - 1]!;
  return (
    <svg width={w} height={h} style={{ display: 'block' }} aria-hidden="true">
      {fill && <path d={area} fill={color} fillOpacity={0.12} />}
      <path
        d={path}
        fill="none"
        stroke={color}
        strokeWidth={strokeW}
        strokeLinejoin="round"
        strokeLinecap="round"
      />
      {showDot && <circle cx={last[0]} cy={last[1]} r={2} fill={color} />}
    </svg>
  );
};

// ======================== Bar chart (small) ========================
export interface BarChartProps {
  data: number[];
  w?: number;
  h?: number;
  color?: string;
  labels?: string[];
}

/** Bars from a zero baseline on one shared scale. */
export const BarChart = ({ data, w = 200, h = 60, color = 'var(--chart-1)' }: BarChartProps) => {
  if (!data) return null;
  const max = Math.max(...data) || 1;
  const bw = w / data.length;
  return (
    <svg width={w} height={h} style={{ display: 'block' }} aria-hidden="true">
      {data.map((d, i) => {
        const bh = (d / max) * (h - 10);
        return (
          <rect
            key={i}
            x={i * bw + 1}
            y={h - bh - 1}
            width={bw - 2}
            height={bh}
            fill={color}
            rx={1}
          />
        );
      })}
    </svg>
  );
};

// ======================== Heartbeat indicator ========================
export interface HeartbeatProps {
  age: number;
}

/** A heartbeat age in seconds as short text; a negative age means none was ever received. */
export const fmtAge = (sec: number): string => {
  if (sec < 0) return 'never';
  if (sec < 120) return `${sec}s`;
  if (sec < 7200) return `${Math.round(sec / 60)}m`;
  if (sec < 172800) return `${Math.round(sec / 3600)}h`;
  return `${Math.round(sec / 86400)}d`;
};

export const Heartbeat = ({ age }: HeartbeatProps) => {
  // age in seconds; negative when no heartbeat has arrived yet
  const tone: StateTone = age < 0 || age > 30 ? 'error' : age < 5 ? 'ok' : 'warn';
  return (
    <Status tone={tone} size="sm">
      <span className="tabnum">{age < 0 ? 'No heartbeat yet' : `${fmtAge(age)} ago`}</span>
    </Status>
  );
};

// ======================== Toggle ========================
export interface ToggleProps {
  checked: boolean;
  onChange: (next: boolean) => void;
  label?: ReactNode;
  disabled?: boolean;
  /** Tooltip; with `disabled`, say why the switch cannot be used. */
  title?: string;
}

export const Toggle = ({ checked, onChange, label, disabled, title }: ToggleProps) => (
  <button
    role="switch"
    aria-checked={checked}
    onClick={() => onChange(!checked)}
    disabled={disabled}
    title={title}
    style={{
      display: 'inline-flex',
      alignItems: 'center',
      gap: 8,
      color: 'var(--text-secondary)',
      fontSize: 14,
      opacity: disabled ? 0.4 : undefined,
      cursor: disabled ? 'not-allowed' : undefined,
    }}
  >
    <span
      style={{
        width: 28,
        height: 16,
        borderRadius: 999,
        background: checked ? 'var(--text-primary)' : 'var(--surface-inset)',
        border: `1px solid ${checked ? 'var(--text-primary)' : 'var(--line-strong)'}`,
        position: 'relative',
        transition: 'background-color 0.15s ease-out',
        flex: 'none',
      }}
    >
      <span
        style={{
          position: 'absolute',
          top: 2,
          left: checked ? 14 : 2,
          width: 10,
          height: 10,
          borderRadius: 999,
          background: checked ? 'var(--on-primary)' : 'var(--text-muted)',
          transition: 'left 0.15s ease-out',
        }}
      />
    </span>
    {label}
  </button>
);

// ======================== EMPTY / ERROR / LOADING ========================
export interface EmptyStateProps {
  icon?: ComponentType<{ size?: number }>;
  title: string;
  note?: string;
  action?: ReactNode;
  compact?: boolean;
  /**
   * One left-aligned line inside a panel, for an empty list that is good news ("Nothing needs
   * attention"): no icon, the note beside the title.
   */
  inline?: boolean;
}

/** What is missing, in one sentence, and the one action that fixes it. */
export const EmptyState = ({ icon: Ic, title, note, action, compact, inline }: EmptyStateProps) =>
  inline ? (
    <div
      role="status"
      style={{
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'baseline',
        gap: '4px 8px',
        padding: '12px 16px',
        fontSize: 13,
        lineHeight: '20px',
      }}
    >
      <span style={{ color: 'var(--text-primary)', fontWeight: 500 }}>{title}</span>
      {note && <span style={{ color: 'var(--text-muted)' }}>{note}</span>}
      {action}
    </div>
  ) : (
    <div
      role="status"
      style={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        gap: compact ? 8 : 12,
        padding: compact ? '16px' : '32px 24px',
        color: 'var(--text-muted)',
      }}
    >
      {Ic && <Ic size={20} />}
      <div style={{ textAlign: 'center', maxWidth: 400 }}>
        <div style={{ fontSize: 14, color: 'var(--text-primary)', fontWeight: 500 }}>{title}</div>
        {note && (
          <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginTop: 4 }}>{note}</div>
        )}
      </div>
      {action}
    </div>
  );

/** A load error as text. */
export const LoadError = ({ error }: { error: Error }) => (
  <div style={{ padding: 16 }}>
    <FieldError style={{ fontSize: 14, lineHeight: '20px' }}>
      Failed to load: {error.message}
    </FieldError>
  </div>
);

export interface ErrorBannerProps {
  title?: string;
  error: Error | string;
  onRetry?: () => void;
}

export const ErrorBanner = ({ title = 'Failed to load', error, onRetry }: ErrorBannerProps) => {
  const msg = typeof error === 'string' ? error : (error?.message ?? String(error));
  return (
    <div
      role="alert"
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        padding: '10px 12px',
        background: 'var(--surface-raised)',
        border: '1px solid var(--line)',
        borderRadius: 6,
        color: 'var(--text-secondary)',
        fontSize: 14,
      }}
    >
      <span
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          color: 'var(--state-error-text)',
          fontWeight: 500,
        }}
      >
        <IconAlert size={16} />
        {title}
      </span>
      <span>{msg}</span>
      {onRetry && (
        <span style={{ marginLeft: 'auto' }}>
          <Btn type="button" variant="secondary" size="sm" onClick={onRetry}>
            Retry
          </Btn>
        </span>
      )}
    </div>
  );
};

// Skeleton placeholder — reserves space while async data loads.
// Pass explicit width/height so there's zero layout shift once data arrives.
export interface SkeletonProps {
  width?: number | string;
  height?: number | string;
  style?: CSSProperties;
}
export const Skeleton = ({ width = '100%', height = 14, style }: SkeletonProps) => (
  <span
    className="skeleton"
    aria-hidden="true"
    style={{ display: 'inline-block', width, height, ...style }}
  />
);

// ======================== FOCUS TRAP ========================
const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

// Open traps, newest last: only the top one handles Tab, so a dialog opened over another keeps
// focus in itself.
const trapStack: RefObject<HTMLElement>[] = [];

/**
 * Keeps Tab and Shift+Tab inside `ref` while `active` (default: while mounted): for modals
 * (Dialog, the navigation drawer, the command palette), whose page behind is covered.
 */
export function useFocusTrap(ref: RefObject<HTMLElement>, active = true) {
  useEffect(() => {
    if (!active) return;
    trapStack.push(ref);
    const onKey = (e: KeyboardEvent) => {
      const box = ref.current;
      if (e.key !== 'Tab' || !box || trapStack[trapStack.length - 1] !== ref) return;
      const items = [...box.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
        (el) => el.getClientRects().length > 0,
      );
      if (items.length === 0) {
        e.preventDefault();
        return;
      }
      const first = items[0]!;
      const last = items[items.length - 1]!;
      const at = document.activeElement;
      if (e.shiftKey && (at === first || !box.contains(at))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (at === last || !box.contains(at))) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      trapStack.splice(trapStack.indexOf(ref), 1);
    };
  }, [ref, active]);
}

// ======================== DIALOG ========================
export interface DialogProps {
  title: string;
  onClose: () => void;
  /** While true, Escape and the backdrop do not close the dialog (a request is in flight). */
  busy?: boolean;
  /** When set, the body is a form and Enter submits it. */
  onSubmit?: (e: FormEvent) => void;
  width?: number;
  children: ReactNode;
  /** Buttons, right-aligned under the body. */
  actions?: ReactNode;
}

/**
 * Closes a side panel on Escape, unless a modal dialog or a menu already took the key: a dialog
 * opened from the panel closes first and leaves the panel where it was.
 */
export function useEscapeToClose(onClose: () => void): void {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (document.querySelector('[aria-modal="true"]')) return;
      onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
}

/**
 * A modal dialog: raised surface, menu border and shadow, 12px radius. Escape and a backdrop click
 * close it; focus moves into it on open, Tab stays inside it, and focus goes back to where it was
 * on close.
 */
export const Dialog = ({
  title,
  onClose,
  busy,
  onSubmit,
  width = 400,
  children,
  actions,
}: DialogProps) => {
  const titleId = useId();
  const box = useRef<HTMLDivElement>(null);
  useFocusTrap(box);
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    const first = box.current?.querySelector<HTMLElement>(
      'input, select, textarea, button:not([disabled])',
    );
    first?.focus();
    return () => before?.focus?.();
  }, []);
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      // An Escape a menu inside the dialog already took (preventDefault) closes only that menu.
      if (ev.key === 'Escape' && !busy && !ev.defaultPrevented) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  const body = (
    <>
      <h2
        id={titleId}
        style={{
          margin: 0,
          fontSize: 16,
          lineHeight: '24px',
          fontWeight: 600,
          letterSpacing: '-0.32px',
          color: 'var(--text-primary)',
        }}
      >
        {title}
      </h2>
      {children}
      {actions && (
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>{actions}</div>
      )}
    </>
  );
  const pad: CSSProperties = { padding: 24, display: 'flex', flexDirection: 'column', gap: 16 };

  return (
    <div
      onClick={() => !busy && onClose()}
      style={{
        position: 'fixed',
        inset: 0,
        background: 'color-mix(in srgb, var(--surface-canvas) 70%, transparent)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 100,
      }}
    >
      <div
        ref={box}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={(e) => e.stopPropagation()}
        style={{
          width,
          maxWidth: 'calc(100vw - 32px)',
          background: 'var(--surface-raised)',
          border: '1px solid var(--line-menu)',
          borderRadius: 12,
          boxShadow: 'var(--shadow-menu)',
        }}
      >
        {onSubmit ? (
          <form onSubmit={onSubmit} style={pad}>
            {body}
          </form>
        ) : (
          <div style={pad}>{body}</div>
        )}
      </div>
    </div>
  );
};

// ======================== MENU ========================
export interface MenuItem {
  label: string;
  onSelect: () => void;
  danger?: boolean;
  disabled?: boolean;
}

/**
 * A button that opens a short list of actions. Escape or a click outside closes it; arrow keys
 * move between items.
 */
export const Menu = ({
  label,
  icon,
  items,
}: {
  /** Accessible name of the trigger, also its tooltip. */
  label: string;
  icon: ReactNode;
  items: MenuItem[];
}) => {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false);
    };
    // Capture phase, before a Dialog's own Escape listener: an open menu takes Escape for itself
    // and marks it handled, so the Dialog around it stays open.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey, true);
    wrap.current?.querySelector<HTMLElement>('[role="menuitem"]:not([disabled])')?.focus();
    return () => {
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [open]);

  const onListKey = (e: React.KeyboardEvent) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const el = [
      ...(wrap.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([disabled])') ?? []),
    ];
    const i = el.indexOf(document.activeElement as HTMLElement);
    el[(i + (e.key === 'ArrowDown' ? 1 : -1) + el.length) % el.length]?.focus();
  };

  return (
    <div ref={wrap} style={{ position: 'relative', display: 'inline-flex' }}>
      <button
        type="button"
        title={label}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="inline-flex items-center justify-center h-8 w-8 rounded-control text-text-secondary hover:bg-inset hover:text-ink transition-colors duration-150 ease-out"
      >
        {icon}
      </button>
      {open && (
        <div
          role="menu"
          aria-label={label}
          onKeyDown={onListKey}
          className="absolute right-0 top-full mt-1 z-30 min-w-[160px] py-1 bg-raised border border-line-menu rounded-control"
          style={{ boxShadow: 'var(--shadow-menu)' }}
        >
          {items.map((it) => (
            <button
              key={it.label}
              type="button"
              role="menuitem"
              disabled={it.disabled}
              onClick={() => {
                setOpen(false);
                it.onSelect();
              }}
              className={`w-full text-left h-8 px-3 text-sm hover:bg-inset focus-visible:bg-inset disabled:opacity-40 ${
                it.danger ? 'text-state-error-text' : 'text-ink'
              }`}
            >
              {it.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
};

/**
 * An on/off switch. The state is spelled out beside it (On / Off) so it never rests on position
 * or colour alone; the knob takes tokens that contrast with the track in both themes.
 */
export function Switch({
  on,
  onChange,
  label,
  disabled,
}: {
  on: boolean;
  onChange: (v: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <span className="inline-flex flex-none items-center gap-2">
      <span className="w-6 text-right text-xs font-medium text-text-secondary" aria-hidden="true">
        {on ? 'On' : 'Off'}
      </span>
      <button
        type="button"
        role="switch"
        aria-checked={on}
        aria-label={label}
        disabled={disabled}
        onClick={() => onChange(!on)}
        className="relative h-5 w-9 flex-none rounded-full transition-colors duration-150 disabled:opacity-40"
        style={{ background: on ? 'var(--text-primary)' : 'var(--line-strong)' }}
      >
        <span
          className="absolute left-0.5 top-0.5 h-4 w-4 rounded-full transition-transform duration-150"
          style={{
            background: on ? 'var(--on-primary)' : 'var(--text-muted)',
            transform: on ? 'translateX(16px)' : undefined,
          }}
        />
      </button>
    </span>
  );
}
