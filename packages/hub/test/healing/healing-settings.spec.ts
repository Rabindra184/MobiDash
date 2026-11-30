/**
 * The organisation's self-healing default as session start reads it (docs/adr/0031): its cache
 * never brings back a value from before a change, and a read that fails keeps what was known.
 */
import { expect } from 'chai';
import { HealingSettingsService } from '../../src/healing/HealingSettings';
import { BOOTSTRAP_PRINCIPAL } from '../../src/auth/principal';

/** A `healing_settings` table whose reads can be held back or made to fail. */
function fakeDb() {
  const rows = new Map<string, { organizationId: string; enabled: boolean; updatedAt: Date }>();
  const held: Array<() => void> = [];
  const state = { hold: false, fail: false };
  const db = {
    healingSettings: {
      findUnique: async ({ where }: any) => {
        if (state.fail) throw new Error('connection refused');
        // What the row is when the read starts, answered later when held.
        const row = rows.get(where.organizationId) ?? null;
        const answer = row ? { ...row } : null;
        if (state.hold) await new Promise<void>((resolve) => held.push(resolve));
        return answer;
      },
      upsert: async ({ create, update }: any) => {
        const row = { ...create, ...update, updatedAt: new Date() };
        rows.set(create.organizationId, row);
        return row;
      },
      deleteMany: async ({ where }: any) => {
        rows.delete(where.organizationId);
        return { count: 1 };
      },
    },
  };
  return { db, rows, held, state };
}

describe('HealingSettingsService', () => {
  it('does not cache a read that started before a change through this Hub', async () => {
    let now = 1_000;
    const f = fakeDb();
    const settings = new HealingSettingsService({ db: f.db, hubDefault: true, now: () => now });
    f.rows.set('org_default', {
      organizationId: 'org_default',
      enabled: false,
      updatedAt: new Date(),
    });
    f.state.hold = true;
    const inFlight = settings.enabledFor('org_default');
    await new Promise((r) => setImmediate(r));
    f.state.hold = false;
    await settings.update(BOOTSTRAP_PRINCIPAL, { enabled: true });
    // The old read finishes after the change; it answers its caller, but is not remembered.
    f.held.forEach((resolve) => resolve());
    expect(await inFlight).to.equal(false);
    f.state.fail = true;
    expect(await settings.enabledFor('org_default')).to.equal(true);
    now += 1;
    expect(await settings.enabledFor('org_default')).to.equal(true);
  });

  it('answers the last known value when the row cannot be read, else the Hub default (null)', async () => {
    let now = 1_000;
    const f = fakeDb();
    const settings = new HealingSettingsService({ db: f.db, hubDefault: true, now: () => now });
    f.state.fail = true;
    expect(await settings.enabledFor('org_default')).to.equal(null);
    f.state.fail = false;
    f.rows.set('org_default', {
      organizationId: 'org_default',
      enabled: false,
      updatedAt: new Date(),
    });
    expect(await settings.enabledFor('org_default')).to.equal(false);
    now += 60_000;
    f.state.fail = true;
    expect(await settings.enabledFor('org_default')).to.equal(false);
  });
});
