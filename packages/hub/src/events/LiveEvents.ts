import { createLogger } from '@xenon-device-management/core';
import type { Principal } from '../auth/principal';
import { NODE_STALE_MS, nodeIsUp } from '../node-gateway/health';
import { BOOKING_SELECT } from '../booking/BookingService';
import { UNKEPT_MANUAL_SQL } from '../session/manualSessions';

const log = createLogger('LiveEvents');

/**
 * Why a stream ended because its credential stopped allowing it, by the router's re-check or at
 * once by `Revocation`. The dashboard reads this exact string (`web/src/liveEvents.ts`).
 */
export const ENDED_NOT_ALLOWED = 'no longer allowed to watch';
/**
 * The same caller in the same organisation, still allowed to watch, but with another role, team or
 * scopes: the stream filtered with the old ones, so it ends and the client reconnects (and reads
 * who it is again) instead of starting over.
 */
export const ENDED_ACCESS_CHANGED = 'access changed';

/**
 * What happened in an organisation, as it happens (docs/adr/0040): device state changes,
 * sessions starting and ending, Nodes coming up and going down, and heals (ADR-0031), read from
 * Postgres (`device_events`, the `Session` table, `nodes`, `healing_events`), so a viewer sees
 * what every Hub process did,
 * not only this one. One poll per organisation with
 * viewers, every second; each viewer gets only what it may see.
 */
export type LiveEvent =
  | {
      type: 'device.state';
      at: string;
      deviceId: string;
      udid: string;
      name: string | null;
      platform: string;
      host: string;
      /** `lifecycle` or `connection`. */
      kind: string;
      from: string | null;
      to: string;
      cause: string | null;
    }
  | {
      type: 'session.started' | 'session.ended';
      at: string;
      sessionId: string;
      name: string | null;
      build: string | null;
      udid: string;
      deviceName: string | null;
      platform: string;
      status: string;
      failureReason: string | null;
      /** `manual` for the dashboard's take control: it has no result, so it only ends. */
      origin: 'test' | 'manual';
    }
  | {
      /**
       * A root `find element` self-healing answered with another locator (ADR-0031). Only the
       * locators and the score: never a fingerprint, a typed value or capabilities.
       */
      type: 'healing.healed';
      at: string;
      sessionId: string;
      udid: string;
      platform: string;
      command: string;
      strategy: string;
      selector: string;
      healedStrategy: string;
      healedSelector: string;
      confidence: number;
    }
  | {
      /**
       * A booking changed state (XEN-132), from `device_booking_events` (creation is not one).
       * Times are ISO strings like `at`; `reason` is a delay or miss reason, else null.
       */
      type:
        | 'booking.started'
        | 'booking.delayed'
        | 'booking.missed'
        | 'booking.ended'
        | 'booking.cancelled';
      at: string;
      bookingId: string;
      deviceId: string;
      udid: string;
      deviceName: string | null;
      bookedBy: string;
      startsAt: string;
      endsAt: string;
      reason: string | null;
    }
  | {
      /** By `nodeIsUp`, the lab's one rule: a heartbeat going stale is `node.offline` too. */
      type: 'node.online' | 'node.offline';
      at: string;
      node: { id: string; name: string };
    };

/**
 * An event as read, before it is delivered: who it belongs to (they see it even on a hidden
 * device) and whether only they may see it at all (an unkept manual session). Never sent.
 */
interface ReadEvent {
  event: LiveEvent;
  creator?: { type: string; id: string };
  private?: boolean;
}

/** What a viewer may not see: udids hidden from it by team pools (ADR-0038, `TeamVisibility`). */
export interface HiddenDevices {
  hiddenUdids(p: Principal): Promise<Set<string>>;
}

export interface LiveViewer {
  principal: Principal;
  /** False when the viewer cannot keep up: it is then dropped. */
  send(event: LiveEvent): boolean;
  /** Called when the stream drops the viewer. */
  close(reason: string): void;
}

interface OrgPoll {
  viewers: Set<LiveViewer>;
  timer: NodeJS.Timeout;
  deviceCursor: bigint;
  /** The newest `device_booking_events.id` read, as `deviceCursor` is for device events. */
  bookingCursor: bigint;
  sessionCursor: Date;
  /** When the poll began: sessions that started before it are not announced as starting. */
  openedAt: Date;
  /** What was already said about each session in flight; dropped once it ended. */
  reported: Map<string, { started: boolean; ended: boolean; updatedAt: Date }>;
  /**
   * Each Node's up or down as last said (or as found when the poll began). A stale heartbeat
   * changes no row, so Node events come from comparing against this, not from a cursor.
   */
  nodes: Map<string, { name: string; up: boolean }>;
  /** When the poll began: no heal stamped before it is announced. */
  healFloor: Date;
  /**
   * The newest `created_at` read so far, never later than the read that saw it (the floor until a
   * heal is read).
   */
  healNewest: Date;
  /** Heals already said, by id, kept while their `created_at` is inside the read window. */
  healSeen: Map<string, Date>;
  polling: boolean;
}

const BATCH = 500;
/**
 * How far behind the newest heal read each round reads again. A heal's `created_at` is stamped
 * inside its transaction (`recordHeal`) but becomes visible only at its commit, so another heal
 * committing in between must not move the window past it. Ids already said are skipped, so
 * nothing is said twice; a heal stamped in the future moves the window no later than now.
 */
export const HEAL_LAG_MS = 5_000;

export class LiveEvents {
  private readonly orgs = new Map<string, OrgPoll>();
  /** Polls being opened, so concurrent first viewers of an organisation share one. */
  private readonly opening = new Map<string, Promise<OrgPoll>>();
  /** Set by close(): nothing is started after it, so a poll opening then never starts. */
  private closed = false;

  constructor(
    private readonly db: any,
    private readonly visibility?: HiddenDevices,
    private readonly intervalMs = 1_000,
  ) {}

  /** Start delivering to `viewer`; returns the function that stops it. Events from now on only. */
  async subscribe(viewer: LiveViewer): Promise<() => void> {
    const orgId = viewer.principal.orgId;
    if (this.closed) return this.refuse(viewer);
    let poll = this.orgs.get(orgId);
    if (!poll) {
      // One poll per organisation: viewers arriving while it is being opened wait for the same
      // one. A failed opening is forgotten, so the next subscriber tries again.
      let opening = this.opening.get(orgId);
      if (!opening) {
        opening = this.open(orgId).finally(() => this.opening.delete(orgId));
        this.opening.set(orgId, opening);
      }
      const opened = await opening;
      // close() ran while it was opening: the Hub is stopping, nothing is started.
      if (this.closed) return this.refuse(viewer);
      // The first waiter to resume starts it; the others find it installed. The timer only
      // starts here, beside its first viewer, so nothing runs for an opening nobody joined.
      poll = this.orgs.get(orgId) ?? this.start(orgId, opened);
    }
    poll.viewers.add(viewer);
    return () => this.leave(orgId, viewer);
  }

  private refuse(viewer: LiveViewer): () => void {
    viewer.close('the Hub is stopping');
    return () => undefined;
  }

  /** Read where the organisation stands now; no timer runs until a viewer is added. */
  private async open(orgId: string): Promise<OrgPoll> {
    const [cursor] = await this.db.$queryRawUnsafe(
      `SELECT COALESCE(max(id), 0) AS id FROM device_events WHERE organization_id = $1`,
      orgId,
    );
    const [bookingCursor] = await this.db.$queryRawUnsafe(
      `SELECT COALESCE(max(id), 0) AS id FROM device_booking_events WHERE organization_id = $1`,
      orgId,
    );
    // Where the Nodes stand now is the baseline: only changes from it are events.
    const nodes = new Map<string, { name: string; up: boolean }>();
    for (const n of await this.readNodes(orgId)) {
      nodes.set(n.id, { name: n.name, up: nodeIsUp(n) });
    }
    // Prisma stamps `healing_events.created_at` in the Hub that writes it, as it does the
    // `Session` table's `updatedAt`, so the floor is a Hub clock too, like the session cursor.
    const healFloor = new Date();
    return {
      viewers: new Set(),
      timer: undefined as unknown as NodeJS.Timeout,
      deviceCursor: BigInt(cursor?.id ?? 0),
      bookingCursor: BigInt(bookingCursor?.id ?? 0),
      sessionCursor: new Date(),
      openedAt: new Date(),
      reported: new Map(),
      nodes,
      healFloor,
      healNewest: healFloor,
      healSeen: new Map(),
      polling: false,
    };
  }

  /** Install an opened poll and start its timer, in the same tick as its first viewer joins. */
  private start(orgId: string, poll: OrgPoll): OrgPoll {
    poll.timer = setInterval(() => void this.poll(orgId), this.intervalMs);
    poll.timer.unref();
    this.orgs.set(orgId, poll);
    return poll;
  }

  private leave(orgId: string, viewer: LiveViewer): void {
    const poll = this.orgs.get(orgId);
    if (!poll) return;
    poll.viewers.delete(viewer);
    if (poll.viewers.size === 0) {
      clearInterval(poll.timer);
      this.orgs.delete(orgId);
    }
  }

  /**
   * Closes, with `reason`, every viewer whose principal `match` picks (Revocation: a revoked key,
   * a disabled user); returns how many. In this process only: viewers on another Hub end at their
   * own periodic re-check.
   */
  closeWhere(match: (p: Principal) => boolean, reason: string): number {
    let closed = 0;
    // Snapshots: a viewer's close stops its subscription, which leaves the poll's set.
    for (const [orgId, poll] of [...this.orgs]) {
      for (const viewer of [...poll.viewers]) {
        if (!match(viewer.principal)) continue;
        closed++;
        viewer.close(reason);
        this.leave(orgId, viewer);
      }
    }
    return closed;
  }

  /** Stop every poll and drop every viewer; later subscribers are closed at once. */
  close(): void {
    this.closed = true;
    for (const [orgId, poll] of this.orgs) {
      for (const v of poll.viewers) v.close('the Hub is stopping');
      clearInterval(poll.timer);
      this.orgs.delete(orgId);
    }
  }

  /** One round for an organisation; exposed for tests. */
  async poll(orgId: string): Promise<void> {
    const poll = this.orgs.get(orgId);
    if (!poll || poll.polling) return;
    poll.polling = true;
    try {
      const events = await this.read(orgId, poll);
      if (events.length === 0) return;
      for (const viewer of [...poll.viewers]) {
        // One viewer's failure (its visibility not read) costs only that viewer the round.
        try {
          await this.deliver(orgId, viewer, events);
        } catch (err) {
          log.warn(`Live events of ${orgId} not delivered: ${(err as Error)?.message ?? err}`);
        }
      }
    } catch (err) {
      log.warn(`Live events of ${orgId} not read: ${(err as Error)?.message ?? err}`);
    } finally {
      poll.polling = false;
    }
  }

  private async read(orgId: string, poll: OrgPoll): Promise<ReadEvent[]> {
    const out: ReadEvent[] = [];
    // A heal stamped ahead of this Hub's clock (another Hub's clock ahead, an NTP step back)
    // never moves the heal window past now, or the heals stamped in between would be skipped.
    const readAt = Date.now();
    // Every read first, then every cursor and remembered state moves: a read that fails leaves
    // the poll as it was, so the next round says what this one could not.
    const nodes = await this.readNodes(orgId);
    const devices: any[] = await this.db.$queryRawUnsafe(
      `SELECT e.id, e.kind, e.from_state, e.to_state, e.cause, e.occurred_at,
              d.id AS device_id, d.udid, d.name, d.platform, d.host
         FROM device_events e JOIN "Device" d ON d.id = e.device_id
        WHERE e.organization_id = $1 AND e.id > $2
        ORDER BY e.id LIMIT ${BATCH}`,
      orgId,
      poll.deviceCursor,
    );
    const bookingRows: any[] = await this.db.$queryRawUnsafe(
      `SELECT e.id AS "eventId", e.kind, e.reason, e.at, x.id AS "bookingId", x."deviceId", x.udid,
              x."deviceName", x."ownerType", x."ownerId", x."ownerName", x."startsAt", x."endsAt"
         FROM device_booking_events e
         JOIN (${BOOKING_SELECT}) x ON x.id = e.booking_id
        WHERE e.organization_id = $1 AND e.id > $2
        ORDER BY e.id LIMIT ${BATCH}`,
      orgId,
      poll.bookingCursor,
    );
    const since = poll.sessionCursor;
    const sessions: any[] = await this.db.$queryRawUnsafe(
      `SELECT s.id, s.name, s.status, s.failure_reason, s.device_udid, s.device_name,
              s.device_platform, s."startTime", s."endTime", s."updatedAt", b.name AS build,
              s.origin, r.created_by_type, r.created_by_id, ${UNKEPT_MANUAL_SQL('s')} AS unkept
         FROM "Session" s
         LEFT JOIN "Build" b ON b.id = s.build_id AND b.organization_id = s.organization_id
         LEFT JOIN session_requests r ON r.id = s.id
        WHERE s.organization_id = $1 AND s."updatedAt" >= $2
        ORDER BY s."updatedAt" LIMIT ${BATCH}`,
      orgId,
      since,
    );
    const healSince = this.healSince(poll);
    const heals: any[] = await this.db.$queryRawUnsafe(
      `SELECT h.id, h.session_id, h.device_udid, h.platform, h.command, h.strategy, h.selector,
              h.healed_strategy, h.healed_selector, h.confidence, h.created_at,
              r.created_by_type, r.created_by_id
         FROM healing_events h
         LEFT JOIN session_requests r ON r.id = h.session_id AND r.organization_id = h.organization_id
        WHERE h.organization_id = $1 AND h.created_at >= $2 AND NOT (h.id = ANY($3::text[]))
        ORDER BY h.created_at, h.id LIMIT ${BATCH}`,
      orgId,
      healSince,
      [...poll.healSeen.keys()],
    );
    for (const r of devices) {
      poll.deviceCursor = BigInt(r.id);
      out.push({
        event: {
          type: 'device.state',
          at: new Date(r.occurred_at).toISOString(),
          deviceId: r.device_id,
          udid: r.udid,
          name: r.name ?? null,
          platform: r.platform,
          host: r.host,
          kind: r.kind,
          from: r.from_state ?? null,
          to: r.to_state,
          cause: r.cause ?? null,
        },
      });
    }
    for (const r of bookingRows) {
      poll.bookingCursor = BigInt(r.eventId);
      if (r.kind === 'created') continue;
      out.push({
        event: {
          type: `booking.${r.kind}` as 'booking.started',
          at: new Date(r.at).toISOString(),
          bookingId: r.bookingId,
          deviceId: r.deviceId,
          udid: r.udid,
          deviceName: r.deviceName ?? null,
          bookedBy: r.ownerName ?? r.ownerId,
          startsAt: new Date(r.startsAt).toISOString(),
          endsAt: new Date(r.endsAt).toISOString(),
          reason: r.reason ?? null,
        },
        // A booker always sees their own, even on a device hidden from them.
        creator: { type: r.ownerType, id: r.ownerId },
      });
    }
    // From the cursor inclusive, so a row written in the cursor's millisecond after the last read
    // is still seen; what was already said about a session is never said twice.
    for (const s of sessions) {
      if (s.updatedAt > poll.sessionCursor) poll.sessionCursor = s.updatedAt;
      const said = poll.reported.get(s.id) ?? {
        started: false,
        ended: false,
        updatedAt: s.updatedAt,
      };
      said.updatedAt = s.updatedAt;
      const creator =
        s.created_by_type && s.created_by_id
          ? { type: s.created_by_type, id: s.created_by_id }
          : undefined;
      // An unkept manual session is its tester's alone; once kept, what follows is anyone's.
      const only = s.unkept === true;
      const base = {
        sessionId: s.id,
        name: s.name ?? null,
        build: s.build ?? null,
        udid: s.device_udid,
        deviceName: s.device_name ?? null,
        platform: s.device_platform,
        status: s.status,
        failureReason: s.failure_reason ?? null,
        origin: s.origin === 'manual' ? ('manual' as const) : ('test' as const),
      };
      if (!said.started && s.startTime >= poll.openedAt) {
        said.started = true;
        out.push({
          event: { type: 'session.started', at: s.startTime.toISOString(), ...base },
          creator,
          private: only,
        });
      }
      if (!said.ended && s.endTime && s.endTime >= poll.openedAt) {
        said.ended = true;
        out.push({
          event: { type: 'session.ended', at: s.endTime.toISOString(), ...base },
          creator,
          private: only,
        });
      }
      poll.reported.set(s.id, said);
    }
    // An ended session can be read again only while it sits at the cursor; after that it is gone.
    for (const [id, said] of poll.reported) {
      if (said.ended && said.updatedAt < poll.sessionCursor) poll.reported.delete(id);
    }
    for (const h of heals) {
      const at = new Date(h.created_at);
      poll.healSeen.set(h.id, at);
      const newest = at.getTime() > readAt ? new Date(readAt) : at;
      if (newest > poll.healNewest) poll.healNewest = newest;
      out.push({
        event: {
          type: 'healing.healed',
          at: at.toISOString(),
          sessionId: h.session_id,
          udid: h.device_udid,
          platform: h.platform,
          command: h.command,
          strategy: h.strategy,
          selector: h.selector,
          healedStrategy: h.healed_strategy,
          healedSelector: h.healed_selector,
          confidence: Number(h.confidence),
        },
        creator:
          h.created_by_type && h.created_by_id
            ? { type: h.created_by_type, id: h.created_by_id }
            : undefined,
      });
    }
    // Ids older than the next round's window cannot be read again: forget them.
    const nextSince = this.healSince(poll);
    for (const [id, at] of poll.healSeen) if (at < nextSince) poll.healSeen.delete(id);
    for (const event of this.nodeChanges(nodes, poll)) out.push({ event });
    return out;
  }

  /** Where this round's heal read starts: a while behind the newest heal, never before the floor. */
  private healSince(poll: OrgPoll): Date {
    const lagged = new Date(poll.healNewest.getTime() - HEAL_LAG_MS);
    return lagged > poll.healFloor ? lagged : poll.healFloor;
  }

  private async readNodes(
    orgId: string,
  ): Promise<
    { id: string; name: string; status: string; lastHeartbeatAt: Date | null; updatedAt: Date }[]
  > {
    const rows: any[] = await this.db.$queryRawUnsafe(
      `SELECT id, name, status, last_heartbeat_at, updated_at FROM nodes WHERE organization_id = $1`,
      orgId,
    );
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      status: r.status,
      lastHeartbeatAt: r.last_heartbeat_at ? new Date(r.last_heartbeat_at) : null,
      updatedAt: new Date(r.updated_at),
    }));
  }

  /**
   * Nodes whose up or down differs from what this poll last said. Each transition is said once:
   * the remembered state flips with the event, so the next poll finds nothing to say until it
   * flips again. Read once per organisation and round, whatever the number of viewers.
   */
  private nodeChanges(
    nodes: Awaited<ReturnType<LiveEvents['readNodes']>>,
    poll: OrgPoll,
  ): LiveEvent[] {
    const now = Date.now();
    const out: LiveEvent[] = [];
    const seen = new Set<string>();
    for (const n of nodes) {
      seen.add(n.id);
      const up = nodeIsUp(n, now);
      const was = poll.nodes.get(n.id);
      poll.nodes.set(n.id, { name: n.name, up });
      // A Node first seen down (enrolled, never connected) has nothing to announce.
      if (was ? was.up === up : !up) continue;
      const at = up
        ? (n.lastHeartbeatAt ?? n.updatedAt)
        : n.status !== 'ONLINE' || !n.lastHeartbeatAt
          ? n.updatedAt
          : new Date(Math.min(now, n.lastHeartbeatAt.getTime() + NODE_STALE_MS));
      out.push({
        type: up ? 'node.online' : 'node.offline',
        at: at.toISOString(),
        node: { id: n.id, name: n.name },
      });
    }
    // A Node removed while up went down with it.
    for (const [id, was] of poll.nodes) {
      if (seen.has(id)) continue;
      poll.nodes.delete(id);
      if (was.up) {
        out.push({
          type: 'node.offline',
          at: new Date(now).toISOString(),
          node: { id, name: was.name },
        });
      }
    }
    return out;
  }

  private async deliver(orgId: string, viewer: LiveViewer, events: ReadEvent[]): Promise<void> {
    const p = viewer.principal;
    const hidden = (await this.visibility?.hiddenUdids(p)) ?? new Set<string>();
    for (const { event, creator, private: only } of events) {
      const theirs = creator?.type === p.actor.type && creator?.id === p.actor.id;
      if (only && !theirs) continue;
      // Nodes are the organisation's, like GET /v1/nodes: team pools hide devices, not Nodes.
      if ('udid' in event && hidden.has(event.udid) && !theirs) continue;
      if (!viewer.send(event)) {
        viewer.close('viewer too slow');
        this.leave(orgId, viewer);
        return;
      }
    }
  }
}
