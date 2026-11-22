import { expect } from 'chai';
import {
  parseAdminArgs,
  parseCreateUserArgs,
  readAdminPassword,
  runAdmin,
} from '../../src/cli/admin';
import { currentAuditContext } from '../../src/audit/context';

function fakeDb(orgs: string[] = ['org_default']) {
  const created: any = { accounts: [], keys: [], deleted: [] };
  const db = {
    organization: {
      findUnique: async ({ where }: any) => (orgs.includes(where.id) ? where : null),
    },
    serviceAccount: {
      create: async ({ data }: any) => {
        const row = { id: `sa_${created.accounts.length + 1}`, disabledAt: null, ...data };
        created.accounts.push(row);
        return row;
      },
      delete: async ({ where }: any) => created.deleted.push(where.id),
    },
    apiKey: {
      create: async ({ data }: any) => {
        const row = { id: 'k1', createdAt: new Date(), revokedAt: null, lastUsedAt: null, ...data };
        created.keys.push(row);
        return row;
      },
    },
  };
  return { db, created };
}

describe('admin CLI', () => {
  describe('parseAdminArgs', () => {
    it('parses create-key options', () => {
      expect(
        parseAdminArgs([
          'create-key',
          '--org',
          'org_default',
          '--role',
          'engineer',
          '--name',
          'ci',
          '--scopes',
          'devices:read,sessions:create',
        ]),
      ).to.deep.equal({
        command: 'create-key',
        orgId: 'org_default',
        role: 'engineer',
        name: 'ci',
        scopes: ['devices:read', 'sessions:create'],
      });
    });

    it('defaults to all scopes and accepts --opt=value', () => {
      expect(parseAdminArgs(['create-key', '--org=o', '--role=viewer', '--name=n'])).to.include({
        scopes: 'all',
      });
    });

    it('rejects an unknown command, bad role, bad scope, and missing or unknown options', () => {
      expect(() => parseAdminArgs(['frobnicate'])).to.throw(/Unknown admin command/);
      expect(() => parseAdminArgs([])).to.throw(/Usage/);
      expect(() =>
        parseAdminArgs(['create-key', '--org', 'o', '--role', 'root', '--name', 'n']),
      ).to.throw(/role/);
      expect(() =>
        parseAdminArgs(['create-key', '--org', 'o', '--role', 'platform_admin', '--name', 'n']),
      ).to.throw(/role/);
      expect(() =>
        parseAdminArgs([
          'create-key',
          '--org',
          'o',
          '--role',
          'viewer',
          '--name',
          'n',
          '--scopes',
          'bogus',
        ]),
      ).to.throw(/scope/);
      expect(() => parseAdminArgs(['create-key', '--org', 'o', '--role', 'viewer'])).to.throw(
        /--name/,
      );
      expect(() =>
        parseAdminArgs([
          'create-key',
          '--org',
          'o',
          '--role',
          'viewer',
          '--name',
          'n',
          '--wat',
          'x',
        ]),
      ).to.throw(/Unknown option/);
    });
  });

  describe('runAdmin', () => {
    it('creates a service account and returns exactly one xk_ line', async () => {
      const { db, created } = fakeDb();
      const out = await runAdmin(
        [
          'create-key',
          '--org',
          'org_default',
          '--role',
          'org_admin',
          '--name',
          'ci',
          '--scopes',
          'devices:read',
        ],
        db,
      );
      expect(out).to.match(/^xk_[A-Za-z0-9_-]{8}_[A-Za-z0-9_-]{43}$/);
      expect(out).to.not.include('\n');
      expect(created.accounts[0]).to.include({
        organizationId: 'org_default',
        role: 'org_admin',
        name: 'ci',
        createdBy: 'cli',
      });
      expect(created.keys[0]).to.include({ ownerType: 'service_account', ownerId: 'sa_1' });
      expect(created.keys[0].scopes).to.deep.equal(['devices:read']);
      expect(created.keys[0].hash).to.match(/^[0-9a-f]{64}$/);
    });

    it('audits what it creates as the system actor cli, without the key', async () => {
      const { db } = fakeDb();
      const seen: any[] = [];
      const audit = {
        record: async (event: any) => {
          seen.push({ ...event, actor: event.actor ?? currentAuditContext()?.actor });
        },
      };
      const key = await runAdmin(
        ['create-key', '--org', 'org_default', '--role', 'engineer', '--name', 'ci'],
        db,
        { audit },
      );
      expect(seen.map((e) => e.action)).to.deep.equal(['api_key.create', 'service_account.create']);
      for (const e of seen) {
        expect(e.actor).to.deep.equal({ type: 'system', id: 'cli' });
        expect(e.orgId).to.equal('org_default');
      }
      expect(JSON.stringify(seen)).to.not.include(key);
    });

    it('refuses an unknown organisation without creating anything', async () => {
      const { db, created } = fakeDb([]);
      let err: Error | null = null;
      try {
        await runAdmin(['create-key', '--org', 'nope', '--role', 'viewer', '--name', 'n'], db);
      } catch (e) {
        err = e as Error;
      }
      expect(err?.message).to.match(/organisation.*nope/i);
      expect(created.accounts).to.have.length(0);
    });
  });

  describe('create-user', () => {
    const GOOD = 'x7Kp!q2vNb9z';

    function userDb(orgs: string[] = ['org_default'], failMembership = false) {
      const users: any[] = [];
      const memberships: any[] = [];
      const db = {
        organization: {
          findUnique: async ({ where }: any) => (orgs.includes(where.id) ? where : null),
        },
        user: {
          findUnique: async ({ where }: any) => users.find((u) => u.email === where.email) ?? null,
          create: async ({ data }: any) => {
            const row = { id: `u_${users.length + 1}`, status: 'active', ...data };
            users.push(row);
            return row;
          },
          delete: async ({ where }: any) => {
            users.splice(
              users.findIndex((u) => u.id === where.id),
              1,
            );
          },
        },
        membership: {
          create: async ({ data }: any) => {
            if (failMembership) throw new Error('boom');
            memberships.push(data);
            return data;
          },
        },
      };
      return { db, users, memberships };
    }
    const ARGS = [
      'create-user',
      '--email',
      ' Ann@Example.com',
      '--org',
      'org_default',
      '--role',
      'engineer',
    ];

    it('parses flags, including --platform-admin and --name', () => {
      expect(parseCreateUserArgs([...ARGS, '--platform-admin', '--name', 'Ann'])).to.deep.equal({
        command: 'create-user',
        email: ' Ann@Example.com',
        orgId: 'org_default',
        role: 'engineer',
        name: 'Ann',
        platformAdmin: true,
      });
      expect(parseCreateUserArgs(ARGS).platformAdmin).to.equal(false);
    });

    it('rejects missing flags and platform_admin as a role', () => {
      expect(() => parseCreateUserArgs(['create-user', '--org', 'o', '--role', 'viewer'])).to.throw(
        /Missing --email/,
      );
      expect(() =>
        parseCreateUserArgs(['create-user', '--email', 'a@b.c', '--role', 'viewer']),
      ).to.throw(/Missing --org/);
      expect(() =>
        parseCreateUserArgs([
          'create-user',
          '--email',
          'a@b.c',
          '--org',
          'o',
          '--role',
          'platform_admin',
        ]),
      ).to.throw(/Invalid role/);
    });

    it('creates the user and membership and returns only the user id', async () => {
      const { db, users, memberships } = userDb();
      const out = await runAdmin([...ARGS, '--platform-admin'], db, { password: GOOD });
      expect(out).to.equal('u_1');
      expect(users[0]).to.include({ email: 'ann@example.com', platformAdmin: true });
      expect(users[0].passwordHash).to.match(/^scrypt\$/);
      expect(JSON.stringify(users)).to.not.include(GOOD);
      expect(memberships[0]).to.deep.equal({
        userId: 'u_1',
        organizationId: 'org_default',
        role: 'engineer',
      });
    });

    it('refuses a weak password, an unknown org and a duplicate without leaving rows', async () => {
      const a = userDb();
      let err: Error | null = null;
      await runAdmin(ARGS, a.db, { password: 'password1234' }).catch((e) => (err = e));
      expect((err as any)?.message).to.match(/common/);
      expect(a.users).to.have.length(0);

      const b = userDb([]);
      err = null;
      await runAdmin(ARGS, b.db, { password: GOOD }).catch((e) => (err = e));
      expect((err as any)?.message).to.match(/organisation.*org_default/i);
      expect(b.users).to.have.length(0);

      const c = userDb();
      await runAdmin(ARGS, c.db, { password: GOOD });
      err = null;
      await runAdmin(ARGS, c.db, { password: GOOD }).catch((e) => (err = e));
      expect((err as any)?.message).to.match(/already exists/);
    });

    it('removes the user again when the membership cannot be created', async () => {
      const { db, users } = userDb(['org_default'], true);
      let err: Error | null = null;
      await runAdmin(ARGS, db, { password: GOOD }).catch((e) => (err = e));
      expect((err as any)?.message).to.equal('boom');
      expect(users).to.have.length(0);
    });

    describe('readAdminPassword', () => {
      it('prompts on a TTY and ignores the environment', async () => {
        const pw = await readAdminPassword({
          isTTY: true,
          env: { XENON_ADMIN_PASSWORD: 'from-env' },
          prompt: async () => 'typed',
        });
        expect(pw).to.equal('typed');
      });
      it('asks twice on a TTY and refuses a mismatch', async () => {
        const answers = ['one', 'two'];
        let err: Error | null = null;
        await readAdminPassword({
          isTTY: true,
          env: {},
          prompt: async () => answers.shift()!,
        }).catch((e) => (err = e));
        expect((err as any)?.message).to.match(/do not match/);
      });
      it('uses XENON_ADMIN_PASSWORD when stdin is not a TTY', async () => {
        const pw = await readAdminPassword({
          isTTY: false,
          env: { XENON_ADMIN_PASSWORD: 'from-env' },
          prompt: async () => {
            throw new Error('no prompt');
          },
        });
        expect(pw).to.equal('from-env');
      });
      it('fails clearly with neither', async () => {
        let err: Error | null = null;
        await readAdminPassword({ isTTY: false, env: {}, prompt: async () => '' }).catch(
          (e) => (err = e),
        );
        expect((err as any)?.message).to.match(/XENON_ADMIN_PASSWORD/);
      });
    });
  });
});
