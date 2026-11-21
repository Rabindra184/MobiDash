import type { Socket } from 'socket.io';
import { extractCredential, type Credential } from './credentials';
import type { PrincipalResolver } from './PrincipalResolver';

/**
 * Socket.io middleware: the handshake's `auth.key`, else the upgrade request's own credentials
 * (session cookie, `X-Xenon-API-Key`, Bearer), must resolve to a principal, which is kept on
 * `socket.data.principal`. Refusals carry the message `UNAUTHORIZED`.
 */
export function socketAuth(resolver: PrincipalResolver) {
  return (socket: Socket, next: (err?: Error) => void): void => {
    const key = socket.handshake.auth?.key;
    // A non-string key counts as no credential at all, never as the request's own headers.
    const credential: Credential | null =
      key === undefined || key === null || key === ''
        ? extractCredential(socket.request)
        : typeof key === 'string'
          ? { kind: 'key', key, source: 'handshake' }
          : null;
    resolver.resolve(credential).then(
      (principal) => {
        if (!principal) return next(new Error('UNAUTHORIZED'));
        socket.data.principal = principal;
        next();
      },
      () => next(new Error('UNAUTHORIZED')),
    );
  };
}
