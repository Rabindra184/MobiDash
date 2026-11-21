import { expect } from 'chai';
import sinon from 'sinon';
import express from 'express';
import request from 'supertest';
import { listenLocal } from '../support/listenLocal';
import { createDashboardRouter } from '../../src/routers/dashboard.router';

describe('Dashboard Router', () => {
  let app: express.Application;
  let mockPrisma: any;

  beforeEach(() => {
    mockPrisma = {
      session: {
        findFirst: sinon.stub(),
        findMany: sinon.stub().resolves([]),
      },
      build: {
        findMany: sinon.stub().resolves([]),
      },
      sessionLog: {
        findMany: sinon.stub().resolves([]),
      },
      log: {
        findMany: sinon.stub().resolves([]),
      },
      profiling: {
        findMany: sinon.stub().resolves([]),
      },
      webConfig: {
        findMany: sinon.stub().resolves([]),
        findUnique: sinon.stub().resolves(null),
        upsert: sinon.stub().resolves({}),
      },
    };
  });

  describe('GET /xenon/api/dashboard/session', () => {
    it('should return sessions with default ordering', async () => {
      const fakeSessions = [
        { id: 's1', status: 'running', devicePlatform: 'android' },
        { id: 's2', status: 'success', devicePlatform: 'ios' },
      ];
      mockPrisma.session.findMany.resolves(fakeSessions);

      app = express();
      app.use('/xenon/api/dashboard', createDashboardRouter(mockPrisma));

      const res = await request(await listenLocal(app)).get('/xenon/api/dashboard/session');
      expect(res.status).to.equal(200);
      expect(res.body).to.have.length(2);
      expect(res.body[0].id).to.equal('s1');
    });

    it('should filter sessions by status query param', async () => {
      mockPrisma.session.findMany.resolves([]);

      app = express();
      app.use('/xenon/api/dashboard', createDashboardRouter(mockPrisma));

      await request(await listenLocal(app)).get('/xenon/api/dashboard/session?status=failed');

      const where = mockPrisma.session.findMany.firstCall.args[0].where;
      expect(where.status).to.equal('failed');
    });

    it('should filter sessions by platform query param', async () => {
      mockPrisma.session.findMany.resolves([]);

      app = express();
      app.use('/xenon/api/dashboard', createDashboardRouter(mockPrisma));

      await request(await listenLocal(app)).get('/xenon/api/dashboard/session?platform=ios');

      const where = mockPrisma.session.findMany.firstCall.args[0].where;
      expect(where.devicePlatform).to.equal('ios');
    });

    it('should filter sessions by buildId query param', async () => {
      mockPrisma.session.findMany.resolves([]);

      app = express();
      app.use('/xenon/api/dashboard', createDashboardRouter(mockPrisma));

      await request(await listenLocal(app)).get('/xenon/api/dashboard/session?buildId=b1');

      const where = mockPrisma.session.findMany.firstCall.args[0].where;
      expect(where.buildId).to.equal('b1');
    });

    it('should support free-text search via query param', async () => {
      mockPrisma.session.findMany.resolves([]);

      app = express();
      app.use('/xenon/api/dashboard', createDashboardRouter(mockPrisma));

      await request(await listenLocal(app)).get('/xenon/api/dashboard/session?query=login');

      const where = mockPrisma.session.findMany.firstCall.args[0].where;
      expect(where.OR).to.be.an('array');
      expect(where.OR.length).to.be.greaterThan(0);
    });
  });

  describe('GET /xenon/api/dashboard/build', () => {
    it('should return builds with session counts', async () => {
      mockPrisma.build.findMany.resolves([
        {
          id: 'b1',
          name: 'Build 1',
          _count: { sessions: 3 },
          sessions: [{ status: 'success' }, { status: 'failed' }, { status: 'running' }],
        },
      ]);

      app = express();
      app.use('/xenon/api/dashboard', createDashboardRouter(mockPrisma));

      const res = await request(await listenLocal(app)).get('/xenon/api/dashboard/build');
      expect(res.status).to.equal(200);
      expect(res.body[0].sessionCount).to.equal(3);
      expect(res.body[0].passedCount).to.equal(1);
      expect(res.body[0].failedCount).to.equal(1);
      expect(res.body[0].runningCount).to.equal(1);
      expect(res.body[0].sessions).to.be.undefined;
    });
  });

  describe('Session-scoped endpoints', () => {
    it('should return 404 for invalid session ID', async () => {
      mockPrisma.session.findFirst.resolves(null);

      app = express();
      app.use('/xenon/api/dashboard', createDashboardRouter(mockPrisma));

      const res = await request(await listenLocal(app)).get(
        '/xenon/api/dashboard/session/invalid-id/session_log',
      );
      expect(res.status).to.equal(404);
      expect(res.body.error).to.be.true;
    });

    it('should allow manual_ prefixed sessions without DB lookup', async () => {
      mockPrisma.sessionLog.findMany.resolves([]);

      app = express();
      app.use('/xenon/api/dashboard', createDashboardRouter(mockPrisma));

      const res = await request(await listenLocal(app)).get(
        '/xenon/api/dashboard/session/manual_abc/session_log',
      );
      expect(res.status).to.equal(200);
    });
  });
});
