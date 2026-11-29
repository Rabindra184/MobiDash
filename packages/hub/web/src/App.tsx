import { useCallback, useState, useEffect } from 'react';
import { AccountMenu, Sidebar, Topbar, TweaksPanel } from './shell';
import { OverviewScreen } from './screens/Overview';
import { SessionsPage, BuildsPage } from './screens/History';
import { NodesScreen } from './screens/Nodes';
import { DevicesScreen } from './screens/Devices';
import { WebhooksScreen } from './screens/Webhooks';
import { AiSettingsScreen } from './screens/AiSettings';
import { SsoSettingsScreen } from './screens/SsoSettings';
import { ReservationsScreen } from './screens/Reservations';
import { AppsScreen } from './screens/Apps';
import { RemoteControlScreen } from './screens/RemoteControl';
import { AccountScreen } from './screens/Account';
import { OrganizationScreen } from './screens/Organization';
import { AuditScreen } from './screens/Audit';
import { SelectorHealthScreen } from './screens/SelectorHealth';
import { LabScreen } from './screens/Lab';
import { WallScreen } from './screens/Wall';
import { LiveGridScreen } from './screens/LiveGrid';
import { NeedsPlatformAdmin } from './primitives';
import { useMe } from './LoginGate';
import { fetchSessions, useResource, useSidebarCounts } from './api';
import { CommandPalette } from './CommandPalette';
import { Toaster } from './toast';
import type { DashboardBuild, Density } from './types';

type RouteKey =
  | 'overview'
  | 'lab'
  | 'sessions'
  | 'builds'
  | 'healing'
  | 'devices'
  | 'remote'
  | 'live'
  | 'nodes'
  | 'reservations'
  | 'apps'
  | 'webhooks'
  | 'ai'
  | 'sso'
  | 'account'
  | 'organization'
  | 'audit';

interface Tweaks {
  density: Density;
  sidebarCollapsed: boolean;
}

const TWEAK_DEFAULTS: Tweaks = {
  density: 'balanced',
  sidebarCollapsed: false,
};

const BREADCRUMBS: Record<RouteKey, [string, string]> = {
  overview: ['Xenon', 'Overview'],
  lab: ['Xenon', 'Lab'],
  sessions: ['Xenon', 'Sessions'],
  builds: ['Xenon', 'Builds'],
  healing: ['Xenon', 'Selector health'],
  devices: ['Xenon', 'Devices'],
  remote: ['Xenon', 'Remote control'],
  live: ['Xenon', 'Live devices'],
  nodes: ['Xenon', 'Nodes'],
  reservations: ['Xenon', 'Reservations'],
  apps: ['Xenon', 'Apps'],
  webhooks: ['Xenon', 'Webhooks'],
  ai: ['Xenon', 'AI settings'],
  sso: ['Xenon', 'Single sign-on'],
  account: ['Xenon', 'Account'],
  organization: ['Xenon', 'Organisation'],
  audit: ['Xenon', 'Audit log'],
};

/**
 * Screens that read instance-wide (legacy) Hub routes: only a platform administrator sees them.
 * Nodes and Webhooks read organisation-scoped v1 routes, so they are not among them.
 */
const LEGACY_ROUTES: ReadonlySet<RouteKey> = new Set(['overview', 'devices', 'apps']);

export function App() {
  const { can } = useMe();
  const legacy = can('legacy:access');
  const [route, setRoute] = useState<RouteKey>(() => {
    // Runs was folded into Sessions (its recordings are a filter there).
    const raw = localStorage.getItem('xenon.route');
    const saved = (
      raw === 'recordings' ? 'sessions' : raw === 'settings' ? 'account' : raw
    ) as RouteKey | null;
    if (saved && saved in BREADCRUMBS && (legacy || !LEGACY_ROUTES.has(saved))) return saved;
    return legacy ? 'overview' : 'remote';
  });
  // The build the Builds screen opens on, when another screen sends the user there.
  const [buildOpen, setBuildOpen] = useState<string | null>(null);
  const [buildsKey, setBuildsKey] = useState(0);
  const [tweaks, setTweaks] = useState<Tweaks>(() => {
    try {
      const saved = localStorage.getItem('xenon.tweaks');
      if (!saved) return TWEAK_DEFAULTS;
      // Older builds stored a theme (now the operating system's), a mock fleet state and a live
      // switch that only the removed mock session view read. Before version 2 every browser saved
      // the old "Roomy" default without anyone choosing it, so that density is not carried over.
      const { theme: _theme, fleetState: _fleetState, live: _live, v, ...rest } = JSON.parse(saved);
      if (v !== 2) delete rest.density;
      return { ...TWEAK_DEFAULTS, ...rest };
    } catch {
      return TWEAK_DEFAULTS;
    }
  });
  const [tweaksOpen, setTweaksOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  // Presentation mode: the wall view at `#/wall`, so a lab screen can keep it as a bookmark.
  const [wall, setWall] = useState(() => window.location.hash === '#/wall');
  useEffect(() => {
    const onHash = () => setWall(window.location.hash === '#/wall');
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  const openWall = useCallback(() => {
    window.location.hash = '#/wall';
  }, []);
  const closeWall = useCallback(() => {
    // Drop the hash without a reload or an extra history entry.
    history.replaceState(null, '', window.location.pathname + window.location.search);
    setWall(false);
  }, []);
  // The navigation drawer below 1024px.
  const [navOpen, setNavOpen] = useState(false);
  const closeNav = useCallback(() => setNavOpen(false), []);
  // Instance-wide counts and sessions would only 403 without `legacy:access`.
  const counts = useSidebarCounts(undefined, legacy, can('webhooks:manage'));

  // Sessions used to compute live active/queue in Topbar.
  const { data: sessions } = useResource(fetchSessions, { enabled: legacy });
  const activeCount = sessions.filter((s) => s.status === 'running').length;
  const queueCount = sessions.filter((s) => s.status === 'pending').length;

  // ⌘K / Ctrl-K opens the palette; "/" moves to the page's search field, unless the user is
  // typing or a dialog is open.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen((o) => !o);
        return;
      }
      // A key a screen already handled (a device canvas sending it on) is not a shortcut.
      if (e.key !== '/' || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      const at = e.target as HTMLElement | null;
      if (at?.closest('input, textarea, select, [contenteditable="true"]')) return;
      if (document.querySelector('[aria-modal="true"]')) return;
      const search = document.querySelector<HTMLInputElement>(
        'main input[placeholder^="Search" i], main input[placeholder^="Filter" i]',
      );
      if (search) {
        e.preventDefault();
        search.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    localStorage.setItem('xenon.route', route);
  }, [route]);
  useEffect(() => {
    localStorage.setItem('xenon.tweaks', JSON.stringify({ ...tweaks, v: 2 }));
  }, [tweaks]);

  const breadcrumbs: readonly string[] = BREADCRUMBS[route];

  const goTo = (r: RouteKey) => {
    setBuildOpen(null);
    setRoute(r);
  };

  const openBuildByName = (name: string) => {
    setBuildOpen(name);
    setBuildsKey((k) => k + 1);
    setRoute('builds');
  };
  // A device picked in the palette opens on Remote control; the key remounts the screen so it
  // reads the choice even when it is already showing.
  const [remoteKey, setRemoteKey] = useState(0);
  const openDevice = (udid: string) => {
    try {
      localStorage.setItem('xenon.remote.udid', udid);
    } catch {
      /* the screen then opens on its last device */
    }
    setRemoteKey((k) => k + 1);
    goTo('remote');
  };
  // The legacy Overview's builds carry a name as well as their legacy id.
  const openBuild = (b: DashboardBuild) => openBuildByName(b.name || b.id);

  const screen =
    !legacy && LEGACY_ROUTES.has(route) ? (
      <div style={{ flex: 1, overflow: 'auto', display: 'grid', placeItems: 'center' }}>
        <NeedsPlatformAdmin />
      </div>
    ) : (
      (
        {
          overview: <OverviewScreen onNav={(k) => goTo(k as RouteKey)} onOpenBuild={openBuild} />,
          lab: <LabScreen />,
          sessions: <SessionsPage onOpenBuild={openBuildByName} />,
          builds: <BuildsPage key={buildsKey} initialBuild={buildOpen} />,
          healing: <SelectorHealthScreen />,
          devices: <DevicesScreen onOpenDevice={openDevice} />,
          remote: <RemoteControlScreen key={remoteKey} />,
          live: <LiveGridScreen onOpenDevice={openDevice} />,
          nodes: <NodesScreen />,
          webhooks: <WebhooksScreen />,
          ai: <AiSettingsScreen />,
          sso: <SsoSettingsScreen />,
          reservations: <ReservationsScreen />,
          apps: <AppsScreen />,
          account: <AccountScreen />,
          organization: <OrganizationScreen />,
          audit: <AuditScreen />,
        } as Record<RouteKey, JSX.Element>
      )[route]
    );

  if (wall) return <WallScreen onExit={closeWall} />;

  return (
    <div
      data-density={tweaks.density}
      className="h-screen w-full flex bg-canvas text-ink font-sans"
    >
      <Sidebar
        route={route}
        setRoute={(r) => goTo(r as RouteKey)}
        collapsed={tweaks.sidebarCollapsed}
        setCollapsed={(c) => setTweaks({ ...tweaks, sidebarCollapsed: c })}
        counts={counts}
        drawerOpen={navOpen}
        onCloseDrawer={closeNav}
      />
      <main style={{ flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0 }}>
        <Topbar
          breadcrumbs={breadcrumbs}
          onOpenTweaks={() => setTweaksOpen((o) => !o)}
          tweaksAvailable
          onOpenPalette={() => setPaletteOpen(true)}
          active={legacy ? activeCount : undefined}
          queue={legacy ? queueCount : undefined}
          onOpenNav={() => setNavOpen(true)}
          onOpenApi={() => goTo('account')}
          onOpenLab={() => goTo('lab')}
          right={<AccountMenu route={route} onNav={(k) => goTo(k as RouteKey)} />}
        />
        {screen}
      </main>
      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        onJump={(k) => {
          if (k === 'wall') openWall();
          else if (k.startsWith('device:')) openDevice(k.slice('device:'.length));
          else if (k.startsWith('build:')) openBuildByName(k.slice('build:'.length));
          else goTo(k as RouteKey);
        }}
      />
      <Toaster />
      <TweaksPanel
        open={tweaksOpen}
        onClose={() => setTweaksOpen(false)}
        state={tweaks}
        setState={setTweaks}
      />
    </div>
  );
}
