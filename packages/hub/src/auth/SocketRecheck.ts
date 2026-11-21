import { createLogger } from '@xenon/core';
import type { Socket } from 'socket.io';
import type { PrincipalResolver } from './PrincipalResolver';
import { admittedCredential } from './socketAuth';

const log = createLogger('SocketRecheck');

/** The same period as a stream viewer's re-check (StreamRelay's leaseCheckTtlMs default). */
export const SOCKET_RECHECK_MS = 2_000;

/**
 * Resolves each watched socket's handshake credential again every `intervalMs`, so a revoked or
 * expired key, an ended or expired sign-in session, a disabled service account or the end of open
 * dev mode closes an open /dashboard socket too, whatever process made the change. A socket whose
 * credential no longer resolves, or now resolves to another organisation, is disconnected. A
 * resolver error keeps it (a database blip must not drop every dashboard); it is checked again on
 * the next tick. A tick is skipped while the previous one is still running. Re-checks do not
 * count as use of a sign-in session, so an idle tab still reaches the idle limit.
 */
export class SocketRecheck {
  private readonly timers = new Map<Socket, NodeJS.Timeout>();

  constructor(
    private readonly resolver: PrincipalResolver,
    private readonly intervalMs: number = SOCKET_RECHECK_MS,
  ) {}

  /** Call from the namespace's `connection` handler, after `socketAuth` admitted the socket. */
  watch(socket: Socket): void {
    const credential = admittedCredential(socket);
    if (credential === undefined) return;
    let inFlight = false;
    const timer = setInterval(() => {
      if (inFlight || !socket.connected) return;
      inFlight = true;
      this.resolver
        .resolve(credential, { touch: false })
        .then(
          (principal) => {
            if (!socket.connected) return;
            const before = socket.data?.principal;
            if (!principal || principal.orgId !== before?.orgId) {
              log.info(
                `Closing dashboard socket ${socket.id}: ` +
                  (principal ? 'its organisation changed' : 'its credential no longer resolves'),
              );
              socket.disconnect(true);
              return;
            }
            socket.data.principal = principal;
          },
          (err: Error) => log.warn(`Could not re-check a dashboard socket: ${err?.message}`),
        )
        .finally(() => {
          inFlight = false;
        });
    }, this.intervalMs);
    timer.unref();
    this.timers.set(socket, timer);
    socket.once('disconnect', () => this.unwatch(socket));
  }

  /** Stops every re-check (the Hub is closing). */
  stop(): void {
    for (const timer of this.timers.values()) clearInterval(timer);
    this.timers.clear();
  }

  private unwatch(socket: Socket): void {
    const timer = this.timers.get(socket);
    if (timer) clearInterval(timer);
    this.timers.delete(socket);
  }
}
