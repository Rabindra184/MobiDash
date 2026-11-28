// Library apps on the device a control session holds: install, open, close and remove, as the
// plugin dashboard's device actions offered. Only builds for the device's platform are listed.

import { useState } from 'react';
import { Btn, Dialog, EmptyState, IconApps, LoadError, Skeleton } from '../primitives';
import { appAction, fetchApps, useResource } from '../api';
import type { AppDeviceAction } from '../api';
import { toast } from '../toast';

const DONE: Record<AppDeviceAction, string> = {
  install: 'Installed',
  uninstall: 'Removed',
  launch: 'Opened',
  terminate: 'Closed',
};

const LABEL: Record<AppDeviceAction, string> = {
  install: 'Install',
  launch: 'Open',
  terminate: 'Close',
  uninstall: 'Remove',
};
const BUSY: Record<AppDeviceAction, string> = {
  install: 'Installing…',
  launch: 'Opening…',
  terminate: 'Closing…',
  uninstall: 'Removing…',
};

export function DeviceAppsDialog({
  sessionId,
  platform,
  deviceName,
  onClose,
  onChanged,
}: {
  sessionId: string;
  platform: 'android' | 'ios';
  deviceName: string;
  onClose: () => void;
  /** After an action changed what is on screen. */
  onChanged: () => void;
}) {
  const { data, loading, error } = useResource(fetchApps, { pollMs: 0 });
  const apps = data.filter((a) => a.platform === platform);
  // One action at a time: the Node runs them in turn anyway.
  const [busy, setBusy] = useState<string | null>(null);

  const run = async (appId: string, name: string, action: AppDeviceAction) => {
    setBusy(`${appId} ${action}`);
    try {
      await appAction(appId, action, sessionId);
      toast(`${DONE[action]} ${name}`);
      onChanged();
    } catch (err: any) {
      toast(`Could not ${action} ${name}: ${err?.message ?? 'the request failed'}`, 'error');
    } finally {
      setBusy(null);
    }
  };

  return (
    <Dialog title={`Apps on ${deviceName}`} onClose={onClose} busy={!!busy} width={560}>
      {error ? (
        <LoadError error={error} />
      ) : loading && data.length === 0 ? (
        <Skeleton height={60} />
      ) : apps.length === 0 ? (
        <EmptyState
          compact
          icon={IconApps}
          title={`No ${platform === 'ios' ? 'iOS' : 'Android'} apps in the library`}
          note="Upload a build on the Apps page; it can then be installed here."
        />
      ) : (
        <ul style={{ listStyle: 'none', margin: 0, padding: 0, maxHeight: 360, overflowY: 'auto' }}>
          {apps.map((a, i) => (
            <li
              key={a.id}
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                gap: 8,
                padding: '10px 0',
                borderTop: i === 0 ? 0 : '1px solid var(--line)',
              }}
            >
              <div style={{ flex: '1 1 200px', minWidth: 0 }}>
                <div style={{ fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {a.name}
                </div>
                {/* A package id has no spaces: let it break, or it runs under the buttons. */}
                <div
                  className="mono"
                  style={{ fontSize: 12, color: 'var(--text-muted)', overflowWrap: 'anywhere' }}
                >
                  {a.packageId}
                  {a.version ? ` ${a.version}` : ''}
                </div>
              </div>
              {(['install', 'launch', 'terminate', 'uninstall'] as AppDeviceAction[]).map((act) => (
                <Btn
                  key={act}
                  type="button"
                  size="sm"
                  variant={
                    act === 'install' ? 'secondary' : act === 'uninstall' ? 'danger' : 'ghost'
                  }
                  disabled={!!busy}
                  onClick={() => void run(a.id, a.name, act)}
                >
                  {busy === `${a.id} ${act}` ? BUSY[act] : LABEL[act]}
                </Btn>
              ))}
            </li>
          ))}
        </ul>
      )}
    </Dialog>
  );
}
