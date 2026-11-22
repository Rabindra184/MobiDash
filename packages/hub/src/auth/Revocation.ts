import { createLogger } from '@xenon/core';
import type { Server } from 'socket.io';
import type { RevokeReason } from './UserService';
import type { UserSessionService } from './UserSessionService';

const log = createLogger('Revocation');

/** `StreamRelay.closeForActor`; returns how many viewers it closed. */
export type StreamRelayCloser = (
  actorId: string,
  opts?: { exceptSessionId?: string; cookieOnly?: boolean },
) => number;

export interface RevocationDeps {
  sessions: UserSessionService;
  streams: { closeForActor: StreamRelayCloser };
  io: Server;
}

/**
 * Ends what a user already has open when their access changes: their browser sessions, their
 * stream viewers and their /dashboard sockets. Sessions are revoked in the database first, so a
 * failure closing sockets never leaves a session alive. Each step is guarded and logged (without
 * secrets); nothing here throws, because the change that triggered it is already committed.
 */
export class Revocation {
  constructor(private readonly deps: RevocationDeps) {}

  /**
   * `exceptSessionId` spares the connections of that browser session (the one making the change).
   * After a password change (`reason: 'password'`) only cookie-authenticated connections close:
   * API keys keep working, so their connections stay. Any other reason, or none, closes every
   * connection of the user, API-key ones included, since the user's keys stop verifying.
   */
  async forUser(
    userId: string,
    opts: { reason?: RevokeReason; exceptSessionId?: string } = {},
  ): Promise<void> {
    const { exceptSessionId } = opts;
    const cookieOnly = opts.reason === 'password';
    try {
      await this.deps.sessions.revokeAllForUser(userId, exceptSessionId);
    } catch (err) {
      log.error(`Could not revoke the sessions of user ${userId}: ${(err as Error)?.message}`);
    }
    try {
      this.deps.streams.closeForActor(userId, { exceptSessionId, cookieOnly });
    } catch (err) {
      log.error(`Could not close the stream viewers of user ${userId}: ${(err as Error)?.message}`);
    }
    try {
      const sockets = await this.deps.io.of('/dashboard').fetchSockets();
      for (const socket of sockets) {
        const p = socket.data?.principal;
        if (!p || p.actor?.type !== 'user' || p.actor.id !== userId) continue;
        if (cookieOnly && p.via !== 'cookie') continue;
        if (exceptSessionId && p.sessionId === exceptSessionId) continue;
        socket.disconnect(true);
      }
    } catch (err) {
      log.error(
        `Could not close the dashboard sockets of user ${userId}: ${(err as Error)?.message}`,
      );
    }
  }

  /**
   * Closes the /dashboard sockets opened with API key `keyId` at once, after it was revoked through
   * this Hub. Its stream viewers, and keys revoked elsewhere (the CLI), end at the next periodic
   * re-check. Never throws.
   */
  async forKey(keyId: string): Promise<void> {
    try {
      const sockets = await this.deps.io.of('/dashboard').fetchSockets();
      for (const socket of sockets) {
        if (socket.data?.principal?.keyId === keyId) socket.disconnect(true);
      }
    } catch (err) {
      log.error(
        `Could not close the dashboard sockets of key ${keyId}: ${(err as Error)?.message}`,
      );
    }
  }
}
