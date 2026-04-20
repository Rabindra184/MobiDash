import { useRef, useState } from 'react';
import {
  Btn,
  Panel,
  Tag,
  Platform as PlatformBadge,
  IconApps,
  IconDownload,
  IconPlus,
} from '../primitives';
import { fetchApps, deleteApp, uploadApp, useResource, getApiKey } from '../api';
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
    <div style={{ flex: 1, overflow: 'auto', padding: 16 }}>
      <Panel
        title="Apps"
        subtitle={loading ? 'Loading…' : `${apps.length} uploaded`}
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
              icon={<IconPlus size={12} />}
              disabled={uploadBusy}
              onClick={() => fileRef.current?.click()}
            >
              {uploadBusy ? 'Uploading…' : 'Upload APK / IPA'}
            </Btn>
          </>
        }
      >
        {error && (
          <div style={{ padding: 16, color: 'var(--fail)', fontSize: 12 }}>
            Failed to load: {error.message}
          </div>
        )}
        {actionErr && (
          <div style={{ padding: '6px 16px', color: 'var(--fail)', fontSize: 12 }}>{actionErr}</div>
        )}
        {!loading && apps.length === 0 && (
          <div
            style={{
              padding: 24,
              color: 'var(--fg-3)',
              fontSize: 12,
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              gap: 10,
            }}
          >
            <IconApps size={24} />
            <div>No apps uploaded yet.</div>
          </div>
        )}
        {apps.length > 0 && <AppTable rows={apps} busyId={busyId} onDelete={onDelete} />}
      </Panel>
    </div>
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
  const cell: React.CSSProperties = {
    padding: '8px 12px',
    borderBottom: '1px solid var(--line-1)',
    fontSize: 12,
    color: 'var(--fg-1)',
    verticalAlign: 'middle',
  };
  const header: React.CSSProperties = {
    ...cell,
    color: 'var(--fg-3)',
    fontWeight: 500,
    background: 'var(--bg-1)',
    position: 'sticky',
    top: 0,
  };
  const key = getApiKey() ?? '';
  const download = (id: string) => {
    // Opens a download URL authenticated via header; since <a> can't attach headers,
    // use fetch+blob to honour X-Xenon-API-Key.
    fetch(`/xenon/api/apps/${encodeURIComponent(id)}/download`, {
      headers: key ? { 'X-Xenon-API-Key': key } : {},
    })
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
    <table style={{ width: '100%', borderCollapse: 'collapse' }}>
      <thead>
        <tr>
          <th style={{ ...header, textAlign: 'left' }}>App</th>
          <th style={{ ...header, textAlign: 'left' }}>Package</th>
          <th style={{ ...header, textAlign: 'left' }}>Version</th>
          <th style={{ ...header, textAlign: 'right' }}>Size</th>
          <th style={{ ...header, textAlign: 'left' }}>Uploaded</th>
          <th style={{ ...header, textAlign: 'right', width: 170 }}></th>
        </tr>
      </thead>
      <tbody>
        {rows.map((a) => (
          <tr key={a.id}>
            <td style={cell}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                {a.platform && <PlatformBadge os={a.platform} />}
                <span style={{ color: 'var(--fg-0)' }}>{a.name}</span>
                {a.md5 && (
                  <Tag tone="muted" style={{ fontFamily: 'var(--font-mono)' }}>
                    {a.md5.slice(0, 8)}
                  </Tag>
                )}
              </div>
            </td>
            <td style={{ ...cell, fontFamily: 'var(--font-mono)', color: 'var(--fg-2)' }}>
              {a.packageName ?? '—'}
            </td>
            <td style={{ ...cell, color: 'var(--fg-2)' }}>{a.version ?? '—'}</td>
            <td style={{ ...cell, textAlign: 'right', color: 'var(--fg-2)' }}>
              {formatSize(a.size)}
            </td>
            <td style={{ ...cell, color: 'var(--fg-2)' }}>{formatAge(a.createdAt)}</td>
            <td style={{ ...cell, textAlign: 'right' }}>
              <div style={{ display: 'inline-flex', gap: 6 }}>
                <Btn
                  variant="outline"
                  size="sm"
                  icon={<IconDownload size={12} />}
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
