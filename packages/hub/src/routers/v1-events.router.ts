import { Router } from 'express';
import { requirePermission } from '../auth/middleware';
import { extractCredential } from '../auth/credentials';
import { can, type Principal } from '../auth/principal';
import type { PrincipalResolver } from '../auth/PrincipalResolver';
import {
  ENDED_ACCESS_CHANGED,
  ENDED_NOT_ALLOWED,
  type LiveEvent,
  type LiveEvents,
} from '../events/LiveEvents';

/**
 * Whether `now` grants what `before` did: the same organisation, actor, role, platform admin flag,
 * team and scopes. Anything else and the stream's filtering (`LiveEvents`, which reads the
 * principal it opened with) would be stale.
 */
export function sameAccess(now: Principal, before: Principal): boolean {
  const scopes = (p: Principal) => (p.scopes === 'all' ? 'all' : [...p.scopes].sort().join(','));
  return (
    now.orgId === before.orgId &&
    now.actor.type === before.actor.type &&
    now.actor.id === before.actor.id &&
    now.role === before.role &&
    now.platformAdmin === before.platformAdmin &&
    (now.teamId ?? null) === (before.teamId ?? null) &&
    scopes(now) === scopes(before)
  );
}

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
export function makeV1EventsRouter(
  live: LiveEvents,
  resolver: PrincipalResolver,
  /** How often the credential is resolved again; tests shorten it. */
  recheckMs = 10_000,
): Router {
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
    // Not use of the sign-in (`touch: false`), or an open tab would keep its session from ever
    // going idle. This is also the only way a change made by another process (the Hub's `admin`
    // command, another Hub) ends the stream; Revocation in this one ends it at once. The stream
    // filters with the principal it opened with, so any change to what it grants ends it too: the
    // client reconnects with the new one. One check at a time.
    let checking = false;
    const check = async () => {
      if (checking || ended) return;
      checking = true;
      try {
        const now = await resolver.resolve(credential, { touch: false });
        if (
          !now ||
          !can(now, 'devices:read') ||
          now.orgId !== principal.orgId ||
          now.actor.type !== principal.actor.type ||
          now.actor.id !== principal.actor.id
        ) {
          // Gone, or now someone or somewhere else (an organisation switched in another tab).
          end(ENDED_NOT_ALLOWED);
        } else if (!sameAccess(now, principal)) {
          end(ENDED_ACCESS_CHANGED);
        }
      } catch {
        // A transient failure keeps the stream; only a credential that stops resolving ends it.
      } finally {
        checking = false;
      }
    };
    const recheck = setInterval(() => void check(), recheckMs);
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
    if (ended) {
      stop();
      return;
    }
    // A revocation between this request's authentication and the subscription found no viewer
    // to close: check once now that Revocation can find it.
    void check();
  });

  return router;
}
