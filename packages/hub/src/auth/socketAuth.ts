import type { Socket } from 'socket.io';
import { extractCredential, type Credential } from './credentials';
import { originAllowed } from './origin';
import type { PrincipalResolver } from './PrincipalResolver';
import { safeEqual } from './secrets';

/**
 * The credential each socket was admitted with, so it can be resolved again later. Kept here, on
 * the server only and outside `socket.data`, so it is never serialised, emitted or logged.
 */
const admittedWith = new WeakMap<object, Credential | null>();

/** The credential `socketAuth` admitted this socket with; undefined if it did not admit it. */
export function admittedCredential(socket: object): Credential | null | undefined {
  return admittedWith.has(socket) ? admittedWith.get(socket)! : undefined;
}

/**
 * Socket.io middleware: the handshake's `auth.key`, else the upgrade request's own credential (an
 * `X-Xenon-API-Key` or Bearer header, else the session cookie: the same precedence as REST), must
 * resolve to a principal, which is kept on
 * `socket.data.principal`. Refusals carry the message `UNAUTHORIZED`, or `FORBIDDEN_ORIGIN` for a
 * cookie sign-in from an origin that is neither the Hub's own nor in `allowedOrigins`.
 */
export function socketAuth(
  resolver: PrincipalResolver,
  opts: { allowedOrigins?: readonly string[]; trustProxy?: boolean } = {},
) {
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
        // A cookie rides along on any request the browser makes, so a cookie sign-in is only
        // accepted from an allowed origin. Polling handshakes may lack Origin (same-origin GET).
        if (principal.via === 'cookie') {
          const polling = (socket as any).conn?.transport?.name === 'polling';
          if (
            !originAllowed(socket.request, opts.allowedOrigins ?? [], {
              allowMissing: polling,
              trustProxy: opts.trustProxy,
            })
          ) {
            return next(new Error('FORBIDDEN_ORIGIN'));
          }
        }
        socket.data.principal = principal;
        admittedWith.set(socket, credential);
        next();
      },
      () => next(new Error('UNAUTHORIZED')),
    );
  };
}

/**
 * Legacy `/nodes` namespace: the handshake's `auth.token` must equal `XENON_NODE_TOKEN`,
 * compared in constant time. Only installed in multi-node mode (see docs/spec/security.md).
 */
export function nodeTokenAuth(nodeToken: string) {
  return (socket: Socket, next: (err?: Error) => void): void => {
    const token = socket.handshake.auth?.token;
    if (typeof token === 'string' && safeEqual(token, nodeToken)) return next();
    next(new Error('UNAUTHORIZED'));
  };
}
