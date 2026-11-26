import { expect } from 'chai';
import sinon from 'sinon';
import {
  getOrCreateNewBuild,
  getSessionById,
  updateSessionDetails,
  cleanupZombieSessions,
} from '../../../src/dashboard/services/session-service';

describe('SessionService', () => {
  let mockPrisma: any;

  beforeEach(() => {
    mockPrisma = {
      build: {
        findFirst: sinon.stub(),
        create: sinon.stub(),
        update: sinon.stub(),
      },
      session: {
        findFirst: sinon.stub(),
        findUnique: sinon.stub(),
        findMany: sinon.stub(),
        update: sinon.stub(),
        updateMany: sinon.stub(),
        count: sinon.stub().resolves(0),
      },
    };
  });

  describe('getOrCreateNewBuild', () => {
    it('should create a new build if none exists', async () => {
      mockPrisma.build.findFirst.resolves(null);
      mockPrisma.build.create.resolves({ id: 'b1', name: 'My Build' });

      const build = await getOrCreateNewBuild('My Build', mockPrisma);
      expect(build.name).to.equal('My Build');
      expect(mockPrisma.build.create.calledOnce).to.be.true;
    });

    it('should reuse a build if updated within 30 minutes', async () => {
      const recentBuild = {
        id: 'b1',
        name: 'My Build',
        updatedAt: new Date(),
      };
      mockPrisma.build.findFirst.resolves(recentBuild);
      mockPrisma.build.update.resolves(recentBuild);

      const build = await getOrCreateNewBuild('My Build', mockPrisma);
      expect(build.id).to.equal('b1');
      expect(mockPrisma.build.update.calledOnce).to.be.true;
      expect(mockPrisma.build.create.called).to.be.false;
    });

    it('should create a new build if existing one is stale (>30 min)', async () => {
      const staleBuild = {
        id: 'b1',
        name: 'My Build',
        updatedAt: new Date(Date.now() - 60 * 60 * 1000),
      };
      mockPrisma.build.findFirst.resolves(staleBuild);
      mockPrisma.build.create.resolves({ id: 'b2', name: 'My Build' });

      const build = await getOrCreateNewBuild('My Build', mockPrisma);
      expect(build.id).to.equal('b2');
      expect(mockPrisma.build.create.calledOnce).to.be.true;
    });
  });

  describe('cleanupZombieSessions', () => {
    it('should mark all running sessions as failed on startup', async () => {
      mockPrisma.session.findMany.resolves([{ id: 's1', status: 'running' }]);
      mockPrisma.session.updateMany.resolves({ count: 1 });
      mockPrisma.session.count.resolves(0);

      await cleanupZombieSessions([], mockPrisma);
      expect(mockPrisma.session.updateMany.calledOnce).to.be.true;
      const updateCall = mockPrisma.session.updateMany.firstCall.args[0];
      expect(updateCall.data.status).to.equal('failed');
    });

    it("files only the default organisation's build-less sessions under its Default Build", async () => {
      mockPrisma.session.findMany.resolves([]);
      mockPrisma.session.count.resolves(2);
      mockPrisma.build.findFirst.resolves(null);
      mockPrisma.build.create.resolves({ id: 'b-default' });
      await cleanupZombieSessions([], mockPrisma);
      expect(mockPrisma.session.count.firstCall.args[0].where).to.deep.equal({
        buildId: null,
        organizationId: 'org_default',
      });
      expect(mockPrisma.session.updateMany.lastCall.args[0]).to.deep.equal({
        where: { buildId: null, organizationId: 'org_default' },
        data: { buildId: 'b-default' },
      });
    });

    it('should skip sessions in ignoreSessionIds', async () => {
      mockPrisma.session.findMany.resolves([]);
      mockPrisma.session.updateMany.resolves({ count: 0 });
      mockPrisma.session.count.resolves(0);

      await cleanupZombieSessions(['s1'], mockPrisma);
      const where = mockPrisma.session.findMany.firstCall.args[0].where;
      expect(where.id.notIn).to.deep.equal(['s1']);
    });
  });
});
