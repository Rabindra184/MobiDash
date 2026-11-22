import { useRef, useState } from 'react';
import {
  Btn,
  Panel,
  Tag,
  Platform as PlatformBadge,
  IconApps,
  IconDownload,
  IconPlus,
  LoadError,
  FieldError,
  EmptyState,
  Skeleton,
} from '../primitives';
import { Page, sectionStyle } from './Account';
import { fetchApps, deleteApp, uploadApp, useResource, hubFetch } from '../api';
import type { AppRecord } from '../types';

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

export const AppsScreen = () => {
  const { data: apps, refetch, loading, error } = useResource(fetchApps);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [uploadBusy, setUB] = useState(false);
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
      await uploadApp(file);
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
            note="Upload an APK or IPA so sessions can install it."
          />
        )}
        {apps.length > 0 && <AppTable rows={apps} busyId={busyId} onDelete={onDelete} />}
      </Panel>
    </Page>
  );
};

function AppTable({
  rows,
  busyId,
  onDelete,
}: {
  rows: AppRecord[];
  busyId: string | null;
  onDelete: (id: string) => void;
}) {
  const download = (id: string) => {
    // fetch+blob so the request carries the current credential (cookie, or the key header).
    hubFetch(`/apps/${encodeURIComponent(id)}/download`)
      .then((r) => (r.ok ? r.blob() : Promise.reject(new Error(`${r.status}`))))
      .then((blob) => {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        const row = rows.find((x) => x.id === id);
        a.download = row?.filename ?? id;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
      })
      .catch((err) => alert(`Download failed: ${err.message}`));
  };

  return (
    <table className="ds-table">
      <thead>
        <tr>
          <th scope="col">App</th>
          <th scope="col">Package</th>
          <th scope="col">Version</th>
          <th scope="col" className="num">
            Size
          </th>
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
                <span className="primary" style={{ color: 'var(--text-primary)' }}>
                  {a.name}
                </span>
                {a.md5 && <Tag style={{ fontFamily: 'var(--font-mono)' }}>{a.md5.slice(0, 8)}</Tag>}
              </div>
            </td>
            <td className="mono">{a.packageName ?? '—'}</td>
            <td className="mono">{a.version ?? '—'}</td>
            <td className="num">{formatSize(a.size)}</td>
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
  );
}
