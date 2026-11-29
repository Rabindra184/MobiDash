import { createLogger } from '@xenon/core';
import type { Server } from 'socket.io';
import { ENDED_NOT_ALLOWED } from '../events/LiveEvents';
import type { Principal } from './principal';
import type { RevokeReason } from './UserService';
import type { UserSessionService } from './UserSessionService';

const log = createLogger('Revocation');

/** `StreamRelay.closeForActor`; returns how many viewers it closed. */
export type StreamRelayCloser = (
  actorId: string,
  opts?: { exceptSessionId?: string; cookieOnly?: boolean },
) => number;

/** `LiveEvents.closeWhere`; returns how many live event streams it closed. */
export type LiveEventsCloser = (match: (p: Principal) => boolean, reason: string) => number;

export interface RevocationDeps {
  sessions: UserSessionService;
  streams: { closeForActor: StreamRelayCloser };
  /** The open `GET /xenon/api/v1/events` streams (ADR-0040). */
  events: { closeWhere: LiveEventsCloser };
  io: Server;
}

/**
 * Ends what a user already has open when their access changes: their browser sessions, their
 * stream viewers, their live event streams and their /dashboard sockets. Sessions are revoked in
 * the database first, so a failure closing connections never leaves a session alive. Each step
 * is guarded and logged (without secrets); nothing here throws, because the change that
 * triggered it is already committed. Connections are closed in this process only (one Hub):
 * those held by another Hub end at their own periodic re-check (10 s for event streams).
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
      // The same rule as the sockets below; every organisation, as the user's sessions are.
      this.deps.events.closeWhere(
        (p) =>
          p.actor.type === 'user' &&
          p.actor.id === userId &&
          !(cookieOnly && p.via !== 'cookie') &&
          !(exceptSessionId && p.sessionId === exceptSessionId),
        ENDED_NOT_ALLOWED,
      );
    } catch (err) {
      log.error(`Could not close the event streams of user ${userId}: ${(err as Error)?.message}`);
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
   * Closes the live event streams of the sign-in sessions `sessionIds` at once: a logout, or the
   * password sessions SSO no longer allows (`revokePasswordSessionsInOrg`). Only those sessions'
   * streams; the user's other sign-ins and keys keep theirs. Sockets and stream viewers follow at
   * their own re-check. Never throws.
   */
  forSessions(sessionIds: string[]): void {
    if (sessionIds.length === 0) return;
    const ids = new Set(sessionIds);
    try {
      this.deps.events.closeWhere(
        (p) => p.via === 'cookie' && !!p.sessionId && ids.has(p.sessionId),
        ENDED_NOT_ALLOWED,
      );
    } catch (err) {
      log.error(`Could not close the event streams of ended sessions: ${(err as Error)?.message}`);
    }
  }

  /**
   * Closes the live event streams `actor` holds in organisation `orgId` at once, whatever their
   * credential: a service account disabled or given another role, or a person whose role Entra
   * removed or changed at sign-in (in that organisation only). A stream filters with the principal
   * it opened with, so a changed role ends it; the client reconnects with the new one. Never throws.
   */
  forActorInOrg(orgId: string, actor: { type: string; id: string }): void {
    try {
      this.deps.events.closeWhere(
        (p) => p.orgId === orgId && p.actor.type === actor.type && p.actor.id === actor.id,
        ENDED_NOT_ALLOWED,
      );
    } catch (err) {
      log.error(
        `Could not close the event streams of ${actor.type} ${actor.id}: ${(err as Error)?.message}`,
      );
    }
  }

  /**
   * Closes the live event streams and /dashboard sockets opened with API key `keyId` at once, after
   * it was revoked through this Hub; only that key's, so the owner's sign-ins and other keys keep
   * theirs. Its stream viewers, and keys revoked by another process (the Hub's `admin` command
   * works on the database), end at the next periodic re-check. Never throws.
   */
  async forKey(keyId: string): Promise<void> {
    try {
      this.deps.events.closeWhere((p) => p.keyId === keyId, ENDED_NOT_ALLOWED);
    } catch (err) {
      log.error(`Could not close the event streams of key ${keyId}: ${(err as Error)?.message}`);
    }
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
