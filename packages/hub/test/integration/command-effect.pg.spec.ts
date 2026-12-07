/**
 * The action effect columns of `session_commands` (xenon:actionEffect): written by `record` and
 * `flush`, answered by `list`, rewritten by `attachEffect`, and null for a row from before them.
 * Skipped unless XENON_TEST_DATABASE_URL is set.
 */
import { expect } from 'chai';
import { CommandTimeline } from '../../src/automation/CommandTimeline';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const ORG = 'org_default';

(TEST_DATABASE_URL ? describe : describe.skip)(
  'Command effect storage (real Postgres)',
  function () {
    this.timeout(60_000);

    let testDb: TestDb;
    let db: any;

    before(async () => {
      testDb = createTestDb('cmdeffect');
      db = testDb.db;
      await db.sessionRequest.create({
        data: {
          id: 'sess-effect',
          organizationId: ORG,
          capabilities: {},
          leaseTtlMs: 60_000,
          deadlineAt: new Date(Date.now() + 60_000),
        },
      });
    });

    after(async () => {
      await testDb?.drop();
    });

    it('round-trips an effect through record, flush and list, and answers null for an old row', async () => {
      const timeline = new CommandTimeline(db);
      const cursor = timeline.cursor(ORG, 'sess-effect');
      const base = { kind: 'command' as const, startedAt: new Date(), durationMs: 5 };
      const checked = timeline.record(cursor, {
        ...base,
        name: 'click',
        effect: { result: 'no_effect', reason: null, typed: null, ms: 1020 },
      })!;
      const typed = timeline.record(cursor, {
        ...base,
        name: 'send keys',
        effect: { result: 'unknown', reason: 'blind', typed: 'mismatch', ms: 40 },
      })!;
      timeline.record(cursor, { ...base, name: 'page source' });
      await timeline.flush();

      // A row written before the columns existed has them null.
      await db.sessionCommand.create({
        data: {
          id: 'old-row',
          organizationId: ORG,
          sessionId: 'sess-effect',
          seq: 99,
          kind: 'command',
          name: 'old',
          startedAt: new Date(),
          durationMs: 1,
        },
      });

      await timeline.attachEffect(cursor, checked, { result: 'unknown', reason: 'late' });

      const items = (await timeline.list(ORG, 'sess-effect'))!.items;
      expect(items.map((i) => i.name)).to.deep.equal(['click', 'send keys', 'page source', 'old']);
      expect(items[0].id).to.equal(checked);
      expect(items[0].effect).to.deep.equal({
        result: 'unknown',
        reason: 'late',
        typed: null,
        ms: 1020,
      });
      expect(items[1].id).to.equal(typed);
      expect(items[1].effect).to.deep.equal({
        result: 'unknown',
        reason: 'blind',
        typed: 'mismatch',
        ms: 40,
      });
      expect(items[2].effect).to.equal(null);
      expect(items[3].effect).to.equal(null);
    });
  },
);
