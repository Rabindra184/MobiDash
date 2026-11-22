// The organisation's sessions on the v1 API, and the recording of one of them (ADR-0018).

import { useEffect, useRef, useState } from 'react';
import {
  Btn,
  Panel,
  Platform as PlatformBadge,
  StatusBadge,
  IconDownload,
  IconPlay,
  IconVideo,
  LoadError,
  FieldError,
  EmptyState,
  Skeleton,
} from '../primitives';
import { Page, sectionStyle } from './Account';
import { artifactDownloadUrl, fetchSessionRecordings, fetchV1Sessions, useResource } from '../api';
import type { RecordingFile, V1Session } from '../types';
import { formatDur, relTime } from '../format';

function formatSize(bytes: number): string {
  if (bytes >= 1024 ** 3) return (bytes / 1024 ** 3).toFixed(2) + ' GB';
  if (bytes >= 1024 ** 2) return (bytes / 1024 ** 2).toFixed(1) + ' MB';
  if (bytes >= 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return bytes + ' B';
}

const titleOf = (s: V1Session) => s.name ?? s.id.slice(0, 8);

export const RecordingsScreen = () => {
  const { data: sessions, loading, error } = useResource(fetchV1Sessions);
  const [openId, setOpenId] = useState<string | null>(null);
  const open = sessions.find((s) => s.id === openId) ?? null;
  const recorded = sessions.filter((s) => s.recording).length;

  return (
    <Page title="Recordings">
      {open && <Player key={open.id} session={open} onClose={() => setOpenId(null)} />}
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
            note="A session is recorded when it is created with the capability xenon:record set to true."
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
                  <th scope="col" style={{ width: 160 }}>
                    Recording
                  </th>
                </tr>
              </thead>
              <tbody>
                {sessions.map((s) => (
                  <tr key={s.id}>
                    <td>
                      <span
                        // A session without a name is shown by its id, which is machine text.
                        className={s.name ? 'primary' : 'primary mono'}
                        title={s.name ? undefined : s.id}
                        style={{ color: 'var(--text-primary)', whiteSpace: 'nowrap' }}
                      >
                        {titleOf(s)}
                      </span>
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
                    <td className="actions">
                      {s.recording ? (
                        <Btn
                          variant="outline"
                          size="sm"
                          icon={<IconPlay size={16} />}
                          onClick={() => setOpenId(s.id)}
                        >
                          Watch
                        </Btn>
                      ) : (
                        <span style={{ color: 'var(--text-muted)' }}>Not recorded</span>
                      )}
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

/** The recording of one session: its files (one per device orientation) and a player. */
function Player({ session, onClose }: { session: V1Session; onClose: () => void }) {
  const [files, setFiles] = useState<RecordingFile[] | null>(null);
  const [part, setPart] = useState(0);
  const [src, setSrc] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const video = useRef<HTMLVideoElement>(null);
  /** Where playback was when the signed link ran out, to carry on from there with a new one. */
  const resumeAt = useRef(0);
  const resumePlaying = useRef(false);
  const renewed = useRef(0);

  useEffect(() => {
    let live = true;
    fetchSessionRecordings(session.id)
      .then((found) => live && setFiles(found))
      .catch((err) => live && setFailure(err?.message ?? 'Could not load the recording'));
    return () => {
      live = false;
    };
    // A running session's recording arrives after it ends: look again when its status changes.
  }, [session.id, session.status]);

  const file = files?.[part] ?? null;
  useEffect(() => {
    if (!file) return;
    let live = true;
    setSrc(null);
    resumeAt.current = 0;
    artifactDownloadUrl(file.id)
      .then((url) => live && setSrc(url))
      .catch((err) => live && setFailure(err?.message ?? 'Could not open the recording'));
    return () => {
      live = false;
    };
  }, [file?.id]);

  // The link to storage is short-lived. When the player fails on it (a seek after it expired),
  // get a new one and carry on from the same moment; give up if that keeps failing.
  const onVideoError = () => {
    if (!file) return;
    const now = Date.now();
    if (now - renewed.current < 5000) {
      setFailure('The recording could not be played.');
      return;
    }
    renewed.current = now;
    resumeAt.current = video.current?.currentTime ?? 0;
    resumePlaying.current = video.current ? !video.current.paused : false;
    artifactDownloadUrl(file.id)
      .then(setSrc)
      .catch((err) => setFailure(err?.message ?? 'Could not open the recording'));
  };

  const download = () => {
    if (!file) return;
    artifactDownloadUrl(file.id)
      .then((url) => {
        window.location.href = url;
      })
      .catch((err) => setFailure(err?.message ?? 'Download failed'));
  };

  return (
    <Panel
      title={session.name ?? `Session ${session.id.slice(0, 8)}`}
      subtitle={`${session.deviceName ?? session.udid} · ${relTime(session.startedAt)}`}
      style={sectionStyle}
      right={
        <>
          {file && (
            <Btn variant="outline" size="sm" icon={<IconDownload size={16} />} onClick={download}>
              Download
            </Btn>
          )}
          <Btn variant="ghost" size="sm" onClick={onClose}>
            Close
          </Btn>
        </>
      }
    >
      {failure && <FieldError>{failure}</FieldError>}
      {!failure && files === null && <Skeleton height={20} />}
      {!failure && files !== null && files.length === 0 && (
        <p style={{ margin: 0, color: 'var(--text-secondary)' }}>
          {session.status === 'running'
            ? 'The recording is stored when the session ends.'
            : 'No recording has arrived for this session. It is uploaded shortly after the session ends; a session with nothing on screen leaves none.'}
        </p>
      )}
      {!failure && files !== null && files.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {files.length > 1 && (
            <div role="group" aria-label="Parts" style={{ display: 'flex', gap: 8 }}>
              {files.map((f, i) => (
                <Btn
                  key={f.id}
                  variant="outline"
                  active={i === part}
                  size="sm"
                  onClick={() => setPart(i)}
                >
                  Part {i + 1}
                </Btn>
              ))}
            </div>
          )}
          {src ? (
            <video
              ref={video}
              key={file?.id}
              src={src}
              controls
              playsInline
              preload="metadata"
              aria-label={`Recording of ${session.name ?? session.id}`}
              onLoadedMetadata={(e) => {
                if (resumeAt.current > 0) e.currentTarget.currentTime = resumeAt.current;
                if (resumePlaying.current) void e.currentTarget.play().catch(() => undefined);
                resumePlaying.current = false;
              }}
              onError={onVideoError}
              style={{
                display: 'block',
                maxHeight: '70vh',
                maxWidth: '100%',
                alignSelf: 'flex-start',
                background: 'var(--surface-inset)',
                border: '1px solid var(--line)',
                borderRadius: 6,
              }}
            />
          ) : (
            <Skeleton height={240} />
          )}
          {file && (
            <span className="tabnum" style={{ color: 'var(--text-muted)', fontSize: 12 }}>
              <span className="mono">{file.name}</span> · {formatSize(file.size)}
              {files.length > 1 && ' · a new part starts when the device rotates'}
            </span>
          )}
        </div>
      )}
    </Panel>
  );
}
