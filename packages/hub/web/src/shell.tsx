// App shell: sidebar navigation, topbar, routing, tweaks panel.
// Owns the page-level state and renders the selected screen.

import { useEffect, useRef, useState, Fragment } from 'react';
import type { ComponentType, CSSProperties, ReactNode } from 'react';

import {
  LayoutDashboard,
  Monitor,
  Hammer,
  Smartphone,
  MonitorSmartphone,
  Server,
  CalendarClock,
  Box,
  Webhook,
  Settings as SettingsIcon,
  ChevronsLeft,
  Search,
  RefreshCw,
  SlidersHorizontal,
  Code,
  X,
  ChevronDown,
  Check,
  LogOut,
  UserRound,
  Building2,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { StatusDot, Btn, Toggle } from './primitives';
import { getApiKey, setApiKey } from './api';
import { signOut, selectOrganization, useMe } from './LoginGate';
import { useRealtime } from './realtime';
import type { Density, Theme, FleetState } from './types';

// =============== Route registry ===============
interface IconComponentProps {
  size?: number;
  style?: CSSProperties;
  className?: string;
}

export interface Route {
  key: string;
  label: string;
  icon: LucideIcon | ComponentType<IconComponentProps>;
  group: string;
}

export const ROUTES: readonly Route[] = [
  { key: 'overview', label: 'Overview', icon: LayoutDashboard, group: 'monitor' },
  { key: 'sessions', label: 'Sessions', icon: Monitor, group: 'monitor' },
  { key: 'builds', label: 'Builds', icon: Hammer, group: 'monitor' },
  { key: 'devices', label: 'Devices', icon: Smartphone, group: 'fleet' },
  { key: 'remote', label: 'Remote control', icon: MonitorSmartphone, group: 'fleet' },
  { key: 'nodes', label: 'Nodes', icon: Server, group: 'fleet' },
  { key: 'reservations', label: 'Reservations', icon: CalendarClock, group: 'fleet' },
  { key: 'apps', label: 'Apps', icon: Box, group: 'assets' },
  { key: 'webhooks', label: 'Webhooks', icon: Webhook, group: 'assets' },
  { key: 'settings', label: 'Settings', icon: SettingsIcon, group: 'assets' },
];

// =============== XENON LOGO ===============
// Stylized mark: X formed by intersecting lines with central node.
export interface XenonMarkProps {
  size?: number;
}

export const XenonMark = ({ size = 16 }: XenonMarkProps) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path
      d="M2 2L8 8M8 8L14 14M8 8L14 2M8 8L2 14"
      stroke="#34d399"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <circle cx="8" cy="8" r="2" fill="#34d399" fillOpacity="0.3" />
    <circle cx="2" cy="2" r="1.5" fill="#34d399" fillOpacity="0.6" />
    <circle cx="14" cy="2" r="1.5" fill="#34d399" fillOpacity="0.6" />
    <circle cx="2" cy="14" r="1.5" fill="#34d399" fillOpacity="0.6" />
    <circle cx="14" cy="14" r="1.5" fill="#34d399" fillOpacity="0.6" />
  </svg>
);

// =============== Sidebar ===============
export interface SidebarProps {
  route: string;
  setRoute: (r: string) => void;
  collapsed: boolean;
  setCollapsed: (c: boolean) => void;
  fleetState: FleetState;
  counts: Partial<Record<string, number | null>>;
}

export const Sidebar = ({ route, setRoute, collapsed, setCollapsed, counts }: SidebarProps) => {
  const groups = [
    { key: 'monitor', label: 'Monitor' },
    { key: 'fleet', label: 'Fleet' },
    { key: 'assets', label: 'Config' },
  ];
  if (collapsed) {
    return (
      <aside className="w-14 flex-none bg-card border-r border-border-subtle flex flex-col z-20">
        <button
          onClick={() => setCollapsed(false)}
          className="h-14 flex items-center justify-center border-b border-border-subtle text-text-muted hover:text-text-secondary"
          aria-label="Expand sidebar"
        >
          <XenonMark size={18} />
        </button>
        <nav className="flex-1 py-4 overflow-y-auto">
          {ROUTES.map((r) => {
            const Ic = r.icon as LucideIcon;
            const active = r.key === route;
            return (
              <button
                key={r.key}
                onClick={() => setRoute(r.key)}
                title={r.label}
                className={`w-full py-2.5 flex items-center justify-center transition-colors duration-150 ${
                  active
                    ? 'text-emerald-400 bg-emerald-500/10 border-l-2 border-emerald-400'
                    : 'text-text-muted hover:text-text-secondary hover:bg-hover'
                }`}
              >
                <Ic size={16} />
              </button>
            );
          })}
        </nav>
        <SidebarFooter collapsed />
      </aside>
    );
  }
  return (
    <aside className="w-[240px] flex-none bg-card border-r border-border-subtle flex flex-col z-20">
      <div className="flex items-center justify-between px-5 h-14 border-b border-border-subtle">
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-lg bg-emerald-500/10 border border-emerald-500/20 flex items-center justify-center">
            <XenonMark size={16} />
          </div>
          <div>
            <div className="text-sm font-semibold text-text-primary leading-tight tracking-wide">
              XENON
            </div>
            <div className="text-[10px] text-text-muted tracking-[0.15em] uppercase mt-0.5">
              Orchestrator
            </div>
          </div>
        </div>
        <button
          onClick={() => setCollapsed(true)}
          className="p-1.5 rounded-md hover:bg-hover transition-colors duration-150 text-text-muted"
          aria-label="Collapse sidebar"
        >
          <ChevronsLeft size={16} />
        </button>
      </div>

      <nav className="flex-1 py-4 px-3 space-y-6 overflow-y-auto">
        {groups.map((g) => (
          <div key={g.key}>
            <div className="px-2 mb-2 text-[10px] font-medium tracking-[0.1em] uppercase text-text-muted">
              {g.label}
            </div>
            <div className="space-y-0.5">
              {ROUTES.filter((r) => r.group === g.key).map((r) => {
                const Ic = r.icon as LucideIcon;
                const active = r.key === route;
                const n = counts[r.key];
                const showCount = typeof n === 'number' && n > 0;
                return (
                  <button
                    key={r.key}
                    onClick={() => setRoute(r.key)}
                    className={`w-full flex items-center gap-2.5 py-[7px] rounded-lg text-[13px] transition-all duration-150 group ${
                      active
                        ? 'bg-emerald-500/10 text-emerald-400 border-l-2 border-emerald-400 pl-2 pr-2.5'
                        : 'text-text-secondary hover:text-text-primary hover:bg-hover px-2.5'
                    }`}
                  >
                    <Ic
                      size={16}
                      className={
                        active
                          ? 'text-emerald-400'
                          : 'text-text-muted group-hover:text-text-secondary'
                      }
                    />
                    <span className="font-medium">{r.label}</span>
                    {showCount && (
                      <span className="ml-auto text-[11px] text-text-muted bg-hover rounded-md px-1.5 py-0.5 font-medium tabnum">
                        {n}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </nav>
      <SidebarFooter collapsed={false} />
    </aside>
  );
};

const SidebarFooter = ({ collapsed }: { collapsed: boolean }) => {
  const { connected } = useRealtime();
  if (collapsed) {
    return (
      <div className="py-3 border-t border-border-subtle flex justify-center">
        <div
          className={`w-2 h-2 rounded-full ${connected ? 'bg-emerald-400 animate-pulse-dot' : 'bg-red-400'}`}
        />
      </div>
    );
  }
  return (
    <div className="px-5 py-3.5 border-t border-border-subtle flex items-center gap-2">
      <div
        className={`w-2 h-2 rounded-full ${connected ? 'bg-emerald-400 animate-pulse-dot' : 'bg-red-400'}`}
      />
      <span className="text-xs text-text-secondary font-medium">
        {connected ? 'Hub connected' : 'Hub offline'}
      </span>
    </div>
  );
};

// =============== Topbar ===============
export interface TopbarProps {
  breadcrumbs?: readonly string[];
  title?: string;
  right?: ReactNode;
  onOpenTweaks: () => void;
  tweaksAvailable: boolean;
  onBreadcrumb?: (index: number) => void;
  onOpenPalette?: () => void;
  active?: number;
  queue?: number;
}

export const Topbar = ({
  title,
  breadcrumbs,
  right,
  onOpenTweaks,
  tweaksAvailable,
  onBreadcrumb,
  onOpenPalette,
  active,
  queue,
}: TopbarProps) => {
  const { connected } = useRealtime();
  return (
    <header className="h-14 flex-none border-b border-border-subtle flex items-center justify-between px-6 bg-card/60 backdrop-blur-sm sticky top-0 z-10">
      <div className="flex items-center gap-2 text-sm min-w-0">
        {breadcrumbs ? (
          breadcrumbs.map((c, i) => {
            const last = i === breadcrumbs.length - 1;
            const linkable = !last && !!onBreadcrumb && i > 0;
            return (
              <Fragment key={i}>
                {i > 0 && <span className="text-text-muted">/</span>}
                {linkable ? (
                  <button
                    onClick={() => onBreadcrumb!(i)}
                    className="text-text-muted hover:text-text-secondary font-medium transition-colors"
                  >
                    {c}
                  </button>
                ) : (
                  <span
                    className={
                      last ? 'text-text-primary font-medium' : 'text-text-muted font-medium'
                    }
                  >
                    {c}
                  </span>
                )}
              </Fragment>
            );
          })
        ) : (
          <span className="text-text-primary font-medium">{title}</span>
        )}
      </div>

      <div className="flex-1 max-w-md mx-8">
        <button
          onClick={onOpenPalette}
          aria-label="Open command palette"
          className="relative w-full h-9 flex items-center pl-9 pr-14 bg-elevated border border-border-subtle rounded-lg text-left text-sm text-text-muted hover:text-text-secondary transition-colors focus:outline-none focus:border-emerald-500/30 focus:ring-1 focus:ring-emerald-500/20"
        >
          <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-text-muted" />
          <span>Jump to anywhere…</span>
          <kbd className="absolute right-3 top-1/2 -translate-y-1/2 text-[10px] text-text-muted bg-hover border border-border-subtle rounded px-1.5 py-0.5 font-medium">
            ⌘K
          </kbd>
        </button>
      </div>

      <div className="flex items-center gap-3">
        <div className="flex items-center gap-4 mr-2">
          <StatusPill label="Active" value={String(active ?? 0)} />
          <StatusPill label="Queue" value={String(queue ?? 0)} />
          <div className="flex items-center gap-1.5 text-xs">
            <div
              className={`w-2 h-2 rounded-full ${connected ? 'bg-emerald-400 animate-pulse-dot' : 'bg-red-400'}`}
            />
            <span
              className={`font-semibold tracking-wide ${connected ? 'text-emerald-400' : 'text-red-400'}`}
            >
              {connected ? 'LIVE' : 'OFFLINE'}
            </span>
          </div>
        </div>
        <div className="w-px h-5 bg-border-subtle" />
        <div className="flex items-center gap-1">
          <button
            aria-label="Refresh"
            className="p-2 rounded-lg hover:bg-hover transition-colors text-text-muted hover:text-text-secondary"
          >
            <RefreshCw size={15} />
          </button>
          {tweaksAvailable && (
            <button
              onClick={onOpenTweaks}
              className="px-3 py-1.5 rounded-lg hover:bg-hover transition-colors text-text-secondary text-xs font-medium flex items-center gap-1.5"
            >
              <SlidersHorizontal size={13} />
              Tweaks
            </button>
          )}
          <button className="px-3 py-1.5 rounded-lg bg-elevated border border-border-subtle hover:bg-hover transition-colors text-text-secondary text-xs font-medium flex items-center gap-1.5">
            <Code size={13} />
            API
          </button>
        </div>
        {right}
      </div>
    </header>
  );
};

function StatusPill({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center gap-1.5 text-xs">
      <span className="text-text-muted font-medium uppercase tracking-wide">{label}</span>
      <span
        className="text-text-primary font-semibold bg-elevated rounded-md px-1.5 py-0.5 min-w-[20px] text-center tabnum"
        aria-live="polite"
        aria-atomic="true"
      >
        {value}
      </span>
    </div>
  );
}

interface MiniStatProps {
  label: string;
  value: ReactNode;
  color: string;
}

const MiniStat = ({ label, value, color }: MiniStatProps) => (
  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
    <span
      style={{
        fontSize: 10,
        color: 'var(--fg-3)',
        textTransform: 'uppercase',
        letterSpacing: '.1em',
      }}
    >
      {label}
    </span>
    <span
      className="tabnum"
      aria-live="polite"
      aria-atomic="true"
      aria-label={`${label}: ${value}`}
      style={{ fontSize: 12.5, color, fontWeight: 500 }}
    >
      {value}
    </span>
  </div>
);

// Small component that "drifts" a number to simulate live updates
export interface LiveCounterProps {
  base: number;
  range?: number;
  ms?: number;
}

export const LiveCounter = ({ base, range = 2, ms = 3200 }: LiveCounterProps) => {
  const [v, setV] = useState<number>(base);
  useEffect(() => {
    const t = setInterval(() => {
      setV((prev) =>
        Math.max(0, prev + (Math.random() > 0.5 ? 1 : -1) * Math.floor(Math.random() * range + 1)),
      );
    }, ms);
    return () => clearInterval(t);
  }, [range, ms]);
  return <span>{v}</span>;
};

// =============== Tweaks Panel ===============
export interface Tweaks {
  density: Density;
  theme: Theme;
  fleetState: FleetState;
  sidebarCollapsed: boolean;
  live: boolean;
}

export interface TweaksPanelProps {
  open: boolean;
  onClose: () => void;
  state: Tweaks;
  setState: (t: Tweaks) => void;
}

export const TweaksPanel = ({ open, onClose, state, setState }: TweaksPanelProps) => {
  const { mode } = useMe();
  if (!open) return null;
  return (
    <div
      style={{
        position: 'fixed',
        right: 16,
        bottom: 16,
        width: 268,
        background: 'var(--bg-1)',
        border: '1px solid var(--line-2)',
        borderRadius: 8,
        boxShadow: 'var(--shadow-2)',
        zIndex: 100,
        fontSize: 11.5,
      }}
    >
      <div
        style={{
          padding: '10px 12px',
          borderBottom: '1px solid var(--line-1)',
          display: 'flex',
          alignItems: 'center',
        }}
      >
        <span
          style={{
            flex: 1,
            fontWeight: 500,
            textTransform: 'uppercase',
            letterSpacing: '.08em',
            fontSize: 11,
          }}
        >
          Tweaks
        </span>
        <button onClick={onClose} aria-label="Close tweaks panel" style={{ color: 'var(--fg-2)' }}>
          <X size={13} />
        </button>
      </div>
      <div style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 14 }}>
        <TweakRow label="Density">
          <SegGroup<Density>
            value={state.density}
            options={[
              ['compact', 'Dense'],
              ['balanced', 'Med'],
              ['comfortable', 'Roomy'],
            ]}
            onChange={(v) => setState({ ...state, density: v })}
          />
        </TweakRow>
        <TweakRow label="Theme">
          <SegGroup<Theme>
            value={state.theme}
            options={[
              ['dark', 'Dark'],
              ['light', 'Light'],
            ]}
            onChange={(v) => setState({ ...state, theme: v })}
          />
        </TweakRow>
        <TweakRow label="Fleet state">
          <SegGroup<FleetState>
            value={state.fleetState}
            options={[
              ['healthy', 'Healthy'],
              ['incident', 'Incident'],
              ['scale', 'Scale'],
            ]}
            onChange={(v) => setState({ ...state, fleetState: v })}
          />
        </TweakRow>
        <TweakRow label="Sidebar">
          <SegGroup<'expanded' | 'collapsed'>
            value={state.sidebarCollapsed ? 'collapsed' : 'expanded'}
            options={[
              ['expanded', 'Open'],
              ['collapsed', 'Icon'],
            ]}
            onChange={(v) => setState({ ...state, sidebarCollapsed: v === 'collapsed' })}
          />
        </TweakRow>
        <TweakRow label="Live updates">
          <Toggle checked={state.live} onChange={(v) => setState({ ...state, live: v })} />
        </TweakRow>
        {mode === 'key' && (
          // Only under key sign-in: a cookie session keeps no secret in this browser.
          <TweakRow label="API key">
            <ApiKeyField />
          </TweakRow>
        )}
      </div>
    </div>
  );
};

const ApiKeyField = () => {
  const [val, setVal] = useState<string>(() => getApiKey() ?? '');
  const save = () => {
    setApiKey(val || null);
    window.location.reload(); // the transport and socket pick the key up on load
  };
  return (
    <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
      <input
        type="password"
        value={val}
        onChange={(e) => setVal(e.target.value)}
        placeholder="X-Xenon-API-Key"
        style={{
          flex: 1,
          height: 26,
          padding: '0 8px',
          background: 'var(--bg-2-solid)',
          border: '1px solid var(--line-1)',
          borderRadius: 4,
          color: 'var(--fg-0)',
          fontSize: 11,
          fontFamily: 'var(--font-mono)',
        }}
      />
      <Btn variant="secondary" size="sm" onClick={save}>
        Save
      </Btn>
    </div>
  );
};

interface TweakRowProps {
  label: string;
  children: ReactNode;
}

const TweakRow = ({ label, children }: TweakRowProps) => (
  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
    <span
      style={{
        color: 'var(--fg-2)',
        fontSize: 10.5,
        textTransform: 'uppercase',
        letterSpacing: '.08em',
      }}
    >
      {label}
    </span>
    <div>{children}</div>
  </div>
);

interface SegGroupProps<T extends string> {
  value: T;
  options: ReadonlyArray<readonly [T, string]>;
  onChange: (v: T) => void;
}

const SegGroup = <T extends string>({ value, options, onChange }: SegGroupProps<T>) => (
  <div
    style={{
      display: 'inline-flex',
      background: 'var(--bg-2-solid)',
      border: '1px solid var(--line-1)',
      borderRadius: 5,
      padding: 2,
    }}
  >
    {options.map(([k, l]) => (
      <button
        key={k}
        onClick={() => onChange(k)}
        style={{
          padding: '4px 10px',
          fontSize: 11,
          color: value === k ? 'var(--fg-0)' : 'var(--fg-2)',
          background: value === k ? 'var(--bg-3)' : 'transparent',
          borderRadius: 3,
        }}
      >
        {l}
      </button>
    ))}
  </div>
);

// =============== Account menu ===============
const ROLE_LABEL: Record<string, string> = {
  org_admin: 'Org admin',
  engineer: 'Engineer',
  viewer: 'Viewer',
  platform_admin: 'Platform admin',
};

export const roleLabel = (role: string | undefined): string =>
  (role && ROLE_LABEL[role]) ?? role ?? '';

export interface AccountMenuProps {
  onNav: (route: 'account' | 'organization') => void;
}

/** Who is signed in, the organisation switcher, and sign out. */
export const AccountMenu = ({ onNav }: AccountMenuProps) => {
  const { me, mode, can } = useMe();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const who =
    me.email ??
    (me.actor.type === 'bootstrap'
      ? mode === 'open'
        ? 'Open dev mode'
        : 'Bootstrap key'
      : me.actor.type === 'service_account'
        ? 'Service account'
        : me.actor.id);
  const orgName = me.organization?.name ?? me.organization?.id;
  const canSwitch = mode === 'cookie' && (me.organizations?.length ?? 0) > 1;
  const showOrg = can('members:manage') || can('keys:manage');

  const switchTo = async (id: string) => {
    setError(null);
    try {
      await selectOrganization(id);
    } catch (err: any) {
      setError(err?.message ?? 'Could not switch organisation');
    }
  };

  const item =
    'w-full flex items-center gap-2 px-3 py-2 text-left text-xs text-text-secondary hover:bg-hover hover:text-text-primary transition-colors';

  return (
    <div ref={ref} className="relative">
      <button
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="menu"
        aria-expanded={open}
        className="flex items-center gap-2 pl-2 pr-1.5 py-1 rounded-lg hover:bg-hover transition-colors text-left"
      >
        <div className="w-7 h-7 rounded-full bg-emerald-500/10 border border-emerald-500/20 flex items-center justify-center text-emerald-400">
          <UserRound size={14} />
        </div>
        <div className="leading-tight max-w-[160px]">
          <div className="text-xs text-text-primary font-medium truncate">{who}</div>
          <div className="text-[10px] text-text-muted truncate">
            {orgName} · {roleLabel(me.role)}
          </div>
        </div>
        <ChevronDown size={13} className="text-text-muted" />
      </button>
      {open && (
        <div
          role="menu"
          className="absolute right-0 mt-2 w-64 bg-elevated border border-border-subtle rounded-lg shadow-xl overflow-hidden z-50"
        >
          <div className="px-3 py-2.5 border-b border-border-subtle">
            <div className="text-xs text-text-primary font-medium truncate">{who}</div>
            <div className="text-[10px] text-text-muted mt-0.5">
              {mode === 'cookie'
                ? 'Signed in with password'
                : mode === 'key'
                  ? 'Signed in with an API key'
                  : 'No XENON_API_KEY set: everyone is admin'}
            </div>
          </div>
          {canSwitch && (
            <div className="py-1 border-b border-border-subtle">
              <div className="px-3 pt-1 pb-1 text-[10px] uppercase tracking-[0.1em] text-text-muted">
                Organisation
              </div>
              {me.organizations.map((o) => {
                const current = o.id === me.organization?.id;
                return (
                  <button
                    key={o.id}
                    role="menuitem"
                    className={item}
                    disabled={current}
                    onClick={() => void switchTo(o.id)}
                  >
                    <span className="w-3.5 flex-none">
                      {current && <Check size={13} className="text-emerald-400" />}
                    </span>
                    <span className="flex-1 truncate">{o.name}</span>
                    <span className="text-[10px] text-text-muted">{roleLabel(o.role)}</span>
                  </button>
                );
              })}
              {error && <div className="px-3 py-1 text-[11px] text-red-400">{error}</div>}
            </div>
          )}
          <div className="py-1">
            <button
              role="menuitem"
              className={item}
              onClick={() => {
                setOpen(false);
                onNav('account');
              }}
            >
              <UserRound size={13} /> Account
            </button>
            {showOrg && (
              <button
                role="menuitem"
                className={item}
                onClick={() => {
                  setOpen(false);
                  onNav('organization');
                }}
              >
                <Building2 size={13} /> Organisation
              </button>
            )}
            <button role="menuitem" className={item} onClick={() => void signOut(mode)}>
              <LogOut size={13} /> {mode === 'open' ? 'Sign in' : 'Sign out'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
