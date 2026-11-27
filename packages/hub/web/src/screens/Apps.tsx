import { useRef, useState } from 'react';
import {
  Btn,
  Panel,
  Platform as PlatformBadge,
  IconApps,
  IconDownload,
  IconPlus,
  LoadError,
  FieldError,
  EmptyState,
  Skeleton,
} from '../primitives';
import { Page, compactFieldStyle, sectionStyle } from './Account';
import { fetchApps, deleteApp, uploadApp, useResource, appDownloadUrl, fetchTeams } from '../api';
import type { AppRecord, AppSigning } from '../types';

function formatSize(bytes: number): string {
  if (bytes >= 1024 ** 3) return (bytes / 1024 ** 3).toFixed(2) + ' GB';
  if (bytes >= 1024 ** 2) return (bytes / 1024 ** 2).toFixed(1) + ' MB';
  if (bytes >= 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return bytes + ' B';
}

function formatAge(ts: number): string {
  const s = Math.floor((Date.now() - ts) / 1000);
  if (s < 60) return s + 's ago';
  if (s < 3600) return Math.floor(s / 60) + 'm ago';
  if (s < 86_400) return Math.floor(s / 3600) + 'h ago';
  return Math.floor(s / 86_400) + 'd ago';
}

const PROFILE_KIND: Record<string, string> = {
  development: 'Development',
  ad_hoc: 'Ad hoc',
  enterprise: 'Enterprise',
  app_store: 'App Store',
};

/** One line on how the app is signed; an expired iOS profile is called out in words and color. */
function SigningCell({ signing }: { signing: AppSigning | null }) {
  if (!signing) return <span style={{ color: 'var(--text-muted)' }}>—</span>;
  if (signing.platform === 'android') {
    return <span className="mono">{signing.schemes.join(', ')}</span>;
  }
  const { profile } = signing;
  const expired = Date.parse(profile.expiresAt) <= Date.now();
  const devices =
    profile.devices === 'all'
      ? 'any device'
      : `${profile.devices.length} device${profile.devices.length === 1 ? '' : 's'}`;
  const until = new Date(profile.expiresAt).toLocaleDateString();
  return (
    <span title={profile.name ?? undefined} style={{ whiteSpace: 'nowrap' }}>
      {PROFILE_KIND[profile.kind] ?? profile.kind} · {devices} ·{' '}
      {expired ? (
        <span style={{ color: 'var(--state-error)' }}>expired {until}</span>
      ) : (
        <span className="tabnum">until {until}</span>
      )}
    </span>
  );
}

export const AppsScreen = () => {
  const { data: apps, refetch, loading, error } = useResource(fetchApps);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [uploadBusy, setUB] = useState(false);
  const [uploadTeam, setUploadTeam] = useState('');
  const teams = useResource(fetchTeams, { pollMs: 0 });
  const [actionErr, setAErr] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const onDelete = async (id: string) => {
    setBusyId(id);
    setAErr(null);
    try {
      await deleteApp(id);
      refetch();
    } catch (err: any) {
      setAErr(err?.message ?? 'Delete failed');
    } finally {
      setBusyId(null);
    }
  };

  const onUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setUB(true);
    setAErr(null);
    try {
      await uploadApp(file, uploadTeam || undefined);
      refetch();
    } catch (err: any) {
      setAErr(err?.message ?? 'Upload failed');
    } finally {
      setUB(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  return (
    <Page title="Apps">
      <Panel
        title="Uploaded apps"
        subtitle={loading ? 'Loading…' : `${apps.length} uploaded`}
        style={sectionStyle}
        noPad
        right={
          <>
            {teams.data.length > 0 && (
              <select
                aria-label="Who the upload is for"
                value={uploadTeam}
                onChange={(e) => setUploadTeam(e.target.value)}
                style={{ ...compactFieldStyle, marginRight: 8 }}
              >
                <option value="">For everyone</option>
                {teams.data.map((t) => (
                  <option key={t.id} value={t.id}>
                    For {t.name} only
                  </option>
                ))}
              </select>
            )}
            <input
              ref={fileRef}
              type="file"
              accept=".apk,.ipa"
              style={{ display: 'none' }}
              onChange={onUpload}
            />
            <Btn
              variant="primary"
              size="sm"
              icon={<IconPlus size={16} />}
              disabled={uploadBusy}
              onClick={() => fileRef.current?.click()}
            >
              {uploadBusy ? 'Uploading…' : 'Upload APK / IPA'}
            </Btn>
          </>
        }
      >
        {error && <LoadError error={error} />}
        {actionErr && (
          <div style={{ padding: '12px 20px', borderBottom: '1px solid var(--line)' }}>
            <FieldError>{actionErr}</FieldError>
          </div>
        )}
        {loading && apps.length === 0 && (
          <div
            aria-busy="true"
            aria-label="Loading apps"
            style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: 20 }}
          >
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} height={20} />
            ))}
          </div>
        )}
        {!loading && apps.length === 0 && (
          <EmptyState
            icon={IconApps}
            title="No apps uploaded yet"
            note="Upload an APK or IPA once; install it on any device your session holds."
          />
        )}
        {apps.length > 0 && (
          <AppTable
            rows={apps}
            busyId={busyId}
            onDelete={onDelete}
            teamName={(id) => teams.data.find((t) => t.id === id)?.name ?? 'A team'}
          />
        )}
      </Panel>
    </Page>
  );
};

function AppTable({
  rows,
  busyId,
  onDelete,
  teamName,
}: {
  rows: AppRecord[];
  busyId: string | null;
  onDelete: (id: string) => void;
  teamName: (id: string) => string;
}) {
  const download = (id: string) => {
    // A 60-second signed link straight to storage; the browser saves it (Content-Disposition).
    appDownloadUrl(id)
      .then((url) => {
        window.location.href = url;
      })
      .catch((err) => alert(`Download failed: ${err.message}`));
  };

  return (
    <div style={{ overflowX: 'auto' }}>
      <table className="ds-table">
        <thead>
          <tr>
            <th scope="col">App</th>
            <th scope="col">Package</th>
            <th scope="col">Version</th>
            <th scope="col">Signing</th>
            <th scope="col" className="num">
              Size
            </th>
            <th scope="col">Team</th>
            <th scope="col">Uploaded</th>
            <th scope="col" style={{ width: 200 }}>
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((a) => (
            <tr key={a.id}>
              <td>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  {a.platform && <PlatformBadge os={a.platform} size={14} />}
                  <span
                    className="primary"
                    style={{ color: 'var(--text-primary)', whiteSpace: 'nowrap' }}
                  >
                    {a.name}
                  </span>
                  <span
                    className="mono"
                    title={`SHA-256 ${a.sha256}`}
                    style={{ color: 'var(--text-muted)' }}
                  >
                    {a.sha256.slice(0, 8)}
                  </span>
                </div>
              </td>
              <td className="mono">{a.packageId}</td>
              <td className="mono" style={{ whiteSpace: 'nowrap' }}>
                {a.version ?? '—'}
                {a.buildNumber && a.buildNumber !== a.version ? ` (${a.buildNumber})` : ''}
              </td>
              <td>
                <SigningCell signing={a.signing} />
              </td>
              <td className="num" style={{ whiteSpace: 'nowrap' }}>
                {formatSize(a.size)}
              </td>
              <td style={{ whiteSpace: 'nowrap' }}>
                {a.teamId ? (
                  teamName(a.teamId)
                ) : (
                  <span style={{ color: 'var(--text-muted)' }}>Everyone</span>
                )}
              </td>
              <td className="tabnum" style={{ whiteSpace: 'nowrap' }}>
                {formatAge(a.createdAt)}
              </td>
              <td className="actions">
                <div style={{ display: 'inline-flex', gap: 8 }}>
                  <Btn
                    variant="outline"
                    size="sm"
                    icon={<IconDownload size={16} />}
                    onClick={() => download(a.id)}
                  >
                    Download
                  </Btn>
                  <Btn
                    variant="danger"
                    size="sm"
                    disabled={busyId === a.id}
                    onClick={() => onDelete(a.id)}
                  >
                    {busyId === a.id ? '…' : 'Delete'}
                  </Btn>
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
