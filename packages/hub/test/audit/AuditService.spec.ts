import { expect } from 'chai';
import { AuditService, audited, failureReason } from '../../src/audit/AuditService';
import { withAuditContext } from '../../src/audit/context';

function fakeDb() {
  const rows: any[] = [];
  return { rows, db: { auditEvent: { create: async ({ data }: any) => rows.push(data) } } };
}

describe('AuditService', () => {
  it("keeps the first line of the Hub's own error, and only the code of a database error", () => {
    expect(failureReason(new Error('Device x is leased; cannot enter maintenance\nmore'))).to.equal(
      'Device x is leased; cannot enter maintenance',
    );
    const prisma = Object.assign(new Error('Invalid `db.x()` invocation in /srv/file.ts:12'), {
      name: 'PrismaClientKnownRequestError',
      code: 'P2002',
      clientVersion: '5',
    });
    expect(failureReason(prisma)).to.equal('database error P2002');
  });

  it('takes the actor and address from the running context, and none for the system actor', async () => {
    const { db, rows } = fakeDb();
    const audit = new AuditService(db);
    await withAuditContext({ actor: { type: 'user', id: 'u1' }, ip: '10.0.0.1' }, async () => {
      await audit.record({ orgId: 'o', action: 'auth.sign_out' });
      await audit.record({
        orgId: 'o',
        action: 'device.quarantine',
        actor: { type: 'system', id: 'hub' },
      });
    });
    expect(rows[0]).to.include({ actorType: 'user', actorId: 'u1', ip: '10.0.0.1' });
    expect(rows[1]).to.include({ actorType: 'system', ip: null });
  });

  it('clips free text and detail, and never throws when the write fails', async () => {
    const { db, rows } = fakeDb();
    const audit = new AuditService(db);
    const detail: Record<string, string> = {};
    for (let i = 0; i < 20; i++) detail[`k${i}`] = 'x'.repeat(500);
    await audit.record({ orgId: 'o', action: 'session.end', reason: 'r'.repeat(1000), detail });
    expect(rows[0].reason).to.have.length(300);
    expect(Object.keys(rows[0].detail)).to.have.length(12);
    expect(rows[0].detail.k0).to.have.length(200);
    const broken = new AuditService({
      auditEvent: { create: async () => Promise.reject(new Error('down')) },
    });
    await broken.record({ orgId: 'o', action: 'session.end' });
  });

  it('records a throttled action once per key in its window', async () => {
    const { db, rows } = fakeDb();
    let now = 0;
    const audit = new AuditService(db, { now: () => now });
    const event = { orgId: 'o', action: 'legacy.access' as const };
    await audit.recordThrottled('k', event);
    await audit.recordThrottled('k', event);
    await audit.recordThrottled('other', event);
    now += 11 * 60_000;
    await audit.recordThrottled('k', event);
    expect(rows).to.have.length(3);
  });

  it('audited() records success, or failure with the reason, and rethrows', async () => {
    const { db, rows } = fakeDb();
    const audit = new AuditService(db);
    expect(await audited(audit, { orgId: 'o', action: 'member.remove' }, async () => 7)).to.equal(
      7,
    );
    const refused = await audited(audit, { orgId: 'o', action: 'member.remove' }, async () => {
      throw new Error('last org admin');
    }).catch((e) => e.message);
    expect(refused).to.equal('last org admin');
    expect(rows.map((r) => `${r.outcome}:${r.reason}`)).to.deep.equal([
      'success:null',
      'failure:last org admin',
    ]);
  });
});
