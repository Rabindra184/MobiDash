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
  ScrollText,
  Video,
  Stethoscope,
  Activity,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { STATE_COLOR, Status, StatusDot, Btn, Kbd, Toggle } from './primitives';
import { getApiKey, refreshAll, setApiKey } from './api';
import { signOut, selectOrganization, useMe } from './LoginGate';
import { useRealtime } from './realtime';
import type { Density, FleetState } from './types';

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
  { key: 'lab', label: 'Lab', icon: Activity, group: 'monitor' },
  { key: 'sessions', label: 'Sessions', icon: Monitor, group: 'monitor' },
  { key: 'builds', label: 'Builds', icon: Hammer, group: 'monitor' },
  { key: 'healing', label: 'Selector health', icon: Stethoscope, group: 'monitor' },
  { key: 'recordings', label: 'Runs', icon: Video, group: 'monitor' },
  { key: 'devices', label: 'Devices', icon: Smartphone, group: 'fleet' },
  { key: 'remote', label: 'Remote control', icon: MonitorSmartphone, group: 'fleet' },
  { key: 'nodes', label: 'Nodes', icon: Server, group: 'fleet' },
  { key: 'reservations', label: 'Reservations', icon: CalendarClock, group: 'fleet' },
  { key: 'apps', label: 'Apps', icon: Box, group: 'assets' },
  { key: 'webhooks', label: 'Webhooks', icon: Webhook, group: 'assets' },
  { key: 'audit', label: 'Audit log', icon: ScrollText, group: 'assets' },
  { key: 'settings', label: 'Settings', icon: SettingsIcon, group: 'assets' },
];

/** Sentence-case names of the navigation groups. */
export const GROUP_LABEL: Record<string, string> = {
  monitor: 'Monitor',
  fleet: 'Fleet',
  assets: 'Config',
};

// =============== XENON LOGO ===============
// Stylized mark: X formed by intersecting lines with central node. Drawn in the text color.
export interface XenonMarkProps {
  size?: number;
}

export const XenonMark = ({ size = 16 }: XenonMarkProps) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path
      d="M2 2L8 8M8 8L14 14M8 8L14 2M8 8L2 14"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <circle cx="2" cy="2" r="1.5" fill="currentColor" />
    <circle cx="14" cy="2" r="1.5" fill="currentColor" />
    <circle cx="2" cy="14" r="1.5" fill="currentColor" />
    <circle cx="14" cy="14" r="1.5" fill="currentColor" />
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

const navItem = (active: boolean) =>
  `w-full flex items-center gap-2.5 h-8 px-2.5 rounded-control text-sm transition-colors duration-150 ease-out ${
    active ? 'bg-inset text-ink font-medium' : 'text-text-secondary hover:text-ink hover:bg-inset'
  }`;

/** Routes that need a permission to be worth showing; the Hub refuses them anyway. */
const ROUTE_PERMISSION: Partial<Record<string, string>> = {
  audit: 'audit:read',
  recordings: 'artifacts:read',
  webhooks: 'webhooks:manage',
};

export const Sidebar = ({ route, setRoute, collapsed, setCollapsed, counts }: SidebarProps) => {
  const groups = ['monitor', 'fleet', 'assets'];
  const { can } = useMe();
  const visible = ROUTES.filter((r) => {
    const perm = ROUTE_PERMISSION[r.key];
    return !perm || can(perm);
  });
  if (collapsed) {
    return (
      <aside className="w-14 flex-none bg-canvas border-r border-line flex flex-col z-20">
        <button
          onClick={() => setCollapsed(false)}
          className="h-14 flex items-center justify-center border-b border-line text-ink"
          aria-label="Expand sidebar"
        >
          <XenonMark size={18} />
        </button>
        <nav aria-label="Main" className="flex-1 py-3 px-2 space-y-0.5 overflow-y-auto">
          {visible.map((r) => {
            const Ic = r.icon as LucideIcon;
            const active = r.key === route;
            return (
              <button
                key={r.key}
                onClick={() => setRoute(r.key)}
                title={r.label}
                aria-label={r.label}
                aria-current={active ? 'page' : undefined}
                className={`${navItem(active)} justify-center !px-0`}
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
    <aside className="w-[240px] flex-none bg-canvas border-r border-line flex flex-col z-20">
      <div className="flex items-center justify-between pl-5 pr-3 h-14 border-b border-line">
        <div className="flex items-center gap-2.5 text-ink">
          <XenonMark size={16} />
          <span className="text-[16px] font-semibold tracking-[-0.32px]">Xenon</span>
        </div>
        <button
          onClick={() => setCollapsed(true)}
          className="p-1.5 rounded-control hover:bg-inset transition-colors duration-150 text-text-muted hover:text-ink"
          aria-label="Collapse sidebar"
        >
          <ChevronsLeft size={16} />
        </button>
      </div>

      <nav aria-label="Main" className="flex-1 py-4 px-3 space-y-6 overflow-y-auto">
        {groups.map((g) => (
          <div key={g}>
            <div className="px-2.5 mb-1 text-xs leading-4 font-medium text-text-muted">
              {GROUP_LABEL[g]}
            </div>
            <div className="space-y-0.5">
              {visible
                .filter((r) => r.group === g)
                .map((r) => {
                  const Ic = r.icon as LucideIcon;
                  const active = r.key === route;
                  const n = counts[r.key];
                  const showCount = typeof n === 'number' && n > 0;
                  return (
                    <button
                      key={r.key}
                      onClick={() => setRoute(r.key)}
                      aria-current={active ? 'page' : undefined}
                      className={navItem(active)}
                    >
                      <Ic size={16} className={active ? 'text-ink' : 'text-text-muted'} />
                      <span>{r.label}</span>
                      {showCount && (
                        <span className="ml-auto text-xs text-text-muted font-normal tabnum">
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
  const tone = connected ? 'ok' : 'error';
  const word = connected ? 'Hub connected' : 'Hub offline';
  if (collapsed) {
    return (
      <div className="py-3 border-t border-line flex justify-center" title={word}>
        <StatusDot color={STATE_COLOR[tone]} />
        <span className="sr-only">{word}</span>
      </div>
    );
  }
  return (
    <div className="px-5 py-3.5 border-t border-line">
      <Status tone={tone} size="sm">
        {word}
      </Status>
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
  /** Opens where API keys are made (Account); without it the API button is hidden. */
  onOpenApi?: () => void;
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
  onOpenApi,
}: TopbarProps) => {
  const { connected } = useRealtime();
  return (
    <header className="h-14 flex-none border-b border-line flex items-center justify-between px-6 bg-canvas sticky top-0 z-10">
      <nav aria-label="Breadcrumb" className="flex items-center gap-2 text-sm min-w-0">
        {breadcrumbs ? (
          breadcrumbs.map((c, i) => {
            const last = i === breadcrumbs.length - 1;
            const linkable = !last && !!onBreadcrumb && i > 0;
            return (
              <Fragment key={i}>
                {i > 0 && <span className="text-text-faint">/</span>}
                {linkable ? (
                  <button
                    onClick={() => onBreadcrumb!(i)}
                    className="text-text-muted hover:text-ink transition-colors"
                  >
                    {c}
                  </button>
                ) : (
                  <span
                    className={last ? 'text-ink font-medium truncate' : 'text-text-muted'}
                    aria-current={last ? 'page' : undefined}
                  >
                    {c}
                  </span>
                )}
              </Fragment>
            );
          })
        ) : (
          <span className="text-ink font-medium">{title}</span>
        )}
      </nav>

      <div className="flex-1 max-w-md mx-8">
        <button
          onClick={onOpenPalette}
          aria-label="Open command palette"
          className="relative w-full h-8 flex items-center pl-9 pr-14 bg-raised border border-line rounded-control text-left text-sm text-text-muted hover:border-line-strong transition-colors"
        >
          <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-text-muted" />
          <span className="truncate whitespace-nowrap">Jump to anywhere…</span>
          <span className="absolute right-2 top-1/2 -translate-y-1/2">
            <Kbd>⌘K</Kbd>
          </span>
        </button>
      </div>

      <div className="flex items-center gap-3">
        <div className="flex items-center gap-4 mr-2 text-sm">
          <Count label="Active" value={active ?? 0} />
          <Count label="Queue" value={queue ?? 0} />
          <Status tone={connected ? 'ok' : 'error'} size="sm">
            {connected ? 'Live' : 'Offline'}
          </Status>
        </div>
        <div className="w-px h-5 bg-line" />
        <div className="flex items-center gap-1">
          <Btn
            variant="ghost"
            size="md"
            title="Refresh"
            onClick={refreshAll}
            icon={<RefreshCw size={16} />}
          />
          {tweaksAvailable && (
            <Btn
              variant="ghost"
              size="md"
              onClick={onOpenTweaks}
              icon={<SlidersHorizontal size={16} />}
            >
              Tweaks
            </Btn>
          )}
          {onOpenApi && (
            <Btn
              variant="secondary"
              size="md"
              icon={<Code size={16} />}
              onClick={onOpenApi}
              title="API keys for scripts and CI"
            >
              API
            </Btn>
          )}
        </div>
        {right}
      </div>
    </header>
  );
};

function Count({ label, value }: { label: string; value: number }) {
  return (
    <span className="flex items-baseline gap-1.5">
      <span className="text-text-muted">{label}</span>
      <span className="text-ink font-medium tabnum" aria-live="polite" aria-atomic="true">
        {value}
      </span>
    </span>
  );
}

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
        width: 288,
        background: 'var(--surface-raised)',
        border: '1px solid var(--line-menu)',
        borderRadius: 12,
        boxShadow: 'var(--shadow-menu)',
        zIndex: 100,
        fontSize: 14,
      }}
    >
      <div
        style={{
          padding: '12px 16px',
          borderBottom: '1px solid var(--line)',
          display: 'flex',
          alignItems: 'center',
        }}
      >
        <span style={{ flex: 1, fontWeight: 600, fontSize: 16, letterSpacing: '-0.32px' }}>
          Tweaks
        </span>
        <button
          onClick={onClose}
          aria-label="Close tweaks panel"
          style={{ color: 'var(--text-muted)', display: 'inline-flex' }}
        >
          <X size={16} />
        </button>
      </div>
      <div style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 16 }}>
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
          minWidth: 0,
          height: 32,
          padding: '0 10px',
          background: 'var(--surface-raised)',
          border: '1px solid var(--line)',
          borderRadius: 6,
          color: 'var(--text-primary)',
          fontSize: 13,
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
    <span style={{ color: 'var(--text-muted)', fontSize: 12, lineHeight: '16px', fontWeight: 500 }}>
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
      background: 'var(--surface-inset)',
      border: '1px solid var(--line)',
      borderRadius: 6,
      padding: 2,
    }}
  >
    {options.map(([k, l]) => (
      <button
        key={k}
        onClick={() => onChange(k)}
        aria-pressed={value === k}
        style={{
          padding: '2px 10px',
          fontSize: 13,
          fontWeight: 500,
          color: value === k ? 'var(--text-primary)' : 'var(--text-muted)',
          background: value === k ? 'var(--surface-raised)' : 'transparent',
          boxShadow: value === k ? '0 0 0 1px var(--line)' : 'none',
          borderRadius: 4,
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
    'w-full flex items-center gap-2 px-3 h-8 text-left text-sm text-text-secondary hover:bg-inset hover:text-ink transition-colors disabled:cursor-default';

  return (
    <div ref={ref} className="relative">
      <button
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="menu"
        aria-expanded={open}
        className="flex items-center gap-2 pl-1.5 pr-1.5 py-1 rounded-control hover:bg-inset transition-colors text-left"
      >
        <div className="w-7 h-7 rounded-full bg-inset border border-line flex items-center justify-center text-ink flex-none">
          <UserRound size={16} />
        </div>
        <div className="max-w-[180px]">
          <div className="text-sm leading-5 text-ink font-medium truncate">{who}</div>
          <div className="text-xs leading-4 text-text-muted truncate">
            {orgName} · {roleLabel(me.role)}
          </div>
        </div>
        <ChevronDown size={16} className="text-text-muted" />
      </button>
      {open && (
        <div
          role="menu"
          className="absolute right-0 mt-2 w-72 bg-raised border border-line-menu rounded-card overflow-hidden z-50"
          style={{ boxShadow: 'var(--shadow-menu)' }}
        >
          <div className="px-3 py-3 border-b border-line">
            <div className="text-sm text-ink font-medium truncate">{who}</div>
            <div className="text-xs leading-4 text-text-muted mt-0.5">
              {mode === 'cookie'
                ? 'Signed in with password'
                : mode === 'key'
                  ? 'Signed in with an API key'
                  : 'No XENON_API_KEY set: everyone is admin'}
            </div>
          </div>
          {canSwitch && (
            <div className="py-1 border-b border-line">
              <div className="px-3 pt-1.5 pb-1 text-xs leading-4 font-medium text-text-muted">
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
                    <span className="w-4 flex-none">
                      {current && <Check size={16} className="text-ink" />}
                    </span>
                    <span className={`flex-1 truncate ${current ? 'text-ink' : ''}`}>{o.name}</span>
                    <span className="text-xs text-text-muted">{roleLabel(o.role)}</span>
                  </button>
                );
              })}
              {error && <div className="px-3 py-1 text-xs text-state-error">{error}</div>}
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
              <UserRound size={16} /> Account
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
                <Building2 size={16} /> Organisation
              </button>
            )}
            <button role="menuitem" className={item} onClick={() => void signOut(mode)}>
              <LogOut size={16} /> {mode === 'open' ? 'Sign in' : 'Sign out'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
