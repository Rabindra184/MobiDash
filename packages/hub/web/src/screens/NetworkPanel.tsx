// A session's captured network traffic (docs/adr/0034), from the plugin dashboard's network panel:
// the requests the app made through `xenon:networkCapture`, filterable, with headers and bodies
// on demand. The HAR is read through the Hub (`/v1/artifacts/:id/har`); only a member with
// `devices:control` sees the section, as only they may read a capture.

import { Fragment, useEffect, useMemo, useState } from 'react';
import { Btn, FieldError, IconDownload, Input, IconSearch, Status, Toggle } from '../primitives';
import type { StateTone } from '../primitives';
import { artifactDownloadUrl, fetchHar, fetchSessionArtifacts } from '../api';
import type { SessionArtifact } from '../types';
import { harFailed, harMatches, harRows } from '../har';
import type { HarRow } from '../har';
import { formatSize, sectionHead } from './SessionEvidence';
import { useMe } from '../LoginGate';

/** Rows drawn at once; a filter narrows a longer capture. */
const MAX_ROWS = 500;
/** A body longer than this is cut when shown (it is whole in the downloaded file). */
const MAX_BODY_CHARS = 20_000;

const statusTone = (r: HarRow): StateTone =>
  // A working pass-through tunnel is grey (content not seen), a refusal a warning.
  r.passthrough && !r.failure
    ? 'off'
    : r.failure === 'not_decrypted'
      ? 'warn'
      : r.status === 0 || r.status >= 500
        ? 'error'
        : r.status >= 400
          ? 'warn'
          : r.status >= 300
            ? 'off'
            : 'ok';

/** How often a running session's captures are looked for: the Node uploads one at the end. */
const POLL_MS = 5_000;

export function NetworkPanel({ sessionId, running }: { sessionId: string; running: boolean }) {
  const { can } = useMe();
  const allowed = can('devices:control');
  const [captures, setCaptures] = useState<SessionArtifact[] | null>(null);
  const [rows, setRows] = useState<HarRow[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const [onlyFailed, setOnlyFailed] = useState(false);
  const [open, setOpen] = useState<number | null>(null);

  useEffect(() => {
    if (!allowed) return;
    let live = true;
    const load = () =>
      fetchSessionArtifacts(sessionId, 'network_capture')
        .then((items) => live && setCaptures(items))
        .catch(() => live && setCaptures((c) => c ?? []));
    void load();
    // A running session's capture arrives as it ends; one more look after it ended catches it.
    const timer = running ? setInterval(load, POLL_MS) : null;
    return () => {
      live = false;
      if (timer) clearInterval(timer);
    };
  }, [sessionId, allowed, running]);

  const capture = captures?.[captures.length - 1] ?? null;
  const show = async () => {
    if (!capture) return;
    setLoading(true);
    setError(null);
    try {
      setRows(harRows(await fetchHar(capture.id)));
    } catch (err: any) {
      setError(
        err?.status === 413
          ? 'This capture is too large to show here. Download it and open it in a HAR viewer.'
          : `Could not read the capture: ${err?.message ?? 'the request failed'}`,
      );
    } finally {
      setLoading(false);
    }
  };
  const download = () =>
    capture &&
    artifactDownloadUrl(capture.id)
      .then((url) => {
        window.location.href = url;
      })
      .catch((err) => setError(err?.message ?? 'Download failed'));

  const shown = useMemo(
    () => (rows ?? []).filter((r) => (!onlyFailed || harFailed(r)) && harMatches(r, q)),
    [rows, onlyFailed, q],
  );

  // Nothing to say when the session captured nothing, or the viewer may not read captures.
  if (!allowed || !capture) return null;
  const failedCount = (rows ?? []).filter(harFailed).length;

  return (
    <section aria-label="Network traffic">
      {sectionHead(
        'Network traffic',
        rows
          ? `${rows.length} ${rows.length === 1 ? 'request' : 'requests'} · ${failedCount} failed`
          : `${formatSize(capture.size)} captured`,
      )}
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
        {!rows && (
          <Btn variant="secondary" size="sm" onClick={() => void show()} disabled={loading}>
            {loading ? 'Reading…' : 'Show requests'}
          </Btn>
        )}
        {rows && (
          <>
            <Input
              placeholder="Filter by method, URL, status or type"
              icon={<IconSearch size={14} />}
              value={q}
              onChange={(e) => setQ(e.target.value)}
              style={{ flex: '1 1 240px', maxWidth: 360 }}
            />
            <Toggle checked={onlyFailed} onChange={setOnlyFailed} label="Failed only" />
          </>
        )}
        <span style={{ marginLeft: 'auto' }}>
          <Btn variant="ghost" size="sm" icon={<IconDownload size={14} />} onClick={download}>
            Download HAR
          </Btn>
        </span>
      </div>
      {error && (
        <div style={{ marginTop: 8 }}>
          <FieldError>{error}</FieldError>
        </div>
      )}
      {rows && rows.length === 0 && (
        <p style={{ color: 'var(--text-muted)', margin: '8px 0 0' }}>
          The capture holds no requests.
        </p>
      )}
      {rows && rows.length > 0 && (
        <div
          style={{
            marginTop: 8,
            overflowX: 'auto',
            border: '1px solid var(--line)',
            borderRadius: 6,
          }}
        >
          <table className="ds-table">
            <thead>
              <tr>
                <th scope="col">Status</th>
                <th scope="col">Method</th>
                <th scope="col">URL</th>
                <th scope="col">Type</th>
                <th scope="col" className="num">
                  Size
                </th>
                <th scope="col" className="num">
                  Time
                </th>
              </tr>
            </thead>
            <tbody>
              {shown.slice(0, MAX_ROWS).map((r) => (
                <Fragment key={r.index}>
                  <tr
                    onClick={() => setOpen(open === r.index ? null : r.index)}
                    style={{ cursor: 'pointer' }}
                  >
                    <td style={{ whiteSpace: 'nowrap' }}>
                      <button
                        type="button"
                        aria-expanded={open === r.index}
                        aria-label={`${open === r.index ? 'Hide' : 'Show'} details of ${r.method} ${r.url}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          setOpen(open === r.index ? null : r.index);
                        }}
                      >
                        <Status tone={statusTone(r)} size="sm">
                          {r.passthrough && !r.failure
                            ? 'Passed through'
                            : r.failure === 'not_decrypted'
                              ? 'Not decrypted'
                              : r.status === 0
                                ? 'No response'
                                : r.status}
                        </Status>
                      </button>
                    </td>
                    <td className="mono">{r.method}</td>
                    <td className="mono" style={{ maxWidth: 520, wordBreak: 'break-all' }}>
                      <span style={{ color: 'var(--text-muted)' }}>{r.host}</span>
                      <span className="primary">{r.path}</span>
                    </td>
                    <td style={{ whiteSpace: 'nowrap' }}>{r.mimeType || '—'}</td>
                    <td className="num">{r.size === null ? '—' : formatSize(r.size)}</td>
                    <td className="num">
                      {r.timeMs === null ? '—' : `${Math.round(r.timeMs)} ms`}
                    </td>
                  </tr>
                  {open === r.index && (
                    <tr>
                      <td colSpan={6} style={{ background: 'var(--surface-inset)' }}>
                        <ExchangeDetail r={r} />
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
          {shown.length > MAX_ROWS && (
            <p style={{ color: 'var(--text-muted)', margin: 8, fontSize: 12 }}>
              Showing the first {MAX_ROWS} of {shown.length}. Filter to narrow them down.
            </p>
          )}
          {shown.length === 0 && (
            <p style={{ color: 'var(--text-muted)', margin: 8 }}>No request matches the filter.</p>
          )}
        </div>
      )}
    </section>
  );
}

/** Headers and bodies of one exchange. The Node redacted credentials when it captured them. */
function ExchangeDetail({ r }: { r: HarRow }) {
  const block = (title: string, body: string | null) =>
    body ? (
      <div>
        <div style={{ fontWeight: 500, margin: '8px 0 4px' }}>{title}</div>
        <pre
          className="mono"
          style={{
            margin: 0,
            fontSize: 12,
            lineHeight: '18px',
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-all',
            maxHeight: 240,
            overflow: 'auto',
          }}
        >
          {body.length > MAX_BODY_CHARS
            ? `${body.slice(0, MAX_BODY_CHARS)}\n… cut at ${MAX_BODY_CHARS.toLocaleString()} characters`
            : body}
        </pre>
      </div>
    ) : null;
  const headerList = (h: { name: string; value: string }[]) =>
    h.length ? h.map((x) => `${x.name}: ${x.value}`).join('\n') : null;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 14 }}>
      <div className="mono" style={{ wordBreak: 'break-all' }}>
        {r.method} {r.url}
      </div>
      {r.comment && <div style={{ color: 'var(--text-muted)' }}>{r.comment}</div>}
      {block('Request headers', headerList(r.requestHeaders))}
      {block('Request body', r.requestBody)}
      {block(
        `Response headers${r.statusText ? ` (${r.status} ${r.statusText})` : ''}`,
        headerList(r.responseHeaders),
      )}
      {block('Response body', r.responseBody)}
    </div>
  );
}
