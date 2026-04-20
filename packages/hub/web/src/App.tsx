import { useState, useEffect } from 'react';
import { Sidebar, Topbar, TweaksPanel } from './shell';
import { OverviewScreen } from './screens/Overview';
import { SessionsScreen } from './screens/Sessions';
import { SessionDetailScreen } from './screens/SessionDetail';
import {
  BuildsScreen,
  DevicesScreen,
  NodesScreen,
  WebhooksScreen,
  SettingsScreen,
} from './screens/Other';
import { ReservationsScreen } from './screens/Reservations';
import { AppsScreen } from './screens/Apps';
import type { Session, Density, Theme, FleetState } from './types';

type RouteKey =
  | 'overview'
  | 'sessions'
  | 'builds'
  | 'devices'
  | 'nodes'
  | 'reservations'
  | 'apps'
  | 'webhooks'
  | 'settings';

interface Tweaks {
  density: Density;
  theme: Theme;
  fleetState: FleetState;
  sidebarCollapsed: boolean;
  live: boolean;
}

const TWEAK_DEFAULTS: Tweaks = {
  density: 'comfortable',
  theme: 'dark',
  fleetState: 'healthy',
  sidebarCollapsed: false,
  live: true,
};

const BREADCRUMBS: Record<RouteKey, [string, string]> = {
  overview: ['Xenon', 'Overview'],
  sessions: ['Xenon', 'Sessions'],
  builds: ['Xenon', 'Builds'],
  devices: ['Xenon', 'Devices'],
  nodes: ['Xenon', 'Nodes'],
  reservations: ['Xenon', 'Reservations'],
  apps: ['Xenon', 'Apps'],
  webhooks: ['Xenon', 'Webhooks'],
  settings: ['Xenon', 'Settings'],
};

export function App() {
  const [route, setRoute] = useState<RouteKey>(
    () => (localStorage.getItem('xenon.route') as RouteKey) || 'overview',
  );
  const [selectedSession, setSelectedSession] = useState<Session | null>(null);
  const [tweaks, setTweaks] = useState<Tweaks>(() => {
    try {
      const saved = localStorage.getItem('xenon.tweaks');
      return saved ? { ...TWEAK_DEFAULTS, ...JSON.parse(saved) } : TWEAK_DEFAULTS;
    } catch {
      return TWEAK_DEFAULTS;
    }
  });
  const [tweaksOpen, setTweaksOpen] = useState(false);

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
    setRoute(r);
  };

  const screen = selectedSession ? (
    <SessionDetailScreen
      session={selectedSession}
      onBack={() => setSelectedSession(null)}
      live={tweaks.live}
    />
  ) : (
    (
      {
        overview: <OverviewScreen fleetState={tweaks.fleetState} />,
        sessions: <SessionsScreen onOpenSession={setSelectedSession} />,
        builds: <BuildsScreen />,
        devices: <DevicesScreen />,
        nodes: <NodesScreen />,
        webhooks: <WebhooksScreen />,
        reservations: <ReservationsScreen />,
        apps: <AppsScreen />,
        settings: <SettingsScreen />,
      } as Record<RouteKey, JSX.Element>
    )[route]
  );

  return (
    <div
      data-theme={tweaks.theme}
      data-density={tweaks.density}
      style={{ height: '100vh', display: 'flex' }}
    >
      <Sidebar
        route={route}
        setRoute={(r) => goTo(r as RouteKey)}
        collapsed={tweaks.sidebarCollapsed}
        setCollapsed={(c) => setTweaks({ ...tweaks, sidebarCollapsed: c })}
        fleetState={tweaks.fleetState}
      />
      <main style={{ flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0 }}>
        <Topbar
          breadcrumbs={breadcrumbs}
          onOpenTweaks={() => setTweaksOpen((o) => !o)}
          tweaksAvailable
        />
        {screen}
      </main>
      <TweaksPanel
        open={tweaksOpen}
        onClose={() => setTweaksOpen(false)}
        state={tweaks}
        setState={setTweaks}
      />
    </div>
  );
}
