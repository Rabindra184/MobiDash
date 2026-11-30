// The Apps page in the Control Room layout: the uploaded builds grouped by app, which ones cannot
// be installed (an expired iOS profile), a drawer for one app's builds, an upload dialog, and
// install on several devices at once. Installing leases each device for a minute, runs the
// install the way Remote control does, and gives the device back.

import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Download, Loader2, Trash2, TriangleAlert, Upload } from 'lucide-react';
import {
  Btn,
  Dialog,
  EmptyState,
  FieldError,
  IconApps,
  IconChevRight,
  IconCopy,
  Input,
  IconSearch,
  LoadError,
  Panel,
  Platform as PlatformBadge,
  STATE_COLOR,
  Skeleton,
  StatusDot,
  controlStyle,
  useEscapeToClose,
} from '../primitives';
import { Page, compactFieldStyle, sectionStyle } from './Account';
import { useMe } from '../LoginGate';
import {
  appAction,
  appDownloadUrl,
  deleteApp,
  fetchApps,
  fetchAuditPage,
  fetchDevices,
  fetchTeams,
  releaseControl,
  renewControl,
  takeControl,
  uploadApp,
  useResource,
} from '../api';
import type { AuditRecord } from '../api';
import type { AppRecord, DashboardDevice } from '../types';
import { buildFitsDevice } from '../buildTarget';
import { relTime } from '../format';
import { toast } from '../toast';

const DAY = 86_400_000;
const EXPIRING_MS = 30 * DAY;

function formatSize(bytes: number): string {
  if (bytes >= 1024 ** 3) return (bytes / 1024 ** 3).toFixed(2) + ' GB';
  if (bytes >= 1024 ** 2) return (bytes / 1024 ** 2).toFixed(1) + ' MB';
  if (bytes >= 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return bytes + ' B';
}

const PROFILE_KIND: Record<string, string> = {
  development: 'Development',
  ad_hoc: 'Ad hoc',
  enterprise: 'Enterprise',
  app_store: 'App Store',
};

type SigningState = {
  kind: 'valid' | 'expiring' | 'expired' | 'android' | 'simulator' | 'unknown';
  text: string;
  detail: string;
};

/** How a build is signed, and whether its provisioning profile still lets it be installed. */
function signingOf(a: AppRecord, now = Date.now()): SigningState {
  const s = a.signing;
  if (!s)
    return { kind: 'unknown', text: 'Not recorded', detail: 'Uploaded before signing was read.' };
  if (s.platform === 'android') {
    const text = `APK ${s.schemes.join(', ')}`;
    return { kind: 'android', text, detail: `APK Signature Scheme ${s.schemes.join(', ')}` };
  }
  if (!('profile' in s)) {
    return {
      kind: 'simulator',
      text: 'Simulator build',
      detail: 'Built for the iOS simulator: installs on simulators only, never on an iPhone.',
    };
  }
  const { profile } = s;
  const left = Date.parse(profile.expiresAt) - now;
  const until = new Date(profile.expiresAt).toLocaleDateString();
  const devices =
    profile.devices === 'all'
      ? 'any device'
      : `${profile.devices.length} device${profile.devices.length === 1 ? '' : 's'}`;
  const kind = PROFILE_KIND[profile.kind] ?? profile.kind;
  if (left <= 0) {
    return {
      kind: 'expired',
      text: `${kind} · ${devices} · expired ${until}`,
      detail: `${kind} profile${profile.name ? ` “${profile.name}”` : ''} expired ${Math.max(1, Math.round(-left / DAY))} days ago. Rebuild with a new profile.`,
    };
  }
  const days = Math.ceil(left / DAY);
  return {
    kind: left < EXPIRING_MS ? 'expiring' : 'valid',
    text: `${kind} · ${devices} · until ${until}`,
    detail: `${kind} profile${profile.name ? ` “${profile.name}”` : ''}, ${devices}, ends in ${days} day${days === 1 ? '' : 's'}.`,
  };
}

const SIGNING_TONE = {
  valid: 'ok',
  expiring: 'warn',
  expired: 'error',
  android: 'off',
  simulator: 'off',
  unknown: 'off',
} as const;

function SigningLine({ s }: { s: SigningState }) {
  const color =
    s.kind === 'expired'
      ? 'var(--state-error)'
      : s.kind === 'expiring'
        ? 'var(--state-warn)'
        : 'var(--text-secondary)';
  return (
    <span className="inline-flex items-start gap-1.5">
      <span className="mt-[7px] flex-none">
        <StatusDot color={STATE_COLOR[SIGNING_TONE[s.kind]]} size={8} />
      </span>
      <span style={{ color }}>{s.text}</span>
    </span>
  );
}

interface AppGroup {
  key: string;
  name: string;
  platform: AppRecord['platform'];
  packageId: string;
  teamId: string | null;
  /** Newest first. */
  builds: AppRecord[];
}

const stripExt = (name: string) => name.replace(/\.(apk|ipa|zip)$/i, '').replace(/\.app$/i, '');

function groupApps(apps: AppRecord[]): AppGroup[] {
  const groups = new Map<string, AppGroup>();
  for (const a of [...apps].sort((x, y) => y.createdAt - x.createdAt)) {
    const key = `${a.platform ?? '?'}:${a.packageId}:${a.teamId ?? ''}`;
    const g = groups.get(key);
    if (g) g.builds.push(a);
    else
      groups.set(key, {
        key,
        name: stripExt(a.name),
        platform: a.platform,
        packageId: a.packageId,
        teamId: a.teamId,
        builds: [a],
      });
  }
  return [...groups.values()];
}

const TINTS = ['--chart-1', '--chart-2', '--chart-3', '--chart-4', '--chart-5'];
function AppIcon({
  name,
  packageId,
  size = 36,
}: {
  name: string;
  packageId: string;
  size?: number;
}) {
  let h = 0;
  for (const c of packageId) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  const tint = `var(${TINTS[h % TINTS.length]})`;
  return (
    <span
      aria-hidden="true"
      className="grid flex-none place-items-center rounded-control text-sm font-semibold"
      style={{
        width: size,
        height: size,
        background: `color-mix(in srgb, ${tint} 16%, var(--surface-raised))`,
        color: tint,
        boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${tint} 28%, transparent)`,
      }}
    >
      {(name[0] ?? '?').toUpperCase()}
    </span>
  );
}

const versionOf = (a: AppRecord) =>
  `${a.version ?? '—'}${a.buildNumber && a.buildNumber !== a.version ? ` (${a.buildNumber})` : ''}`;

export const AppsScreen = () => {
  const { data: apps, refetch, loading, error } = useResource(fetchApps);
  const teams = useResource(fetchTeams, { pollMs: 0 });
  const { can } = useMe();
  const canAudit = can('audit:read');
  const [tab, setTab] = useState<'all' | 'android' | 'ios'>('all');
  const [q, setQ] = useState('');
  const [team, setTeam] = useState('all');
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [upload, setUpload] = useState(false);
  const [install, setInstall] = useState<{ appId: string } | null>(null);

  const groups = useMemo(() => groupApps(apps), [apps]);
  const teamName = (id: string) => teams.data.find((t) => t.id === id)?.name ?? 'A team';
  const rows = groups.filter(
    (g) =>
      (tab === 'all' || g.platform === tab) &&
      (team === 'all' || (team === 'everyone' ? !g.teamId : g.teamId === team)) &&
      `${g.name} ${g.packageId} ${g.builds[0].version ?? ''}`
        .toLowerCase()
        .includes(q.toLowerCase()),
  );
  const count = (t: 'all' | 'android' | 'ios') =>
    t === 'all' ? groups.length : groups.filter((g) => g.platform === t).length;
  const now = Date.now();
  const attention = groups.filter((g) => {
    const k = signingOf(g.builds[0], now).kind;
    return k === 'expired' || k === 'expiring';
  });
  const open = groups.find((g) => g.key === openKey) ?? null;
  const stored = apps.reduce((n, a) => n + a.size, 0);

  return (
    <Page
      title="Apps"
      subtitle="Upload an APK or IPA once, then install it on the devices you pick."
      right={
        <div className="flex flex-wrap items-center gap-2">
          {can('apps:manage') && (
            <Btn
              variant="secondary"
              size="md"
              icon={<Upload size={16} />}
              onClick={() => setUpload(true)}
            >
              Upload build
            </Btn>
          )}
          {can('devices:control') && can('sessions:create') && (
            <Btn
              variant="primary"
              size="md"
              icon={<Download size={16} />}
              disabled={groups.length === 0}
              onClick={() => groups[0] && setInstall({ appId: groups[0].builds[0].id })}
            >
              Install on devices
            </Btn>
          )}
        </div>
      }
    >
      {error && <LoadError error={error} />}

      {attention.length > 0 && (
        <div
          role="status"
          className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-card border px-4 py-3"
          style={{
            borderColor: 'color-mix(in srgb, var(--state-warn) 35%, var(--line))',
            background: 'color-mix(in srgb, var(--state-warn) 7%, var(--surface-raised))',
          }}
        >
          <TriangleAlert size={16} style={{ color: 'var(--state-warn)' }} aria-hidden="true" />
          <p className="m-0 min-w-0 flex-1 text-sm text-text-secondary">
            <span className="font-semibold text-ink">
              {attention.length} iOS {attention.length === 1 ? 'app' : 'apps'} cannot be installed
              reliably.
            </span>{' '}
            {attention.map((g, i) => (
              <span key={g.key}>
                {i > 0 && ' · '}
                <button
                  type="button"
                  onClick={() => setOpenKey(g.key)}
                  className="font-medium text-ink underline underline-offset-2"
                >
                  {g.name}
                </button>{' '}
                {signingOf(g.builds[0]).kind === 'expired'
                  ? 'profile expired'
                  : 'profile ends soon'}
              </span>
            ))}
          </p>
        </div>
      )}

      <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,1fr)_320px]">
        <Panel noPad style={{ ...sectionStyle, minWidth: 0 }}>
          <div
            role="tablist"
            aria-label="Platform"
            className="flex gap-1 overflow-x-auto border-b border-line px-3"
          >
            {(
              [
                ['all', 'All apps'],
                ['android', 'Android'],
                ['ios', 'iOS'],
              ] as const
            ).map(([k, label]) => (
              <button
                key={k}
                type="button"
                role="tab"
                aria-selected={tab === k}
                onClick={() => setTab(k)}
                className={`relative h-11 flex-none inline-flex items-center gap-1.5 whitespace-nowrap px-2.5 text-sm font-medium transition-colors duration-150 ease-out ${
                  tab === k ? 'text-ink' : 'text-text-muted hover:text-ink'
                }`}
              >
                {label}
                <span
                  className={`tabnum text-xs ${tab === k ? 'text-text-secondary' : 'text-text-faint'}`}
                >
                  {count(k)}
                </span>
                {tab === k && (
                  <span className="absolute inset-x-1.5 bottom-0 h-0.5 rounded-full bg-ink" />
                )}
              </button>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-2 border-b border-line p-3">
            <Input
              placeholder="Search name, package, version"
              icon={<IconSearch size={14} style={{ color: 'var(--text-muted)' }} />}
              value={q}
              onChange={(e) => setQ(e.target.value)}
              style={{ flex: '1 1 200px', minWidth: 180, maxWidth: 320 }}
            />
            {teams.data.length > 0 && (
              <select
                aria-label="Team"
                value={team}
                onChange={(e) => setTeam(e.target.value)}
                style={compactFieldStyle}
              >
                <option value="all">All teams</option>
                <option value="everyone">Everyone</option>
                {teams.data.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
            )}
          </div>

          {loading && apps.length === 0 ? (
            <div aria-busy="true" aria-label="Loading apps" className="flex flex-col gap-3 p-4">
              {[0, 1, 2].map((i) => (
                <Skeleton key={i} height={20} />
              ))}
            </div>
          ) : apps.length === 0 ? (
            <EmptyState
              icon={IconApps}
              title="No apps uploaded yet"
              note="Upload an APK or IPA once; install it on any device you pick."
            />
          ) : rows.length === 0 ? (
            <EmptyState
              icon={IconSearch}
              title="No apps match"
              note="Change the filters, or upload a build."
            />
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table className="ds-table">
                <thead>
                  <tr>
                    <th scope="col">App</th>
                    <th scope="col">Latest build</th>
                    <th scope="col">Signing</th>
                    <th scope="col" style={{ width: 170 }}>
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((g) => {
                    const b = g.builds[0];
                    const s = signingOf(b, now);
                    return (
                      <tr
                        key={g.key}
                        onClick={() => setOpenKey(g.key)}
                        style={{
                          cursor: 'pointer',
                          background: openKey === g.key ? 'var(--surface-inset)' : undefined,
                        }}
                      >
                        <td>
                          <div className="flex items-center gap-3">
                            <AppIcon name={g.name} packageId={g.packageId} />
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5">
                                <span className="text-[13px] font-medium text-ink">{g.name}</span>
                                {g.platform && <PlatformBadge os={g.platform} size={13} />}
                                {g.teamId && (
                                  <span className="rounded bg-inset px-1.5 text-[11px] font-medium text-text-secondary">
                                    {teamName(g.teamId)}
                                  </span>
                                )}
                              </div>
                              <div className="mono text-[11.5px] text-text-muted">
                                {g.packageId}
                              </div>
                            </div>
                          </div>
                        </td>
                        <td>
                          <div className="mono text-[12.5px]">{versionOf(b)}</div>
                          <div className="text-xs leading-4 text-text-muted">
                            {relTime(b.createdAt)} · {formatSize(b.size)}
                            {g.builds.length > 1 && ` · ${g.builds.length - 1} older`}
                          </div>
                        </td>
                        <td>
                          <SigningLine s={s} />
                        </td>
                        <td className="actions" onClick={(e) => e.stopPropagation()}>
                          <div className="inline-flex items-center gap-1">
                            {s.kind === 'expired' ? (
                              <span className="px-2 text-xs text-text-muted">
                                Re-sign to install
                              </span>
                            ) : (
                              can('devices:control') &&
                              can('sessions:create') && (
                                <Btn
                                  variant="secondary"
                                  size="sm"
                                  icon={<Download size={14} />}
                                  onClick={() => setInstall({ appId: b.id })}
                                >
                                  Install
                                </Btn>
                              )
                            )}
                            <IconChevRight size={16} style={{ color: 'var(--text-faint)' }} />
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          {apps.length > 0 && (
            <div className="border-t border-line px-4 py-2.5 text-xs leading-4 text-text-muted">
              Showing <span className="font-medium text-text-secondary">{rows.length}</span> of{' '}
              {groups.length} apps · {apps.length} {apps.length === 1 ? 'build' : 'builds'} stored
            </div>
          )}
        </Panel>

        <aside className="flex min-w-0 flex-col gap-6">
          {canAudit && <RecentInstalls apps={apps} />}
          <section
            aria-label="Storage"
            className="rounded-card border border-line bg-raised p-4"
            style={sectionStyle}
          >
            <div className="flex items-baseline justify-between">
              <h2 className="m-0 text-sm font-semibold text-ink">Storage</h2>
              <span className="tabnum text-xs text-text-muted">
                <span className="font-medium text-ink">{formatSize(stored)}</span> in {apps.length}{' '}
                {apps.length === 1 ? 'build' : 'builds'}
              </span>
            </div>
            <p className="m-0 mt-2 text-xs leading-5 text-text-muted">
              Builds stay until someone deletes them. The same file uploaded again is stored once.
            </p>
          </section>
        </aside>
      </div>

      {open && (
        <AppDrawer
          group={open}
          teamName={teamName}
          onClose={() => setOpenKey(null)}
          onInstall={(id) => setInstall({ appId: id })}
          onUploadResigned={() => setUpload(true)}
          onChanged={refetch}
        />
      )}
      {upload && (
        <UploadDialog
          teams={teams.data}
          onClose={() => setUpload(false)}
          onUploaded={(app, installAfter) => {
            setUpload(false);
            refetch();
            if (installAfter) setInstall({ appId: app.id });
          }}
        />
      )}
      {install && (
        <InstallDialog
          apps={apps}
          groups={groups}
          startAppId={install.appId}
          onClose={() => setInstall(null)}
        />
      )}
    </Page>
  );
};

/** The newest installs, from the audit log: only for people who may read it. */
function RecentInstalls({ apps }: { apps: AppRecord[] }) {
  const { me } = useMe();
  const [events, setEvents] = useState<AuditRecord[] | null>(null);
  const devices = useResource(fetchDevices, { pollMs: 0 });
  useEffect(() => {
    let live = true;
    fetchAuditPage({ action: 'app.install' })
      .then((r) => live && setEvents(r.events.slice(0, 6)))
      .catch(() => live && setEvents([]));
    return () => {
      live = false;
    };
  }, []);
  const nameOfApp = (id: string) => {
    const a = apps.find((x) => x.id === id);
    return a
      ? { name: stripExt(a.name), version: a.version ?? '' }
      : { name: 'A removed app', version: '' };
  };
  return (
    <section
      aria-label="Recent installs"
      className="rounded-card border border-line bg-raised"
      style={sectionStyle}
    >
      <div className="px-4 pb-1 pt-4">
        <h2 className="m-0 text-sm font-semibold text-ink">Recent installs</h2>
      </div>
      {events === null ? (
        <div className="p-4">
          <Skeleton height={48} />
        </div>
      ) : events.length === 0 ? (
        <p className="m-0 px-4 pb-4 pt-2 text-sm text-text-muted">No installs yet.</p>
      ) : (
        <ol className="m-0 list-none px-4 pb-2">
          {events.map((e) => {
            const app = nameOfApp(e.target?.id ?? '');
            const udid = String(e.detail?.udid ?? '');
            const device =
              devices.data.find((d) => d.udid === udid)?.name ?? (udid.slice(0, 8) || 'a device');
            const ok = e.outcome === 'success';
            return (
              <li key={e.id} className="flex gap-3 border-b border-line py-3 last:border-b-0">
                <span className="mt-1.5 flex-none">
                  <StatusDot color={STATE_COLOR[ok ? 'ok' : 'error']} size={8} />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13px]">
                    <span className="font-medium text-ink">{app.name}</span>{' '}
                    <span className="mono text-xs text-text-muted">{app.version}</span>
                  </div>
                  <div className="truncate text-xs leading-4 text-text-muted">
                    to {device} ·{' '}
                    {e.actor.id === me.actor.id ? 'you' : e.actor.type.replace('_', ' ')}
                  </div>
                  {!ok && e.reason && (
                    <div
                      className="mt-1 line-clamp-2 break-all text-xs leading-4"
                      title={e.reason}
                      style={{ color: 'var(--state-error)' }}
                    >
                      {e.reason}
                    </div>
                  )}
                </div>
                <span className="flex-none text-[11.5px] text-text-faint">
                  {relTime(Date.parse(e.occurredAt))}
                </span>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}

function AppDrawer({
  group,
  teamName,
  onClose,
  onInstall,
  onUploadResigned,
  onChanged,
}: {
  group: AppGroup;
  teamName: (id: string) => string;
  onClose: () => void;
  onInstall: (appId: string) => void;
  onUploadResigned: () => void;
  onChanged: () => void;
}) {
  const { can } = useMe();
  const [confirm, setConfirm] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  useEscapeToClose(onClose);
  const latest = group.builds[0];
  const s = signingOf(latest);
  const blocked = s.kind === 'expired';
  const mayInstall = can('devices:control') && can('sessions:create');

  const download = (id: string) =>
    appDownloadUrl(id)
      .then((url) => {
        window.location.href = url;
      })
      .catch((e) => setErr(`Download failed: ${e.message}`));
  const remove = async (id: string) => {
    setBusy(id);
    setErr(null);
    try {
      await deleteApp(id);
      setConfirm(null);
      onChanged();
      if (group.builds.length === 1) onClose();
    } catch (e: any) {
      setErr(e?.message ?? 'Delete failed');
    } finally {
      setBusy(null);
    }
  };

  return (
    <aside
      aria-label={group.name}
      className="fixed bottom-0 right-0 top-14 z-30 flex w-full flex-col overflow-hidden border-l border-line bg-raised sm:w-[480px]"
      style={{ boxShadow: 'var(--shadow-menu)' }}
    >
      <header className="flex flex-none items-start gap-4 border-b border-line px-5 py-5">
        <AppIcon name={group.name} packageId={group.packageId} size={44} />
        <div className="min-w-0 flex-1">
          <h2 className="m-0 text-[17px] font-semibold leading-6 tracking-[-0.2px] text-ink">
            {group.name}
          </h2>
          <p className="mono m-0 text-xs text-text-muted">{group.packageId}</p>
          <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-text-muted">
            {group.platform && (
              <span className="inline-flex items-center gap-1">
                <PlatformBadge os={group.platform} size={13} />
                {group.platform === 'ios' ? 'iOS' : 'Android'}
              </span>
            )}
            <span>·</span>
            <span>{group.teamId ? teamName(group.teamId) : 'Everyone can install'}</span>
          </div>
        </div>
        <Btn variant="ghost" size="sm" onClick={onClose}>
          Close
        </Btn>
      </header>

      <div className="flex-1 space-y-7 overflow-y-auto px-5 py-5">
        {(s.kind === 'expired' || s.kind === 'expiring') && (
          <div
            className="rounded-card border px-4 py-3"
            style={{
              borderColor: `color-mix(in srgb, var(${s.kind === 'expired' ? '--state-error' : '--state-warn'}) 35%, var(--line))`,
              background: `color-mix(in srgb, var(${s.kind === 'expired' ? '--state-error' : '--state-warn'}) 7%, var(--surface-raised))`,
            }}
          >
            <div className="font-semibold text-ink">
              {blocked ? 'Provisioning profile expired' : 'Provisioning profile ends soon'}
            </div>
            <div className="mt-0.5 text-sm text-text-secondary">{s.detail}</div>
          </div>
        )}
        {err && <FieldError>{err}</FieldError>}

        <section>
          <h3 className="m-0 text-sm font-semibold text-ink">Builds</h3>
          <ul className="m-0 mt-2 list-none divide-y divide-line p-0">
            {group.builds.map((b, i) => {
              const bs = signingOf(b);
              return (
                <li key={b.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 py-3">
                  <div className="min-w-0 flex-1 basis-40">
                    <div className="flex items-center gap-2">
                      <span className="mono text-[13px] font-medium text-ink">{versionOf(b)}</span>
                      {i === 0 && (
                        <span className="rounded bg-ink px-1.5 text-[10.5px] font-medium text-on-primary">
                          Latest
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 truncate text-xs text-text-muted">
                      {relTime(b.createdAt)} · {formatSize(b.size)}
                    </div>
                  </div>
                  {confirm === b.id ? (
                    <span className="inline-flex gap-1">
                      <Btn variant="ghost" size="sm" onClick={() => setConfirm(null)}>
                        Keep
                      </Btn>
                      <Btn
                        variant="danger"
                        size="sm"
                        disabled={busy === b.id}
                        onClick={() => void remove(b.id)}
                      >
                        {busy === b.id ? '…' : 'Delete build'}
                      </Btn>
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1">
                      {bs.kind !== 'expired' && mayInstall && (
                        <Btn
                          variant={i === 0 ? 'primary' : 'secondary'}
                          size="sm"
                          onClick={() => onInstall(b.id)}
                        >
                          Install
                        </Btn>
                      )}
                      <button
                        type="button"
                        aria-label={`Download ${versionOf(b)}`}
                        title="Download"
                        onClick={() => void download(b.id)}
                        className="grid h-8 w-8 place-items-center rounded-control text-text-secondary transition-colors duration-150 ease-out hover:bg-inset"
                      >
                        <Download size={16} aria-hidden="true" />
                      </button>
                      {can('apps:manage') && (
                        <button
                          type="button"
                          aria-label={`Delete ${versionOf(b)}`}
                          title="Delete"
                          onClick={() => setConfirm(b.id)}
                          className="grid h-8 w-8 place-items-center rounded-control text-text-secondary transition-colors duration-150 ease-out hover:bg-inset"
                        >
                          <Trash2 size={16} aria-hidden="true" />
                        </button>
                      )}
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        </section>

        <section>
          <h3 className="m-0 text-sm font-semibold text-ink">Latest build file</h3>
          <dl className="m-0 mt-2">
            {(
              [
                ['Signing', <SigningLine key="s" s={s} />],
                ['Size', formatSize(latest.size)],
                ['Uploaded', new Date(latest.createdAt).toLocaleString()],
              ] as [string, ReactNode][]
            ).map(([k, v]) => (
              <div
                key={k}
                className="flex items-start justify-between gap-3 border-b border-line py-2.5"
              >
                <dt className="text-sm text-text-muted">{k}</dt>
                <dd className="m-0 text-right text-sm">{v}</dd>
              </div>
            ))}
            <div className="flex items-center justify-between gap-3 py-2.5">
              <dt className="text-sm text-text-muted">SHA-256</dt>
              <dd className="mono m-0 flex items-center gap-1.5 text-xs" title={latest.sha256}>
                {latest.sha256.slice(0, 12)}…
                <button
                  type="button"
                  aria-label="Copy SHA-256"
                  onClick={() => {
                    void navigator.clipboard?.writeText(latest.sha256);
                    setCopied(true);
                    setTimeout(() => setCopied(false), 1400);
                  }}
                  className="grid h-6 w-6 place-items-center rounded-control text-text-muted transition-colors duration-150 ease-out hover:bg-inset hover:text-ink"
                >
                  {copied ? <span className="text-[10px]">Copied</span> : <IconCopy size={14} />}
                </button>
              </dd>
            </div>
          </dl>
        </section>
      </div>

      <footer className="flex flex-none items-center gap-2 border-t border-line px-5 py-3">
        {blocked
          ? can('apps:manage') && (
              <Btn variant="primary" onClick={onUploadResigned}>
                Upload re-signed build
              </Btn>
            )
          : mayInstall && (
              <Btn
                variant="primary"
                icon={<Download size={14} />}
                onClick={() => onInstall(latest.id)}
              >
                Install {latest.version ?? 'latest'}
              </Btn>
            )}
        <Btn
          variant="secondary"
          icon={<Download size={14} />}
          onClick={() => void download(latest.id)}
        >
          Download
        </Btn>
      </footer>
    </aside>
  );
}

function UploadDialog({
  teams,
  onClose,
  onUploaded,
}: {
  teams: { id: string; name: string }[];
  onClose: () => void;
  onUploaded: (app: AppRecord, installAfter: boolean) => void;
}) {
  const { can } = useMe();
  const [file, setFile] = useState<File | null>(null);
  const [team, setTeam] = useState('');
  const [over, setOver] = useState(false);
  const [installAfter, setInstallAfter] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);

  const pick = (f: File | undefined) => {
    if (!f) return;
    if (!/\.(apk|ipa|zip)$/i.test(f.name)) {
      setErr('Choose an .apk, an .ipa or a zipped simulator .app.');
      return;
    }
    setErr(null);
    setFile(f);
  };
  const submit = async () => {
    if (!file || busy) return;
    setBusy(true);
    setErr(null);
    try {
      onUploaded(await uploadApp(file, team || undefined), installAfter);
    } catch (e: any) {
      setErr(e?.message ?? 'Upload failed');
      setBusy(false);
    }
  };

  return (
    <Dialog
      title="Upload a build"
      width={520}
      onClose={onClose}
      busy={busy}
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
      actions={
        <>
          <Btn type="button" variant="outline" size="lg" onClick={onClose} disabled={busy}>
            Cancel
          </Btn>
          <Btn type="submit" variant="primary" size="lg" disabled={busy || !file}>
            {busy ? 'Uploading…' : 'Upload'}
          </Btn>
        </>
      }
    >
      <p className="m-0 text-sm text-text-secondary">
        An APK, an IPA, or a simulator .app zipped with{' '}
        <span className="mono">ditto -c -k --keepParent</span>. The package, version, signing and
        build target are read from the file.
      </p>
      <input
        ref={input}
        type="file"
        accept=".apk,.ipa,.zip"
        style={{ display: 'none' }}
        onChange={(e) => pick(e.target.files?.[0])}
      />
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setOver(false);
          pick(e.dataTransfer.files?.[0]);
        }}
        className="grid place-items-center rounded-card border border-dashed px-4 py-8 text-center transition-colors duration-150 ease-out"
        style={{
          borderColor: over ? 'var(--brand)' : 'var(--line-strong)',
          background: over ? 'var(--brand-soft)' : 'var(--surface-canvas)',
        }}
      >
        <span className="grid h-10 w-10 place-items-center rounded-control border border-line bg-raised text-text-secondary">
          <Upload size={20} aria-hidden="true" />
        </span>
        {file ? (
          <>
            <div className="mono mt-3 max-w-full truncate text-[13px] font-medium text-ink">
              {file.name}
            </div>
            <div className="text-xs text-text-muted">{formatSize(file.size)}</div>
          </>
        ) : (
          <>
            <div className="mt-3 text-sm font-medium text-ink">
              Drop an .apk, .ipa or zipped .app here
            </div>
            <div className="text-xs text-text-muted">
              or{' '}
              <button
                type="button"
                onClick={() => input.current?.click()}
                className="font-medium text-brand-ink hover:underline"
              >
                choose a file
              </button>
            </div>
          </>
        )}
        {file && (
          <button
            type="button"
            onClick={() => {
              setFile(null);
              if (input.current) input.current.value = '';
            }}
            className="mt-2 text-xs text-text-muted underline"
          >
            Choose another
          </button>
        )}
      </div>
      {teams.length > 0 && (
        <label className="flex flex-col gap-1.5">
          <span className="text-sm font-medium">Who can install it</span>
          <select
            value={team}
            onChange={(e) => setTeam(e.target.value)}
            style={{ ...controlStyle, width: '100%' }}
          >
            <option value="">Everyone</option>
            {teams.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name} only
              </option>
            ))}
          </select>
        </label>
      )}
      {can('devices:control') && can('sessions:create') && (
        <label className="flex cursor-pointer items-center gap-2.5 text-sm">
          <input
            type="checkbox"
            checked={installAfter}
            onChange={(e) => setInstallAfter(e.target.checked)}
            style={{ accentColor: 'var(--brand)' }}
          />
          Choose devices to install it on when the upload finishes
        </label>
      )}
      {err && <FieldError>{err}</FieldError>}
    </Dialog>
  );
}

type Stage = 'control' | 'install' | 'open' | 'done' | 'error';

/** The Hub answers with a code; say what it means to someone installing. */
const REASONS: Record<string, string> = {
  install_failed:
    'The device refused the install. A build older than the one already on it is refused; the audit log has the device’s own message.',
  launch_failed: 'It installed, but the device could not open it.',
  lease_not_held: 'The device was taken back before the install ran.',
  platform_mismatch: 'This build is for the other platform.',
};
const plainReason = (message: string | undefined) =>
  (message && REASONS[message]) ?? message ?? 'The install failed';
const STAGE_WORD: Record<Stage, string> = {
  control: 'Taking the device',
  install: 'Installing',
  open: 'Opening',
  done: 'Installed',
  error: 'Failed',
};

function InstallDialog({
  apps,
  groups,
  startAppId,
  onClose,
}: {
  apps: AppRecord[];
  groups: AppGroup[];
  startAppId: string;
  onClose: () => void;
}) {
  const { me } = useMe();
  const devices = useResource(fetchDevices, { pollMs: 0 });
  const installable = groups.filter((g) => signingOf(g.builds[0]).kind !== 'expired');
  const start = apps.find((a) => a.id === startAppId) ?? installable[0]?.builds[0];
  const [groupKey, setGroupKey] = useState(
    () => groups.find((g) => g.builds.some((b) => b.id === start?.id))?.key ?? installable[0]?.key,
  );
  const group = groups.find((g) => g.key === groupKey) ?? installable[0];
  const [buildId, setBuildId] = useState(start?.id ?? '');
  const build = group?.builds.find((b) => b.id === buildId) ?? group?.builds[0];
  const [picked, setPicked] = useState<string[]>([]);
  const [launch, setLaunch] = useState(true);
  const [phase, setPhase] = useState<'choose' | 'running'>('choose');
  const [progress, setProgress] = useState<Record<string, { stage: Stage; message?: string }>>({});
  const sessions = useRef<Map<string, string>>(new Map());

  // Devices of the app's platform, and why one cannot be chosen.
  const list = devices.data
    .filter((d) => d.platform === group?.platform)
    .sort(
      (a, b) =>
        Number(blockedReason(a) !== null) - Number(blockedReason(b) !== null) ||
        a.name.localeCompare(b.name),
    );
  function blockedReason(d: DashboardDevice): string | null {
    if (d.status === 'offline') return 'Offline';
    if (d.status === 'busy') return 'In use by a session';
    if (d.status === 'reserved')
      return d.reserved_by === me.actor.id || d.reserved_by === me.email
        ? 'Reserved by you: release it to install here'
        : `Reserved by ${d.reserved_by ?? 'someone'}`;
    if (d.status === 'blocked') return 'In maintenance';
    if (build && !buildFitsDevice(build.platform, build.buildTarget, d.device_type))
      return build.buildTarget === 'simulator'
        ? 'Simulator build: installs on simulators only'
        : 'iPhone build: a simulator needs a simulator build';
    const s = build?.signing;
    if (
      s &&
      s.platform === 'ios' &&
      'profile' in s &&
      s.profile.devices !== 'all' &&
      !s.profile.devices.includes(d.udid)
    )
      return 'Not in the provisioning profile';
    return null;
  }
  const chosen = list.filter((d) => picked.includes(d.udid) && blockedReason(d) === null);
  // The devices of the run, fixed when it starts: they are busy with our own session from then on.
  const [jobs, setJobs] = useState<DashboardDevice[]>([]);
  const running = phase === 'running';
  const finished =
    running && jobs.every((d) => ['done', 'error'].includes(progress[d.udid]?.stage ?? ''));

  // Keep each held device's lease alive while installs run.
  useEffect(() => {
    if (!running || finished) return;
    const t = setInterval(() => {
      for (const sid of sessions.current.values()) void renewControl(sid).catch(() => undefined);
    }, 45_000);
    return () => clearInterval(t);
  }, [running, finished]);
  // Whatever the dialog still holds goes back when it closes.
  useEffect(
    () => () => {
      for (const sid of sessions.current.values()) void releaseControl(sid);
      sessions.current.clear();
    },
    [],
  );

  const set = (udid: string, stage: Stage, message?: string) =>
    setProgress((p) => ({ ...p, [udid]: { stage, message } }));
  const go = async () => {
    if (!build || chosen.length === 0) return;
    const run = chosen;
    setJobs(run);
    setPhase('running');
    await Promise.all(
      run.map(async (d) => {
        let sid: string | null = null;
        try {
          set(d.udid, 'control');
          const c = await takeControl(d.udid);
          if (!c.ok) throw new Error(c.reason);
          sid = c.sessionId;
          sessions.current.set(d.udid, sid);
          set(d.udid, 'install');
          await appAction(build.id, 'install', sid);
          if (launch) {
            set(d.udid, 'open');
            await appAction(build.id, 'launch', sid);
          }
          set(d.udid, 'done');
        } catch (e: any) {
          set(d.udid, 'error', plainReason(e?.message));
        } finally {
          if (sid) {
            await releaseControl(sid);
            sessions.current.delete(d.udid);
          }
        }
      }),
    );
    devices.refetch();
    toast('Install finished');
  };

  if (!group || !build) {
    return (
      <Dialog title="Install an app" onClose={onClose}>
        <p className="m-0 text-sm text-text-secondary">No build can be installed right now.</p>
      </Dialog>
    );
  }

  return (
    <Dialog
      title={running ? (finished ? 'Install finished' : 'Installing…') : 'Install an app'}
      width={600}
      onClose={onClose}
      busy={running && !finished}
      actions={
        running ? (
          <Btn type="button" variant="primary" size="lg" disabled={!finished} onClick={onClose}>
            {finished ? 'Done' : 'Installing…'}
          </Btn>
        ) : (
          <>
            <span className="tabnum mr-auto self-center text-xs text-text-muted">
              {chosen.length === 0
                ? 'Pick at least one device'
                : `${chosen.length} ${chosen.length === 1 ? 'device' : 'devices'} · each is held while it installs, then given back`}
            </span>
            <Btn type="button" variant="outline" size="lg" onClick={onClose}>
              Cancel
            </Btn>
            <Btn
              type="button"
              variant="primary"
              size="lg"
              disabled={chosen.length === 0}
              onClick={() => void go()}
            >
              Install on {chosen.length || ''} {chosen.length === 1 ? 'device' : 'devices'}
            </Btn>
          </>
        )
      }
    >
      <div className="flex items-center gap-3 rounded-card border border-line p-3">
        <AppIcon name={group.name} packageId={group.packageId} />
        {running ? (
          <div className="min-w-0 flex-1">
            <div className="text-[13px] font-medium text-ink">{group.name}</div>
            <div className="mono text-xs text-text-muted">
              {versionOf(build)} · {formatSize(build.size)}
            </div>
          </div>
        ) : (
          <div className="grid min-w-0 flex-1 gap-2 sm:grid-cols-[minmax(0,1fr)_160px]">
            <select
              aria-label="App"
              value={group.key}
              onChange={(e) => {
                const g = groups.find((x) => x.key === e.target.value)!;
                setGroupKey(g.key);
                setBuildId(g.builds[0].id);
                setPicked([]);
              }}
              style={{ ...controlStyle, width: '100%' }}
            >
              {installable.map((g) => (
                <option key={g.key} value={g.key}>
                  {g.name} · {g.platform === 'ios' ? 'iOS' : 'Android'}
                </option>
              ))}
            </select>
            <select
              aria-label="Version"
              value={build.id}
              onChange={(e) => {
                setBuildId(e.target.value);
                setPicked([]);
              }}
              style={{ ...controlStyle, width: '100%' }}
              className="mono"
            >
              {group.builds.map((b, i) => (
                <option key={b.id} value={b.id}>
                  {versionOf(b)}
                  {i === 0 ? ' · latest' : ''}
                </option>
              ))}
            </select>
          </div>
        )}
      </div>

      {running ? (
        <ul className="m-0 list-none divide-y divide-line overflow-hidden rounded-card border border-line p-0">
          {jobs.map((d) => {
            const p = progress[d.udid] ?? { stage: 'control' as Stage };
            return (
              <li key={d.udid} className="px-4 py-3">
                <div className="flex items-center gap-3">
                  {p.stage === 'done' ? (
                    <StatusDot color={STATE_COLOR.ok} size={10} />
                  ) : p.stage === 'error' ? (
                    <StatusDot color={STATE_COLOR.error} size={10} />
                  ) : (
                    <Loader2
                      size={14}
                      className="animate-spin motion-reduce:animate-none"
                      aria-hidden="true"
                    />
                  )}
                  <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">
                    {d.name}
                  </span>
                  <span
                    className="text-xs"
                    style={{
                      color:
                        p.stage === 'error'
                          ? 'var(--state-error)'
                          : p.stage === 'done'
                            ? 'var(--state-ok)'
                            : 'var(--text-muted)',
                    }}
                  >
                    {STAGE_WORD[p.stage]}
                  </span>
                </div>
                {p.message && (
                  <div
                    className="ml-7 mt-1 text-xs leading-4"
                    style={{ color: 'var(--state-error)' }}
                  >
                    {p.message}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      ) : (
        <>
          <section>
            <div className="mb-1.5 flex items-baseline justify-between">
              <h3 className="m-0 text-sm font-medium">Devices</h3>
              <span className="tabnum text-xs text-text-muted">{chosen.length} selected</span>
            </div>
            {devices.loading && list.length === 0 ? (
              <Skeleton height={48} />
            ) : list.length === 0 ? (
              <p className="m-0 text-sm text-text-muted">
                No {group.platform === 'ios' ? 'iOS' : 'Android'} device is attached.
              </p>
            ) : (
              <ul className="m-0 max-h-[260px] list-none divide-y divide-line overflow-y-auto rounded-card border border-line p-0">
                {list.map((d) => {
                  const why = blockedReason(d);
                  const on = picked.includes(d.udid) && !why;
                  return (
                    <li key={d.id}>
                      <label
                        className={`flex items-center gap-3 px-3 py-2.5 ${
                          why
                            ? 'cursor-not-allowed opacity-55'
                            : on
                              ? 'cursor-pointer bg-brand-soft'
                              : 'cursor-pointer hover:bg-inset'
                        }`}
                      >
                        <input
                          type="checkbox"
                          disabled={!!why}
                          checked={on}
                          onChange={() =>
                            setPicked((p) =>
                              p.includes(d.udid) ? p.filter((x) => x !== d.udid) : [...p, d.udid],
                            )
                          }
                          style={{ accentColor: 'var(--brand)' }}
                        />
                        <span className="grid h-8 w-8 flex-none place-items-center rounded-control border border-line bg-raised text-text-secondary">
                          <PlatformBadge os={d.platform} size={14} />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-[13px] font-medium text-ink">
                            {d.name}{' '}
                            <span className="text-xs font-normal text-text-muted">
                              {d.platform === 'ios' ? 'iOS' : 'Android'} {d.version}
                            </span>
                          </span>
                          <span className="block truncate text-xs leading-4 text-text-muted">
                            {why ??
                              `Available${d.node_host ? ` · ${d.node_host.split('.')[0]}` : ''}`}
                          </span>
                        </span>
                      </label>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
          <label className="flex cursor-pointer items-center gap-2.5 text-sm">
            <input
              type="checkbox"
              checked={launch}
              onChange={(e) => setLaunch(e.target.checked)}
              style={{ accentColor: 'var(--brand)' }}
            />
            Open the app when it is installed
          </label>
        </>
      )}
    </Dialog>
  );
}
