/**
 * A client of `GET /xenon/api/v1/events` for the Hub-level specs. Given the Hub, resolves once
 * the stream is subscribed (one more live viewer than before it was opened), so a test revoking
 * next exercises Revocation's close, not the router's check after subscribing; otherwise once
 * the `hello` line arrived. `closed` resolves with the `ended` line's reason, or 'closed'.
 * Open streams one at a time.
 */
import http from 'http';

export interface EventsStream {
  closed: Promise<string>;
  isOpen(): boolean;
  destroy(): void;
}

/** How many viewers the Hub's live events have, across organisations. */
export function liveViewers(hub: http.Server): number {
  const live = (hub as any).liveEvents;
  if (!live) return 0;
  let n = 0;
  for (const poll of (live as any).orgs.values()) n += poll.viewers.size;
  return n;
}

export async function openEvents(
  baseUrl: string,
  headers: Record<string, string>,
  hub?: http.Server,
): Promise<EventsStream> {
  const before = hub ? liveViewers(hub) : 0;
  const stream = await openRaw(baseUrl, headers);
  if (hub) {
    for (let i = 0; i < 200 && liveViewers(hub) <= before; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    if (liveViewers(hub) <= before) throw new Error('the events stream never subscribed');
  }
  return stream;
}

/** Long enough for a wrongly closed stream to have been seen closing. */
export const settle = () => new Promise((r) => setTimeout(r, 200));

function openRaw(baseUrl: string, headers: Record<string, string>): Promise<EventsStream> {
  return new Promise((resolve, reject) => {
    let ended: string | null = null;
    let open = true;
    let buf = '';
    const req = http.get(`${baseUrl}/xenon/api/v1/events`, { headers }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`events answered ${res.statusCode}`));
        return;
      }
      res.setEncoding('utf8');
      const closed = new Promise<string>((done) => {
        const finish = () => {
          open = false;
          done(ended ?? 'closed');
        };
        res.once('end', finish);
        res.once('close', finish);
      });
      res.on('data', (chunk: string) => {
        buf += chunk;
        let i: number;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = JSON.parse(buf.slice(0, i));
          buf = buf.slice(i + 1);
          if (line.type === 'ended') ended = line.reason;
          if (line.type === 'hello') {
            resolve({ closed, isOpen: () => open, destroy: () => req.destroy() });
          }
        }
      });
    });
    req.once('error', (err) => {
      open = false;
      reject(err);
    });
  });
}

/** True when `p` settles within `ms`. */
export const within = async (p: Promise<unknown>, ms: number): Promise<boolean> =>
  Promise.race([
    p.then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms)),
  ]);
