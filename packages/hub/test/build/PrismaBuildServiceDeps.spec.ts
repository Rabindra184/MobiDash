import { expect } from 'chai';
import * as sinon from 'sinon';
import { createPrismaBuildServiceDeps } from '../../src/build/PrismaBuildServiceDeps';

describe('PrismaBuildServiceDeps', () => {
  let prisma: any;

  beforeEach(() => {
    prisma = {
      build: {
        findFirst: sinon.stub(),
        create: sinon.stub(),
        update: sinon.stub(),
        findMany: sinon.stub().resolves([]),
      },
      session: {
        groupBy: sinon.stub().resolves([]),
        count: sinon.stub().resolves(0),
      },
    };
  });

  afterEach(() => sinon.restore());

  it('findBuildByName queries prisma.build.findFirst with name filter', async () => {
    prisma.build.findFirst.resolves({ id: 'b1', name: 'nightly', status: 'RUNNING', startTime: new Date() });
    const deps = createPrismaBuildServiceDeps(prisma);
    const result = await deps.findBuildByName('nightly');
    expect(result!.id).to.equal('b1');
    expect(prisma.build.findFirst.calledOnce).to.be.true;
    expect(prisma.build.findFirst.firstCall.args[0].where.name).to.equal('nightly');
  });

  it('createBuild calls prisma.build.create with the name and RUNNING status', async () => {
    prisma.build.create.resolves({ id: 'b2', name: 'release', status: 'RUNNING', startTime: new Date() });
    const deps = createPrismaBuildServiceDeps(prisma);
    const build = await deps.createBuild('release');
    expect(build.name).to.equal('release');
    expect(prisma.build.create.calledOnce).to.be.true;
    const createArgs = prisma.build.create.firstCall.args[0].data;
    expect(createArgs.name).to.equal('release');
    expect(createArgs.status).to.equal('RUNNING');
  });

  it('updateBuild passes the data through to prisma.build.update', async () => {
    prisma.build.update.resolves({});
    const deps = createPrismaBuildServiceDeps(prisma);
    const endTime = new Date();
    await deps.updateBuild('b1', { status: 'COMPLETED', endTime });
    expect(prisma.build.update.calledOnce).to.be.true;
    const args = prisma.build.update.firstCall.args[0];
    expect(args.where.id).to.equal('b1');
    expect(args.data.status).to.equal('COMPLETED');
  });

  it('listBuilds returns all builds ordered by createdAt desc', async () => {
    const builds = [
      { id: 'b1', name: 'nightly', status: 'RUNNING', startTime: new Date() },
      { id: 'b2', name: 'release', status: 'COMPLETED', startTime: new Date() },
    ];
    prisma.build.findMany.resolves(builds);
    const deps = createPrismaBuildServiceDeps(prisma);
    const result = await deps.listBuilds();
    expect(result).to.have.length(2);
    expect(prisma.build.findMany.firstCall.args[0].orderBy.createdAt).to.equal('desc');
  });

  it('countSessionsByBuild aggregates by status and counts total', async () => {
    prisma.session.groupBy.resolves([
      { status: 'success', _count: { _all: 3 } },
      { status: 'failed',  _count: { _all: 2 } },
      { status: 'running', _count: { _all: 1 } },
    ]);
    prisma.session.count.resolves(6);

    const deps = createPrismaBuildServiceDeps(prisma);
    const stats = await deps.countSessionsByBuild('b1');
    expect(stats.total).to.equal(6);
    expect(stats.passed).to.equal(3);
    expect(stats.failed).to.equal(2);

    // Verify the groupBy was called with the right filter
    const groupByArgs = prisma.session.groupBy.firstCall.args[0];
    expect(groupByArgs.where.buildId).to.equal('b1');
  });
});
