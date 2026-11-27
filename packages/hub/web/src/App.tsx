import { useCallback, useState, useEffect } from 'react';
import { AccountMenu, Sidebar, Topbar, TweaksPanel } from './shell';
import { OverviewScreen } from './screens/Overview';
import { SessionsPage, BuildsPage } from './screens/History';
import { SessionDetailScreen } from './screens/SessionDetail';
import { DevicesScreen, NodesScreen, SettingsScreen } from './screens/Other';
import { WebhooksScreen } from './screens/Webhooks';
import { ReservationsScreen } from './screens/Reservations';
import { AppsScreen } from './screens/Apps';
import { RecordingsScreen } from './screens/Recordings';
import { RemoteControlScreen } from './screens/RemoteControl';
import { AccountScreen } from './screens/Account';
import { OrganizationScreen } from './screens/Organization';
import { AuditScreen } from './screens/Audit';
import { SelectorHealthScreen } from './screens/SelectorHealth';
import { LabScreen } from './screens/Lab';
import { NeedsPlatformAdmin } from './primitives';
import { useMe } from './LoginGate';
import { fetchSessions, useResource, useSidebarCounts } from './api';
import { CommandPalette } from './CommandPalette';
import type { DashboardBuild, Session, Density } from './types';

type RouteKey =
  | 'overview'
  | 'lab'
  | 'sessions'
  | 'builds'
  | 'healing'
  | 'recordings'
  | 'devices'
  | 'remote'
  | 'nodes'
  | 'reservations'
  | 'apps'
  | 'webhooks'
  | 'settings'
  | 'account'
  | 'organization'
  | 'audit';

interface Tweaks {
  density: Density;
  sidebarCollapsed: boolean;
  live: boolean;
}

const TWEAK_DEFAULTS: Tweaks = {
  density: 'comfortable',
  sidebarCollapsed: false,
  live: true,
};

const BREADCRUMBS: Record<RouteKey, [string, string]> = {
  overview: ['Xenon', 'Overview'],
  lab: ['Xenon', 'Lab'],
  sessions: ['Xenon', 'Sessions'],
  builds: ['Xenon', 'Builds'],
  healing: ['Xenon', 'Selector health'],
  recordings: ['Xenon', 'Runs'],
  devices: ['Xenon', 'Devices'],
  remote: ['Xenon', 'Remote control'],
  nodes: ['Xenon', 'Nodes'],
  reservations: ['Xenon', 'Reservations'],
  apps: ['Xenon', 'Apps'],
  webhooks: ['Xenon', 'Webhooks'],
  settings: ['Xenon', 'Settings'],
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
    const saved = localStorage.getItem('xenon.route') as RouteKey | null;
    if (saved && saved in BREADCRUMBS && (legacy || !LEGACY_ROUTES.has(saved))) return saved;
    return legacy ? 'overview' : 'remote';
  });
  const [selectedSession, setSelectedSession] = useState<Session | null>(null);
  // Seeds the Sessions filters when another screen opens it; any other navigation clears it.
  const [sessionsFilter, setSessionsFilter] = useState<{ q?: string; build?: string } | null>(null);
  // Remounts the Sessions screen when a new seed arrives while it is already showing.
  const [sessionsKey, setSessionsKey] = useState(0);
  // The build the Builds screen opens on, when another screen sends the user there.
  const [buildOpen, setBuildOpen] = useState<string | null>(null);
  const [buildsKey, setBuildsKey] = useState(0);
  const [tweaks, setTweaks] = useState<Tweaks>(() => {
    try {
      const saved = localStorage.getItem('xenon.tweaks');
      if (!saved) return TWEAK_DEFAULTS;
      // Older builds stored a theme (now the operating system's) and a mock fleet state.
      const { theme: _theme, fleetState: _fleetState, ...rest } = JSON.parse(saved);
      return { ...TWEAK_DEFAULTS, ...rest };
    } catch {
      return TWEAK_DEFAULTS;
    }
  });
  const [tweaksOpen, setTweaksOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  // The navigation drawer below 1024px.
  const [navOpen, setNavOpen] = useState(false);
  const closeNav = useCallback(() => setNavOpen(false), []);
  // Instance-wide counts and sessions would only 403 without `legacy:access`.
  const counts = useSidebarCounts(undefined, legacy, can('webhooks:manage'));

  // Sessions used to compute live active/queue in Topbar.
  const { data: sessions } = useResource(fetchSessions, { enabled: legacy });
  const activeCount = sessions.filter((s) => s.status === 'running').length;
  const queueCount = sessions.filter((s) => s.status === 'pending').length;

  // Global ⌘K / Ctrl-K opens palette.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen((o) => !o);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    localStorage.setItem('xenon.route', route);
  }, [route]);
  useEffect(() => {
    localStorage.setItem('xenon.tweaks', JSON.stringify(tweaks));
  }, [tweaks]);

  const breadcrumbs: readonly string[] = selectedSession
    ? ['Xenon', 'Sessions', selectedSession.title]
    : BREADCRUMBS[route];

  const goTo = (r: RouteKey) => {
    setSelectedSession(null);
    setSessionsFilter(null);
    setBuildOpen(null);
    setRoute(r);
  };

  const openSessions = (filter: { q?: string; build?: string }) => {
    setSelectedSession(null);
    setSessionsFilter(filter);
    setSessionsKey((k) => k + 1);
    setRoute('sessions');
  };
  const openBuildByName = (name: string) => {
    setSelectedSession(null);
    setBuildOpen(name);
    setBuildsKey((k) => k + 1);
    setRoute('builds');
  };
  // The legacy Overview's builds carry a name as well as their legacy id.
  const openBuild = (b: DashboardBuild) => openBuildByName(b.name || b.id);

  const screen =
    !selectedSession && !legacy && LEGACY_ROUTES.has(route) ? (
      <div style={{ flex: 1, overflow: 'auto', display: 'grid', placeItems: 'center' }}>
        <NeedsPlatformAdmin />
      </div>
    ) : selectedSession ? (
      <SessionDetailScreen
        session={selectedSession}
        onBack={() => setSelectedSession(null)}
        live={tweaks.live}
        onNav={(k) => goTo(k as RouteKey)}
        onOpenSessions={openSessions}
      />
    ) : (
      (
        {
          overview: <OverviewScreen onNav={(k) => goTo(k as RouteKey)} onOpenBuild={openBuild} />,
          lab: <LabScreen />,
          sessions: (
            <SessionsPage
              key={sessionsKey}
              initialFilter={sessionsFilter ?? undefined}
              onOpenBuild={openBuildByName}
            />
          ),
          builds: <BuildsPage key={buildsKey} initialBuild={buildOpen} />,
          healing: <SelectorHealthScreen />,
          recordings: <RecordingsScreen />,
          devices: <DevicesScreen />,
          remote: <RemoteControlScreen />,
          nodes: <NodesScreen />,
          webhooks: <WebhooksScreen />,
          reservations: <ReservationsScreen />,
          apps: <AppsScreen />,
          settings: <SettingsScreen />,
          account: <AccountScreen />,
          organization: <OrganizationScreen />,
          audit: <AuditScreen />,
        } as Record<RouteKey, JSX.Element>
      )[route]
    );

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
          onBreadcrumb={(i) => {
            // [0]=Xenon, [1]=Sessions/Overview/..., [2]=session title (detail view)
            if (i === 1) {
              if (selectedSession) {
                // Back to the list as it was, with any seeded filter kept.
                setSelectedSession(null);
                setRoute('sessions');
              }
            }
          }}
          active={legacy ? activeCount : undefined}
          queue={legacy ? queueCount : undefined}
          onOpenNav={() => setNavOpen(true)}
          onOpenApi={() => goTo('account')}
          right={<AccountMenu onNav={goTo} />}
        />
        {screen}
      </main>
      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        onJump={(k) => goTo(k as RouteKey)}
      />
      <TweaksPanel
        open={tweaksOpen}
        onClose={() => setTweaksOpen(false)}
        state={tweaks}
        setState={setTweaks}
      />
    </div>
  );
}
