/* Core primitives: icons, status badges, chips, buttons. */

import type {
  ReactNode,
  CSSProperties,
  ComponentType,
  MouseEventHandler,
  ChangeEventHandler,
} from 'react';
import type { Platform as PlatformOS } from './types';
import { isLegacyForbidden } from './api';

// ======================== ICONS ========================
// Tiny inline SVGs. stroke=1.5, 14x14 default. Match JetBrains/Linear feel.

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

// ======================== STATUS BADGE ========================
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

interface StatusCfg {
  fg: string;
  bg: string;
  label: string;
  dot?: boolean;
  pulse?: boolean;
}

const STATUS_MAP: Record<StatusKey, StatusCfg> = {
  success: { fg: 'var(--ok)', bg: 'var(--ok-bg)', label: 'success', dot: true },
  passed: { fg: 'var(--ok)', bg: 'var(--ok-bg)', label: 'passed', dot: true },
  running: { fg: 'var(--run)', bg: 'var(--run-bg)', label: 'running', dot: true, pulse: true },
  pending: { fg: 'var(--warn)', bg: 'var(--warn-bg)', label: 'pending', dot: true },
  failed: { fg: 'var(--fail)', bg: 'var(--fail-bg)', label: 'failed', dot: true },
  free: { fg: 'var(--ok)', bg: 'var(--ok-bg)', label: 'free' },
  busy: { fg: 'var(--run)', bg: 'var(--run-bg)', label: 'busy', pulse: true },
  offline: { fg: 'var(--off)', bg: 'var(--off-bg)', label: 'offline' },
  blocked: { fg: 'var(--fail)', bg: 'var(--fail-bg)', label: 'blocked' },
  reserved: { fg: 'var(--heal)', bg: 'var(--heal-bg)', label: 'reserved' },
  healed: { fg: 'var(--heal)', bg: 'var(--heal-bg)', label: 'healed' },
  degraded: { fg: 'var(--warn)', bg: 'var(--warn-bg)', label: 'degraded', dot: true },
  healthy: { fg: 'var(--ok)', bg: 'var(--ok-bg)', label: 'healthy', dot: true },
  connected: { fg: 'var(--ok)', bg: 'var(--ok-bg)', label: 'connected', dot: true },
};

export interface StatusBadgeProps {
  status: StatusKey | string;
  size?: 'sm' | 'md';
  style?: CSSProperties;
  children?: ReactNode;
}

export const StatusBadge = ({ status, size = 'md', style, children }: StatusBadgeProps) => {
  const cfg: StatusCfg = STATUS_MAP[status as StatusKey] || {
    fg: 'var(--fg-2)',
    bg: 'var(--bg-3)',
    label: status,
  };
  const h = size === 'sm' ? 18 : 22;
  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        height: h,
        padding: size === 'sm' ? '0 6px' : '0 8px',
        borderRadius: 4,
        fontSize: size === 'sm' ? 10.5 : 11,
        color: cfg.fg,
        background: cfg.bg,
        border: `1px solid ${cfg.fg}33`,
        textTransform: 'uppercase',
        letterSpacing: '.05em',
        fontWeight: 500,
        ...style,
      }}
    >
      {cfg.dot && <StatusDot color={cfg.fg} pulse={cfg.pulse} />}
      {children || cfg.label}
    </span>
  );
};

export interface StatusDotProps {
  color?: string;
  pulse?: boolean;
  size?: number;
}

export const StatusDot = ({ color = 'var(--fg-2)', pulse = false, size = 6 }: StatusDotProps) => (
  <span
    style={{
      width: size,
      height: size,
      borderRadius: 999,
      background: color,
      boxShadow: pulse ? `0 0 0 0 ${color}55` : 'none',
      animation: pulse ? 'pulse-dot 1.6s ease-in-out infinite' : 'none',
      color,
      flex: 'none',
    }}
  />
);

// ======================== CHIPS / TAGS ========================
export interface TagProps {
  children?: ReactNode;
  tone?: 'default' | 'muted' | 'accent';
  style?: CSSProperties;
  onClick?: MouseEventHandler<HTMLSpanElement>;
}

export const Tag = ({ children, tone = 'default', style, onClick }: TagProps) => {
  const tones = {
    default: { fg: 'var(--fg-1)', bg: 'var(--bg-3)', br: 'var(--line-2)' },
    muted: { fg: 'var(--fg-2)', bg: 'transparent', br: 'var(--line-2)' },
    accent: { fg: 'var(--acc-400)', bg: 'var(--acc-900)44', br: 'var(--acc-600)55' },
  };
  const t = tones[tone];
  return (
    <span
      onClick={onClick}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 4,
        padding: '2px 6px',
        borderRadius: 3,
        fontSize: 10.5,
        color: t.fg,
        background: t.bg,
        border: `1px solid ${t.br}`,
        cursor: onClick ? 'pointer' : 'default',
        whiteSpace: 'nowrap',
        ...style,
      }}
    >
      {children}
    </span>
  );
};

// ======================== BUTTONS ========================
export interface BtnProps {
  children?: ReactNode;
  variant?: 'primary' | 'secondary' | 'ghost' | 'outline' | 'danger';
  size?: 'sm' | 'md' | 'lg';
  icon?: ReactNode;
  iconRight?: ReactNode;
  style?: CSSProperties;
  onClick?: MouseEventHandler<HTMLButtonElement>;
  active?: boolean;
  title?: string;
  disabled?: boolean;
}

export const Btn = ({
  children,
  variant = 'ghost',
  size = 'md',
  icon,
  iconRight,
  style,
  onClick,
  active,
  title,
  disabled,
}: BtnProps) => {
  // Tailwind class bundles per variant — match Magic Patterns reference.
  const variantClasses: Record<string, string> = {
    primary: 'bg-emerald-500 hover:bg-emerald-400 text-black border border-emerald-500',
    secondary: 'bg-elevated hover:bg-hover text-text-primary border border-border-subtle',
    ghost:
      'bg-transparent hover:bg-hover text-text-secondary hover:text-text-primary border border-transparent',
    outline: 'bg-transparent hover:bg-hover text-text-primary border border-border-subtle',
    danger: 'bg-transparent hover:bg-red-500/10 text-red-400 border border-red-500/30',
  };
  const sizeClasses: Record<string, string> = {
    sm: 'h-7 px-2.5 text-[11px]',
    md: 'h-8 px-3 text-xs',
    lg: 'h-9 px-4 text-sm',
  };
  const activeCls = active ? 'bg-hover' : '';
  return (
    <button
      onClick={onClick}
      title={title}
      aria-label={!children ? title : undefined}
      disabled={disabled}
      className={`inline-flex items-center gap-1.5 rounded-lg font-medium transition-colors duration-150 disabled:opacity-40 disabled:cursor-not-allowed ${sizeClasses[size]} ${variantClasses[variant]} ${activeCls}`}
      style={style}
    >
      {icon}
      {children}
      {iconRight}
    </button>
  );
};

// ======================== FIELD / INPUT ========================
export interface InputProps {
  icon?: ReactNode;
  placeholder?: string;
  value?: string;
  onChange?: ChangeEventHandler<HTMLInputElement>;
  style?: CSSProperties;
  kbd?: ReactNode;
}

export const Input = ({ icon, placeholder, value, onChange, style, kbd }: InputProps) => (
  <label
    style={{
      display: 'inline-flex',
      alignItems: 'center',
      gap: 8,
      height: 28,
      padding: '0 10px',
      background: 'var(--bg-2-solid)',
      border: '1px solid var(--line-1)',
      borderRadius: 5,
      color: 'var(--fg-2)',
      ...style,
    }}
  >
    {icon}
    <input
      placeholder={placeholder}
      value={value}
      onChange={onChange}
      style={{
        background: 'transparent',
        border: 0,
        outline: 'none',
        color: 'var(--fg-0)',
        width: '100%',
        fontSize: 12,
        fontFamily: 'var(--font-mono)',
      }}
    />
    {kbd && <Kbd>{kbd}</Kbd>}
  </label>
);

export interface KbdProps {
  children?: ReactNode;
}

export const Kbd = ({ children }: KbdProps) => (
  <span
    style={{
      padding: '1px 5px',
      fontSize: 10,
      color: 'var(--fg-2)',
      border: '1px solid var(--line-2)',
      borderBottomWidth: 2,
      borderRadius: 3,
      background: 'var(--bg-1)',
    }}
  >
    {children}
  </span>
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
    className="bg-card border border-border-subtle rounded-xl flex flex-col min-h-0"
    style={style}
  >
    {(title || right) && (
      <header className="flex items-center gap-3 px-5 py-4 border-b border-border-subtle flex-none">
        <div className="flex-1 min-w-0">
          {title && <div className="text-sm font-semibold text-text-primary">{title}</div>}
          {subtitle && <div className="text-xs text-text-muted mt-0.5">{subtitle}</div>}
        </div>
        {right}
      </header>
    )}
    <div className={noPad ? 'flex-1 min-h-0' : 'flex-1 min-h-0 p-5'} style={bodyStyle}>
      {children}
    </div>
  </section>
);

// ======================== Pulse Dot (live) ========================
export interface LiveDotProps {
  label?: string;
}

export const LiveDot = ({ label = 'LIVE' }: LiveDotProps) => (
  <span
    style={{
      display: 'inline-flex',
      alignItems: 'center',
      gap: 5,
      fontSize: 10,
      color: 'var(--fail)',
      letterSpacing: '.1em',
    }}
  >
    <StatusDot color="var(--fail)" pulse size={6} />
    {label}
  </span>
);

// ======================== PLATFORM ICON ========================
export interface PlatformProps {
  os: PlatformOS;
  size?: number;
  showLabel?: boolean;
}

export const Platform = ({ os, size = 12, showLabel }: PlatformProps) => {
  const Comp = os === 'android' ? IconAndroid : IconApple;
  const color = os === 'android' ? '#a4cc39' : '#e7ecea';
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color }}>
      <Comp size={size} />
      {showLabel && <span style={{ fontSize: 10.5, textTransform: 'uppercase' }}>{os}</span>}
    </span>
  );
};

// ======================== Sparkline ========================
// Small inline SVG sparkline. data: number[], w/h in px.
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
  color = 'var(--acc-500)',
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
    <svg width={w} height={h} style={{ display: 'block' }}>
      {fill && (
        <>
          <defs>
            <linearGradient id={`sg-${color}`} x1="0" x2="0" y1="0" y2="1">
              <stop offset="0" stopColor={color} stopOpacity="0.22" />
              <stop offset="1" stopColor={color} stopOpacity="0" />
            </linearGradient>
          </defs>
          <path d={area} fill={`url(#sg-${color})`} />
        </>
      )}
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

export const BarChart = ({ data, w = 200, h = 60, color = 'var(--acc-500)' }: BarChartProps) => {
  if (!data) return null;
  const max = Math.max(...data) || 1;
  const bw = w / data.length;
  return (
    <svg width={w} height={h} style={{ display: 'block' }}>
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
            opacity={0.3 + 0.7 * (d / max)}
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

export const Heartbeat = ({ age }: HeartbeatProps) => {
  // age in seconds
  const fresh = age < 5,
    stale = age > 30;
  const color = stale ? 'var(--fail)' : fresh ? 'var(--ok)' : 'var(--warn)';
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, color }}>
      <StatusDot color={color} pulse={fresh} size={6} />
      <span style={{ color: 'var(--fg-1)', fontSize: 11 }}>{age}s ago</span>
    </span>
  );
};

// ======================== KBD / Shortcut hint ========================
// ======================== Toggle ========================
export interface ToggleProps {
  checked: boolean;
  onChange: (next: boolean) => void;
  label?: ReactNode;
}

export const Toggle = ({ checked, onChange, label }: ToggleProps) => (
  <button
    onClick={() => onChange(!checked)}
    style={{
      display: 'inline-flex',
      alignItems: 'center',
      gap: 8,
      color: 'var(--fg-1)',
      fontSize: 11.5,
    }}
  >
    <span
      style={{
        width: 26,
        height: 14,
        borderRadius: 999,
        background: checked ? 'var(--acc-600)' : 'var(--bg-4)',
        border: `1px solid ${checked ? 'var(--acc-600)' : 'var(--line-2)'}`,
        position: 'relative',
        transition: 'all 0.12s',
      }}
    >
      <span
        style={{
          position: 'absolute',
          top: 1,
          left: checked ? 13 : 1,
          width: 10,
          height: 10,
          borderRadius: 999,
          background: checked ? '#001812' : 'var(--fg-1)',
          transition: 'all 0.12s',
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
}

export const EmptyState = ({ icon: Ic, title, note, action, compact }: EmptyStateProps) => (
  <div
    role="status"
    style={{
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'center',
      gap: compact ? 8 : 12,
      padding: compact ? '20px 16px' : '40px 24px',
      color: 'var(--fg-3)',
    }}
  >
    {Ic && (
      <div
        style={{
          width: compact ? 40 : 52,
          height: compact ? 40 : 52,
          borderRadius: 10,
          background: 'var(--bg-1)',
          border: '1px solid var(--line-2)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          color: 'var(--acc-500)',
        }}
      >
        <Ic size={compact ? 18 : 22} />
      </div>
    )}
    <div style={{ textAlign: 'center', maxWidth: 360 }}>
      <div style={{ fontSize: 13, color: 'var(--fg-1)', fontWeight: 500 }}>{title}</div>
      {note && (
        <div style={{ fontSize: 11.5, color: 'var(--fg-3)', marginTop: 4, lineHeight: 1.5 }}>
          {note}
        </div>
      )}
    </div>
    {action}
  </div>
);

/**
 * Shown where a screen reads an instance-wide (legacy) Hub route, which answers 403
 * `legacy:access` to anyone but a platform administrator.
 */
export const NeedsPlatformAdmin = ({ compact }: { compact?: boolean }) => (
  <EmptyState
    icon={IconAlert}
    compact={compact}
    title="Needs a platform administrator"
    note="This view reads instance-wide data that only a platform administrator can see. Remote control and Reservations work for your organisation."
  />
);

/** A load error as text, or the platform-administrator notice for a legacy 403. */
export const LoadError = ({ error }: { error: Error }) =>
  isLegacyForbidden(error) ? (
    <NeedsPlatformAdmin compact />
  ) : (
    <div style={{ padding: 16, color: 'var(--fail)', fontSize: 12 }}>
      Failed to load: {error.message}
    </div>
  );

export interface ErrorBannerProps {
  title?: string;
  error: Error | string;
  onRetry?: () => void;
}

export const ErrorBanner = ({ title = 'Failed to load', error, onRetry }: ErrorBannerProps) => {
  if (isLegacyForbidden(error)) return <NeedsPlatformAdmin compact />;
  const msg = typeof error === 'string' ? error : (error?.message ?? String(error));
  return (
    <div
      role="alert"
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        margin: '10px 14px',
        padding: '8px 12px',
        background: 'var(--fail-bg, #4a10101a)',
        border: '1px solid var(--fail)44',
        borderRadius: 6,
        color: 'var(--fg-1)',
        fontSize: 12,
      }}
    >
      <span style={{ color: 'var(--fail)', fontWeight: 600 }}>{title}</span>
      <span style={{ color: 'var(--fg-2)', fontFamily: 'var(--font-mono)', fontSize: 11 }}>
        {msg}
      </span>
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          style={{
            marginLeft: 'auto',
            padding: '3px 10px',
            fontSize: 11,
            background: 'transparent',
            color: 'var(--fg-1)',
            border: '1px solid var(--line-2)',
            borderRadius: 4,
            cursor: 'pointer',
          }}
        >
          Retry
        </button>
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

// Thin indeterminate progress line, useful in panel headers while loading.
export const LoadingBar = ({ active }: { active: boolean }) => (
  <div
    aria-hidden={!active}
    style={{
      height: 2,
      overflow: 'hidden',
      background: active ? 'transparent' : 'transparent',
    }}
  >
    {active && (
      <div
        style={{
          width: '30%',
          height: '100%',
          background: 'var(--acc-500)',
          animation: 'xenon-loading 1.1s ease-in-out infinite',
        }}
      />
    )}
  </div>
);
