// The organisation's sessions on the v1 API, and what one of them left behind: its command
// timeline, screenshots, device log (docs/adr/0026) and recording (ADR-0018).

import { useState } from 'react';
import {
  Btn,
  Panel,
  Platform as PlatformBadge,
  StatusBadge,
  IconPlay,
  IconVideo,
  LoadError,
  EmptyState,
  Skeleton,
} from '../primitives';
import { Page, sectionStyle } from './Account';
import { SessionEvidence } from './SessionEvidence';
import { fetchV1Sessions, useResource } from '../api';
import type { V1Session } from '../types';
import { formatDur, relTime } from '../format';

const titleOf = (s: V1Session) => s.name ?? s.id.slice(0, 8);

export const RecordingsScreen = () => {
  const { data: sessions, loading, error } = useResource(fetchV1Sessions);
  const [openId, setOpenId] = useState<string | null>(null);
  const open = sessions.find((s) => s.id === openId) ?? null;
  const recorded = sessions.filter((s) => s.recording).length;

  return (
    <Page title="Runs">
      {open && (
        <SessionEvidence
          key={open.id}
          session={open}
          onClose={() => setOpenId(null)}
          recording={open.recording ? <Player session={open} /> : undefined}
        />
      )}
      <Panel
        title="Sessions"
        subtitle={
          loading && sessions.length === 0
            ? 'Loading…'
            : `${sessions.length} most recent · ${recorded} recorded`
        }
        style={sectionStyle}
        noPad
      >
        {error && <LoadError error={error} />}
        {loading && sessions.length === 0 && (
          <div
            aria-busy="true"
            aria-label="Loading sessions"
            style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: 20 }}
          >
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} height={20} />
            ))}
          </div>
        )}
        {!loading && !error && sessions.length === 0 && (
          <EmptyState
            icon={IconVideo}
            title="No sessions yet"
            note="Sessions appear here once they start, with their command timeline, screenshots and device log. A session is also recorded when it sets the capability xenon:record to true."
          />
        )}
        {sessions.length > 0 && (
          <div style={{ overflowX: 'auto' }}>
            <table className="ds-table">
              <thead>
                <tr>
                  <th scope="col">Session</th>
                  <th scope="col">Device</th>
                  <th scope="col">Status</th>
                  <th scope="col">Started</th>
                  <th scope="col" className="num">
                    Length
                  </th>
                  <th scope="col">Recording</th>
                  <th scope="col" style={{ width: 120 }}>
                    <span className="sr-only">Evidence</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {sessions.map((s) => (
                  <tr key={s.id}>
                    <td>
                      <button
                        type="button"
                        onClick={() => setOpenId(s.id)}
                        // A session without a name is shown by its id, which is machine text.
                        className={s.name ? 'primary' : 'primary mono'}
                        title={s.name ? `Open ${s.name}` : s.id}
                        style={{
                          color: 'var(--text-primary)',
                          whiteSpace: 'nowrap',
                          background: 'none',
                          border: 0,
                          padding: 0,
                          font: 'inherit',
                          cursor: 'pointer',
                          textAlign: 'left',
                        }}
                      >
                        {titleOf(s)}
                      </button>
                      {s.name && (
                        <span
                          className="mono"
                          title={s.id}
                          style={{ color: 'var(--text-muted)', marginLeft: 8 }}
                        >
                          {s.id.slice(0, 8)}
                        </span>
                      )}
                    </td>
                    <td>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <PlatformBadge os={s.platform} size={14} />
                        <span style={{ whiteSpace: 'nowrap' }}>{s.deviceName ?? s.udid}</span>
                      </div>
                    </td>
                    <td>
                      <StatusBadge status={s.status} size="sm" />
                    </td>
                    <td className="tabnum" style={{ whiteSpace: 'nowrap' }}>
                      {relTime(s.startedAt)}
                    </td>
                    <td className="num" style={{ whiteSpace: 'nowrap' }}>
                      {s.endedAt ? formatDur(s.endedAt - s.startedAt) : '—'}
                    </td>
                    <td style={{ color: s.recording ? undefined : 'var(--text-muted)' }}>
                      {s.recording ? 'Recorded' : 'Not recorded'}
                    </td>
                    <td className="actions">
                      <Btn
                        variant="outline"
                        size="sm"
                        icon={s.recording ? <IconPlay size={16} /> : undefined}
                        active={openId === s.id}
                        onClick={() => setOpenId(s.id)}
                      >
                        Open
                      </Btn>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </Page>
  );
};

/** The recording of one session, with its marks and bookmarks (docs/adr/0037). */
import { Player } from './RecordingPlayer';

export { Player };
