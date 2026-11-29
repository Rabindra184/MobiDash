/**
 * A client of `GET /xenon/api/v1/events` for the Hub-level specs: resolves once the stream's
 * `hello` line arrived; `closed` resolves with the `ended` line's reason, or 'closed' without one.
 */
import http from 'http';

export interface EventsStream {
  closed: Promise<string>;
  isOpen(): boolean;
  destroy(): void;
}

export function openEvents(
  baseUrl: string,
  headers: Record<string, string>,
): Promise<EventsStream> {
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
