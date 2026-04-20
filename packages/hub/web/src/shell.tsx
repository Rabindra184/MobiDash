// App shell: sidebar navigation, topbar, routing, tweaks panel.
// Owns the page-level state and renders the selected screen.

import { useEffect, useState, Fragment } from 'react';
import type { ComponentType, CSSProperties, ReactNode } from 'react';

import {
  IconHome,
  IconSessions,
  IconBuilds,
  IconDevices,
  IconNodes,
  IconReserve,
  IconApps,
  IconWebhooks,
  IconSettings,
  IconSearch,
  IconChevDown,
  IconX,
  IconRefresh,
  IconCollapse,
  IconExpand,
  StatusDot,
  Btn,
  Input,
  Toggle,
} from './primitives';
import { getApiKey, setApiKey } from './api';
import { useRealtime } from './realtime';
import type { Density, Theme, FleetState } from './types';

// =============== Route registry ===============
interface IconComponentProps {
  size?: number;
  style?: CSSProperties;
}

export interface Route {
  key: string;
  label: string;
  icon: ComponentType<IconComponentProps>;
  count: number | null;
  group: string;
}

export const ROUTES: readonly Route[] = [
  { key: 'overview', label: 'Overview', icon: IconHome, count: null, group: 'monitor' },
  { key: 'sessions', label: 'Sessions', icon: IconSessions, count: 68, group: 'monitor' },
  { key: 'builds', label: 'Builds', icon: IconBuilds, count: 10, group: 'monitor' },
  { key: 'devices', label: 'Devices', icon: IconDevices, count: null, group: 'fleet' },
  { key: 'nodes', label: 'Nodes', icon: IconNodes, count: 11, group: 'fleet' },
  { key: 'reservations', label: 'Reservations', icon: IconReserve, count: 3, group: 'fleet' },
  { key: 'apps', label: 'Apps', icon: IconApps, count: null, group: 'assets' },
  { key: 'webhooks', label: 'Webhooks', icon: IconWebhooks, count: 4, group: 'assets' },
  { key: 'settings', label: 'Settings', icon: IconSettings, count: null, group: 'assets' },
];

// =============== XENON LOGO ===============
// Stylized mark: X formed by intersecting lines with central node.
export interface XenonMarkProps {
  size?: number;
}

export const XenonMark = ({ size = 20 }: XenonMarkProps) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
    <circle cx="12" cy="12" r="2.2" fill="var(--acc-500)" />
    <path
      d="M4 4l6.2 6.2M19.8 19.8 13.6 13.6M4 20l6.2-6.2M19.8 4.2 13.6 10.4"
      stroke="var(--acc-500)"
      strokeWidth="1.8"
      strokeLinecap="round"
    />
    <circle cx="4" cy="4" r="1.4" fill="var(--fg-0)" />
    <circle cx="20" cy="20" r="1.4" fill="var(--fg-0)" />
    <circle cx="4" cy="20" r="1.4" fill="var(--fg-0)" />
    <circle cx="20" cy="4" r="1.4" fill="var(--fg-0)" />
    <circle
      cx="12"
      cy="12"
      r="5"
      stroke="var(--acc-600)"
      strokeOpacity="0.35"
      strokeWidth="0.8"
      strokeDasharray="1.5 1.5"
    />
  </svg>
);

// =============== Sidebar ===============
export interface SidebarProps {
  route: string;
  setRoute: (r: string) => void;
  collapsed: boolean;
  setCollapsed: (c: boolean) => void;
  fleetState: FleetState;
}

export const Sidebar = ({ route, setRoute, collapsed, setCollapsed, fleetState }: SidebarProps) => {
  const groups = [
    { key: 'monitor', label: 'Monitor' },
    { key: 'fleet', label: 'Fleet' },
    { key: 'assets', label: 'Config' },
  ];
  const w = collapsed ? 54 : 212;
  return (
    <nav
      style={{
        width: w,
        flex: 'none',
        background: 'var(--bg-1)',
        borderRight: '1px solid var(--line-1)',
        display: 'flex',
        flexDirection: 'column',
        transition: 'width 0.16s ease',
      }}
    >
      {/* Brand */}
      <div
        style={{
          height: 48,
          padding: '0 14px',
          display: 'flex',
          alignItems: 'center',
          gap: 10,
          borderBottom: '1px solid var(--line-1)',
        }}
      >
        <XenonMark size={20} />
        {!collapsed && (
          <div style={{ flex: 1, lineHeight: 1.1 }}>
            <div style={{ fontSize: 12.5, fontWeight: 600, letterSpacing: '0.04em' }}>XENON</div>
            <div style={{ fontSize: 9.5, color: 'var(--fg-2)', letterSpacing: '0.12em' }}>
              ORCHESTRATOR
            </div>
          </div>
        )}
        {!collapsed && (
          <button
            onClick={() => setCollapsed(true)}
            style={{
              color: 'var(--fg-3)',
              padding: 4,
              borderRadius: 3,
            }}
            title="Collapse (⌘\\)"
          >
            <IconCollapse />
          </button>
        )}
      </div>

      {collapsed && (
        <button
          onClick={() => setCollapsed(false)}
          style={{
            padding: '10px 0',
            color: 'var(--fg-3)',
          }}
          title="Expand"
        >
          <IconExpand size={14} />
        </button>
      )}

      {/* Groups */}
      <div className="scroll" style={{ flex: 1, overflowY: 'auto', padding: '8px 0' }}>
        {groups.map((g) => (
          <div key={g.key} style={{ marginBottom: 4 }}>
            {!collapsed && (
              <div
                style={{
                  padding: '6px 14px 2px',
                  fontSize: 9.5,
                  color: 'var(--fg-3)',
                  textTransform: 'uppercase',
                  letterSpacing: '.12em',
                }}
              >
                {g.label}
              </div>
            )}
            {ROUTES.filter((r) => r.group === g.key).map((r) => {
              const active = r.key === route;
              const Ic = r.icon;
              return (
                <button
                  key={r.key}
                  onClick={() => setRoute(r.key)}
                  title={collapsed ? r.label : ''}
                  style={{
                    width: '100%',
                    padding: collapsed ? '8px 0' : '6px 14px',
                    display: 'flex',
                    alignItems: 'center',
                    gap: 10,
                    justifyContent: collapsed ? 'center' : 'flex-start',
                    color: active ? 'var(--acc-400)' : 'var(--fg-1)',
                    background: active
                      ? 'linear-gradient(90deg, var(--acc-900)55, transparent)'
                      : 'transparent',
                    borderLeft: `2px solid ${active ? 'var(--acc-500)' : 'transparent'}`,
                    fontSize: 12,
                    position: 'relative',
                  }}
                  onMouseEnter={(e) => {
                    if (!active) e.currentTarget.style.background = 'var(--bg-3)';
                  }}
                  onMouseLeave={(e) => {
                    if (!active) e.currentTarget.style.background = 'transparent';
                  }}
                >
                  <Ic size={13} />
                  {!collapsed && <span style={{ flex: 1, textAlign: 'left' }}>{r.label}</span>}
                  {!collapsed && r.count != null && (
                    <span className="tabnum" style={{ fontSize: 10.5, color: 'var(--fg-3)' }}>
                      {r.count}
                    </span>
                  )}
                  {collapsed &&
                    r.count != null &&
                    r.key === 'sessions' &&
                    fleetState !== 'healthy' && (
                      <span
                        style={{
                          position: 'absolute',
                          top: 4,
                          right: 6,
                          width: 6,
                          height: 6,
                          borderRadius: 999,
                          background: 'var(--fail)',
                        }}
                      />
                    )}
                </button>
              );
            })}
          </div>
        ))}
      </div>

      {/* Footer: region selector + status */}
      {!collapsed ? (
        <div
          style={{
            padding: 10,
            borderTop: '1px solid var(--line-1)',
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 11 }}>
            <StatusDot color="var(--ok)" pulse size={6} />
            <span style={{ color: 'var(--fg-1)' }}>Hub healthy</span>
            <span style={{ marginLeft: 'auto', color: 'var(--fg-3)' }}>v2.4.11</span>
          </div>
          <div
            style={{
              padding: '6px 8px',
              background: 'var(--bg-2-solid)',
              border: '1px solid var(--line-1)',
              borderRadius: 4,
              fontSize: 10.5,
              color: 'var(--fg-2)',
              display: 'flex',
              gap: 6,
              alignItems: 'center',
            }}
          >
            <span style={{ color: 'var(--fg-3)' }}>region</span>
            <span style={{ color: 'var(--fg-1)' }}>us-west · sfo</span>
            <IconChevDown size={11} style={{ marginLeft: 'auto', color: 'var(--fg-3)' }} />
          </div>
        </div>
      ) : (
        <div
          style={{ padding: '10px 0', borderTop: '1px solid var(--line-1)', textAlign: 'center' }}
        >
          <StatusDot color="var(--ok)" pulse size={6} />
        </div>
      )}
    </nav>
  );
};

// =============== Topbar ===============
export interface TopbarProps {
  breadcrumbs?: readonly string[];
  title?: string;
  right?: ReactNode;
  onOpenTweaks: () => void;
  tweaksAvailable: boolean;
}

export const Topbar = ({
  title,
  breadcrumbs,
  right,
  onOpenTweaks,
  tweaksAvailable,
}: TopbarProps) => {
  const { connected } = useRealtime();
  return (
    <header
      style={{
        height: 48,
        flex: 'none',
        display: 'flex',
        alignItems: 'center',
        gap: 12,
        padding: '0 16px',
        background: 'var(--bg-0)',
        borderBottom: '1px solid var(--line-1)',
      }}
    >
      {/* Breadcrumb */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
        {breadcrumbs ? (
          breadcrumbs.map((c, i) => (
            <Fragment key={i}>
              {i > 0 && <span style={{ color: 'var(--fg-3)' }}>/</span>}
              <span
                style={{
                  fontSize: 12.5,
                  color: i === breadcrumbs.length - 1 ? 'var(--fg-0)' : 'var(--fg-2)',
                  fontWeight: i === breadcrumbs.length - 1 ? 500 : 400,
                }}
              >
                {c}
              </span>
            </Fragment>
          ))
        ) : (
          <span style={{ fontSize: 13, fontWeight: 500 }}>{title}</span>
        )}
      </div>

      {/* Command palette */}
      <div style={{ flex: 1, display: 'flex', justifyContent: 'center' }}>
        <Input
          placeholder="Search sessions, devices, builds…"
          icon={<IconSearch size={12} style={{ color: 'var(--fg-3)' }} />}
          kbd="⌘K"
          style={{ width: 380 }}
        />
      </div>

      {/* Right: live stats + actions */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
        <MiniStat label="active" value={<LiveCounter base={42} />} color="var(--run)" />
        <MiniStat label="queue" value={<LiveCounter base={7} />} color="var(--warn)" />
        <div
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 5,
            fontSize: 10,
            letterSpacing: '.1em',
            color: connected ? 'var(--ok)' : 'var(--fail)',
          }}
          title={connected ? 'Socket connected' : 'Socket disconnected'}
        >
          <StatusDot color={connected ? 'var(--ok)' : 'var(--fail)'} pulse={connected} size={6} />
          {connected ? 'LIVE' : 'OFFLINE'}
        </div>
        <div style={{ width: 1, height: 22, background: 'var(--line-1)' }} />
        <Btn variant="ghost" size="sm" icon={<IconRefresh size={12} />} title="Refresh" />
        {tweaksAvailable && (
          <Btn variant="outline" size="sm" icon={<IconSettings size={12} />} onClick={onOpenTweaks}>
            Tweaks
          </Btn>
        )}
        <div
          style={{
            width: 26,
            height: 26,
            borderRadius: 4,
            background: 'var(--bg-3)',
            border: '1px solid var(--line-2)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            fontSize: 10,
            color: 'var(--acc-400)',
            fontWeight: 600,
          }}
        >
          API
        </div>
        {right}
      </div>
    </header>
  );
};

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
    <span className="tabnum" style={{ fontSize: 12.5, color, fontWeight: 500 }}>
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
        <button onClick={onClose} style={{ color: 'var(--fg-2)' }}>
          <IconX size={13} />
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
        <TweakRow label="API key">
          <ApiKeyField />
        </TweakRow>
      </div>
    </div>
  );
};

const ApiKeyField = () => {
  const [val, setVal] = useState<string>(() => getApiKey() ?? '');
  const save = () => {
    setApiKey(val || null);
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
