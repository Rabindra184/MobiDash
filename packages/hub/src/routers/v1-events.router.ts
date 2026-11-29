import { Router } from 'express';
import { requirePermission } from '../auth/middleware';
import { extractCredential } from '../auth/credentials';
import { can } from '../auth/principal';
import type { PrincipalResolver } from '../auth/PrincipalResolver';
import { ENDED_NOT_ALLOWED, type LiveEvent, type LiveEvents } from '../events/LiveEvents';

/** More than this waiting to be sent and the viewer is too slow: it is dropped. */
const MAX_BUFFER_BYTES = 1 << 20;

/**
 * `GET /xenon/api/v1/events` (`devices:read`, docs/adr/0040): the organisation's device state
 * changes, session starts and ends, and Nodes coming up and going down, as they happen: one JSON
 * object a line (NDJSON), after a `{"type":"hello"}` line, with `{"type":"ping"}` every 15 s. A
 * streamed response rather than a WebSocket, so it goes through the normal authentication. The credential is resolved again
 * every 10 s: a revoked key, an ended sign-in or a lost permission ends the stream. Revocation
 * through this Hub (a key revoked, a user disabled or changed) ends it at once instead
 * (`auth/Revocation.ts`); the re-check is the backstop for changes made elsewhere.
 */
export function makeV1EventsRouter(live: LiveEvents, resolver: PrincipalResolver): Router {
  const router = Router();

  router.get('/', requirePermission('devices:read'), async (req, res) => {
    const principal = req.principal!;
    const credential = extractCredential(req);
    res.writeHead(200, {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    let ended = false;
    let stop: (() => void) | null = null;
    const write = (line: object): boolean => {
      if (ended || res.writableEnded || res.destroyed) return false;
      res.write(JSON.stringify(line) + '\n');
      return res.writableLength <= MAX_BUFFER_BYTES;
    };
    const end = (reason?: string) => {
      if (ended) return;
      if (reason) write({ type: 'ended', reason });
      ended = true;
      clearInterval(ping);
      clearInterval(recheck);
      stop?.();
      if (!res.writableEnded) res.end();
    };
    const ping = setInterval(() => write({ type: 'ping' }), 15_000);
    ping.unref();
    const recheck = setInterval(() => {
      void resolver
        .resolve(credential)
        .then((now) => {
          if (
            !now ||
            now.orgId !== principal.orgId ||
            now.actor.id !== principal.actor.id ||
            !can(now, 'devices:read')
          ) {
            end(ENDED_NOT_ALLOWED);
          }
        })
        // A transient failure keeps the stream; only a credential that stops resolving ends it.
        .catch(() => undefined);
    }, 10_000);
    recheck.unref();
    res.on('close', () => end());
    write({ type: 'hello' });
    try {
      stop = await live.subscribe({
        principal,
        send: (event: LiveEvent) => write(event),
        close: (reason) => end(reason),
      });
    } catch {
      // Headers are sent: end the stream (and its timers) rather than leave a rejection unhandled.
      end('events unavailable');
      return;
    }
    if (ended) stop();
  });

  return router;
}
