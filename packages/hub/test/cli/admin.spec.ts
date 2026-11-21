import { expect } from 'chai';
import { parseAdminArgs, runAdmin } from '../../src/cli/admin';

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
});
