// What one v1 session left behind for debugging (docs/adr/0026): its command timeline, the
// screenshots taken when a command failed or a step asked for one, the device's log and, when it
// was recorded, the video.

import { Fragment, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import {
  Btn,
  FieldError,
  IconDownload,
  Panel,
  Skeleton,
  Status,
  Toggle,
  EmptyState,
  IconTerm,
} from '../primitives';
import { sectionStyle } from './Account';
import { artifactDownloadUrl, fetchSessionArtifacts, fetchSessionTimeline } from '../api';
import type { SessionArtifact, TimelineEntry, V1Session } from '../types';
import { relTime } from '../format';
import { NetworkPanel } from './NetworkPanel';
import { SessionPerformance } from './SessionPerformance';
import { BugReportButtons, SessionFailure } from './SessionFailure';

const POLL_MS = 3_000;

export const sectionHead = (title: string, note?: ReactNode) => (
  <div style={{ display: 'flex', alignItems: 'baseline', gap: 12, margin: '0 0 8px' }}>
    <h3 style={{ margin: 0, fontSize: 14, lineHeight: '20px', fontWeight: 600 }}>{title}</h3>
    {note && <span style={{ color: 'var(--text-muted)', fontSize: 12 }}>{note}</span>}
  </div>
);

export function formatSize(bytes: number): string {
  if (bytes >= 1024 ** 3) return (bytes / 1024 ** 3).toFixed(2) + ' GB';
  if (bytes >= 1024 ** 2) return (bytes / 1024 ** 2).toFixed(1) + ' MB';
  if (bytes >= 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return bytes + ' B';
}

/** Seconds since the session's first entry, e.g. `+12.3 s`. */
const offset = (at: string, start: number) => {
  const s = (Date.parse(at) - start) / 1000;
  return `+${s < 100 ? s.toFixed(1) : Math.round(s)} s`;
};

const failed = (e: TimelineEntry) =>
  (e.kind === 'command' && (e.status ?? 0) >= 400) || (e.kind === 'status' && e.name === 'failed');

/** Result of one entry: a dot and a word, never color alone. */
function Result({ entry }: { entry: TimelineEntry }) {
  if (entry.kind === 'step') return <span style={{ color: 'var(--text-muted)' }}>Step</span>;
  if (entry.kind === 'note') return <span style={{ color: 'var(--text-muted)' }}>Note</span>;
  if (entry.kind === 'heal')
    return (
      <Status tone="warn" size="sm">
        Healed
      </Status>
    );
  if (entry.kind === 'status') {
    if (entry.name === 'passed')
      return (
        <Status tone="ok" size="sm">
          Test passed
        </Status>
      );
    if (entry.name === 'failed')
      return (
        <Status tone="error" size="sm">
          Test failed
        </Status>
      );
    return (
      <Status tone="off" size="sm">
        Ended
      </Status>
    );
  }
  const ok = (entry.status ?? 0) < 400;
  return (
    <Status tone={ok ? 'ok' : 'error'} size="sm">
      <span className="tabnum">{entry.status ?? '—'}</span>
      {!ok && entry.error && <span className="mono">{entry.error}</span>}
    </Status>
  );
}

/** A screenshot artifact shown inline from a short-lived signed link. */
function Shot({ id, label }: { id: string; label: string }) {
  const [src, setSrc] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    artifactDownloadUrl(id)
      .then((url) => live && setSrc(url))
      .catch((err) => live && setFailure(err?.message ?? 'Could not open the screenshot'));
    return () => {
      live = false;
    };
  }, [id]);
  if (failure) return <FieldError>{failure}</FieldError>;
  if (!src) return <Skeleton height={240} />;
  return (
    <img
      src={src}
      alt={label}
      style={{
        display: 'block',
        maxHeight: '60vh',
        maxWidth: '100%',
        border: '1px solid var(--line)',
        borderRadius: 6,
        background: 'var(--surface-inset)',
      }}
    />
  );
}

export function SessionEvidence({
  session,
  onClose,
  recording,
}: {
  session: V1Session;
  onClose: () => void;
  /** The recording player, when the session was recorded. */
  recording?: ReactNode;
}) {
  const [entries, setEntries] = useState<TimelineEntry[] | null>(null);
  const [logs, setLogs] = useState<SessionArtifact[] | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [onlyFailures, setOnlyFailures] = useState(false);
  const [openShot, setOpenShot] = useState<string | null>(null);
  const running = session.status === 'running';

  useEffect(() => {
    let live = true;
    const load = () =>
      Promise.all([
        // A session the legacy path ran has no request row, so no timeline: that is empty, not
        // an error.
        fetchSessionTimeline(session.id).catch((err) => {
          if ((err as { status?: number })?.status === 404) return [];
          throw err;
        }),
        fetchSessionArtifacts(session.id, 'device_log'),
      ])
        .then(([timeline, deviceLogs]) => {
          if (!live) return;
          setEntries(timeline);
          setLogs(deviceLogs);
          setFailure(null);
        })
        .catch((err) => live && setFailure(err?.message ?? 'Could not load the timeline'));
    void load();
    // A running session grows; its device log and last screenshots arrive just after it ends.
    const timer = running ? setInterval(load, POLL_MS) : null;
    return () => {
      live = false;
      if (timer) clearInterval(timer);
    };
  }, [session.id, running]);

  const start = entries && entries.length > 0 ? Date.parse(entries[0].at) : 0;
  const shown = useMemo(
    () => (entries ?? []).filter((e) => !onlyFailures || failed(e) || e.kind !== 'command'),
    [entries, onlyFailures],
  );
  const failures = (entries ?? []).filter((e) => e.kind === 'command' && failed(e)).length;

  const download = (id: string) =>
    artifactDownloadUrl(id)
      .then((url) => {
        window.location.href = url;
      })
      .catch((err) => setFailure(err?.message ?? 'Download failed'));

  return (
    <Panel
      title={session.name ?? `Session ${session.id.slice(0, 8)}`}
      subtitle={`${session.deviceName ?? session.udid} · ${relTime(session.startedAt)}`}
      style={sectionStyle}
      right={
        <Btn variant="ghost" size="sm" onClick={onClose}>
          Close
        </Btn>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
        {failure && <FieldError>{failure}</FieldError>}

        <SessionFailure sessionId={session.id} failed={session.status === 'failed'} />

        <section aria-label="Command timeline">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            {sectionHead(
              'Command timeline',
              entries
                ? `${entries.filter((e) => e.kind === 'command').length} commands · ${failures} failed`
                : undefined,
            )}
            <Toggle
              checked={onlyFailures}
              onChange={setOnlyFailures}
              label="Failures and steps only"
            />
          </div>
          {entries === null && !failure && <Skeleton height={20} />}
          {entries !== null && entries.length === 0 && (
            <EmptyState
              icon={IconTerm}
              title="No commands recorded"
              note="Sessions run through /wd/hub record every WebDriver command here."
            />
          )}
          {shown.length > 0 && (
            <div style={{ overflowX: 'auto', border: '1px solid var(--line)', borderRadius: 6 }}>
              <table className="ds-table">
                <thead>
                  <tr>
                    <th scope="col" className="num">
                      #
                    </th>
                    <th scope="col">Time</th>
                    <th scope="col">Command</th>
                    <th scope="col">Result</th>
                    <th scope="col" className="num">
                      Took
                    </th>
                    <th scope="col">Evidence</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map((e) => (
                    <Fragment key={e.id}>
                      <tr title={`Command id ${e.id}`}>
                        <td className="num tabnum" style={{ color: 'var(--text-muted)' }}>
                          {e.seq}
                        </td>
                        <td className="mono" style={{ whiteSpace: 'nowrap' }}>
                          {offset(e.at, start)}
                        </td>
                        <td>
                          <span
                            style={{
                              color: 'var(--text-primary)',
                              fontWeight: e.kind === 'step' ? 600 : 400,
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {e.kind === 'status' && e.name !== 'session ended'
                              ? 'Test verdict'
                              : e.name}
                          </span>
                          {e.detail && (
                            <span
                              className="mono"
                              style={{ color: 'var(--text-secondary)', marginLeft: 8 }}
                            >
                              {e.detail}
                            </span>
                          )}
                          {e.message && (
                            <div
                              className="mono"
                              style={{
                                color: 'var(--text-muted)',
                                fontSize: 12,
                                marginTop: 2,
                                whiteSpace: 'pre-wrap',
                                wordBreak: 'break-word',
                                maxWidth: 640,
                              }}
                            >
                              {e.message}
                            </div>
                          )}
                          {failed(e) && e.kind === 'command' && (
                            <div style={{ color: 'var(--text-muted)', fontSize: 12, marginTop: 2 }}>
                              Command id{' '}
                              <span className="mono" style={{ userSelect: 'all' }}>
                                {e.id}
                              </span>
                            </div>
                          )}
                        </td>
                        <td style={{ whiteSpace: 'nowrap' }}>
                          <Result entry={e} />
                        </td>
                        <td className="num tabnum" style={{ whiteSpace: 'nowrap' }}>
                          {e.kind === 'command' ? `${e.durationMs} ms` : '—'}
                        </td>
                        <td className="actions">
                          {e.screenshotArtifactId && (
                            <Btn
                              variant="outline"
                              size="sm"
                              active={openShot === e.id}
                              aria-expanded={openShot === e.id}
                              onClick={() => setOpenShot(openShot === e.id ? null : e.id)}
                            >
                              Screenshot
                            </Btn>
                          )}
                        </td>
                      </tr>
                      {openShot === e.id && e.screenshotArtifactId && (
                        <tr>
                          <td colSpan={6} style={{ background: 'var(--surface-inset)' }}>
                            <Shot id={e.screenshotArtifactId} label={`Screen at ${e.name}`} />
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {shown.length > 0 && (
            <p style={{ margin: '8px 0 0', color: 'var(--text-muted)', fontSize: 12 }}>
              Each reply carries its command id as <span className="mono">X-Xenon-Command-Id</span>;
              a failed command shows it, and any row shows it on hover.
            </p>
          )}
        </section>

        <section aria-label="Device logs">
          {sectionHead('Device log')}
          {logs === null && !failure && <Skeleton height={20} />}
          {logs !== null && logs.length === 0 && (
            <p style={{ margin: 0, color: 'var(--text-secondary)' }}>
              {running
                ? 'The device log is stored when the session ends.'
                : 'No device log has arrived for this session. It is uploaded shortly after the session ends, unless the session turned it off (xenon:deviceLogs).'}
            </p>
          )}
          {logs !== null && logs.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {logs.map((l) => (
                <div key={l.id} style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                  <span className="mono">{l.name}</span>
                  <span className="tabnum" style={{ color: 'var(--text-muted)' }}>
                    {formatSize(l.size)}
                  </span>
                  <Btn
                    variant="outline"
                    size="sm"
                    icon={<IconDownload size={16} />}
                    onClick={() => void download(l.id)}
                  >
                    Download
                  </Btn>
                </div>
              ))}
            </div>
          )}
        </section>

        <NetworkPanel sessionId={session.id} running={running} />

        <SessionPerformance sessionId={session.id} running={running} />

        {!running && <BugReportButtons sessionId={session.id} />}

        {recording && (
          <section aria-label="Recording">
            {sectionHead('Recording')}
            {recording}
          </section>
        )}
      </div>
    </Panel>
  );
}
