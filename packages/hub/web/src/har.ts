/**
 * A HAR 1.2 capture (docs/adr/0034) as the rows the dashboard's network panel shows. Pure, so it
 * is tested on its own. The capture comes from the session's own phone: every field is read
 * defensively, and nothing in it is trusted to be well formed.
 */

export interface HarHeader {
  name: string;
  value: string;
}

export interface HarRow {
  /** Position in the capture, for keys and for "n of m". */
  index: number;
  startedAt: string | null;
  method: string;
  url: string;
  host: string;
  /** Path and query, as shown in the table. */
  path: string;
  /** 0 when the request got no response (a failed connection). */
  status: number;
  statusText: string;
  mimeType: string;
  /** Response body size in bytes, when the capture says. */
  size: number | null;
  /** Total time in ms, when the capture says. */
  timeMs: number | null;
  requestHeaders: HarHeader[];
  responseHeaders: HarHeader[];
  requestBody: string | null;
  responseBody: string | null;
  /** The capture's own note, such as a TLS pass-through or an upstream error. */
  comment: string | null;
  /** Passed through without decryption (ADR-0034): a CONNECT whose content was never seen. */
  passthrough: boolean;
  /** Why the Node recorded it as failed, such as `not_decrypted`; null when it did not. */
  failure: string | null;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
const headers = (v: unknown): HarHeader[] =>
  Array.isArray(v)
    ? v
        .filter((h) => h && typeof h === 'object')
        .map((h: any) => ({ name: str(h.name), value: str(h.value) }))
    : [];

/** The rows of a parsed HAR; anything that is not a HAR gives none. */
export function harRows(har: unknown): HarRow[] {
  const entries = (har as any)?.log?.entries;
  if (!Array.isArray(entries)) return [];
  return entries
    .filter((e) => e && typeof e === 'object')
    .map((e: any, index): HarRow => {
      const url = str(e.request?.url);
      let host = '';
      let path = url;
      try {
        const u = new URL(url);
        host = u.host;
        path = `${u.pathname}${u.search}`;
      } catch {
        /* not an absolute URL: show it whole */
      }
      const status = num(e.response?.status) ?? 0;
      const content = e.response?.content ?? {};
      return {
        index,
        startedAt: str(e.startedDateTime) || null,
        method: str(e.request?.method) || '?',
        url,
        host,
        path,
        status,
        statusText: str(e.response?.statusText),
        mimeType: str(content.mimeType).split(';')[0]!.trim(),
        size: num(content.size) ?? num(e.response?.bodySize),
        timeMs: num(e.time),
        requestHeaders: headers(e.request?.headers),
        responseHeaders: headers(e.response?.headers),
        requestBody: str(e.request?.postData?.text) || null,
        // A base64 body is binary: its text would be noise, so it is left out.
        responseBody: content.encoding === 'base64' ? null : str(content.text) || null,
        comment: str(e.comment) || null,
        passthrough: e._passthrough === true,
        failure: str(e._failure) || null,
      };
    });
}

/**
 * A failed exchange: one the Node recorded as failed, a 4xx or 5xx status, or no response. A
 * pass-through tunnel has status 0 by nature (its content is never seen), so that alone is not a
 * failure.
 */
export const harFailed = (r: HarRow): boolean =>
  r.failure !== null || r.status >= 400 || (r.status === 0 && !r.passthrough);

/** Whether every word of `query` appears in the row's method, URL, status or type. */
export function harMatches(r: HarRow, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const hay = `${r.method} ${r.url} ${r.status} ${r.mimeType}`.toLowerCase();
  return words.every((w) => hay.includes(w));
}
