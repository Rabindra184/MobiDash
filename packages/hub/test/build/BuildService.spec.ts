import { expect } from 'chai';
import * as sinon from 'sinon';
import { BuildService } from '../../src/build/BuildService';

describe('BuildService', () => {
  let service:     BuildService;
  let findBuild:   sinon.SinonStub;
  let createBuild: sinon.SinonStub;
  let updateBuild: sinon.SinonStub;
  let listBuilds:  sinon.SinonStub;
  let countSessions: sinon.SinonStub;

  beforeEach(() => {
    findBuild     = sinon.stub();
    createBuild   = sinon.stub();
    updateBuild   = sinon.stub();
    listBuilds    = sinon.stub();
    countSessions = sinon.stub();

    service = new BuildService({
      findBuildByName:      findBuild,
      createBuild,
      updateBuild,
      listBuilds,
      countSessionsByBuild: countSessions,
    });
  });

  afterEach(() => sinon.restore());

  it('getOrCreateBuild should return existing build if name matches', async () => {
    const existing = { id: 'b1', name: 'nightly', status: 'RUNNING', startTime: new Date() };
    findBuild.resolves(existing);

    const result = await service.getOrCreateBuild('nightly');
    expect(result.id).to.equal('b1');
    expect(createBuild.called).to.be.false;
  });

  it('getOrCreateBuild should create new build if no match found', async () => {
    findBuild.resolves(null);
    const newBuild = { id: 'b2', name: 'release', status: 'RUNNING', startTime: new Date() };
    createBuild.resolves(newBuild);

    const result = await service.getOrCreateBuild('release');
    expect(result.id).to.equal('b2');
    expect(createBuild.calledOnce).to.be.true;
    expect(createBuild.firstCall.args[0]).to.equal('release');
  });

  it('endBuild should mark build as complete with stats', async () => {
    updateBuild.resolves();
    countSessions.resolves({ total: 10, passed: 8, failed: 2 });

    await service.endBuild('b1');

    expect(updateBuild.calledOnce).to.be.true;
    const updateArgs = updateBuild.firstCall.args;
    expect(updateArgs[0]).to.equal('b1');
    expect(updateArgs[1].status).to.equal('COMPLETED');
    expect(updateArgs[1].endTime).to.be.instanceOf(Date);
  });

  it('listAll should return all builds', async () => {
    const builds = [
      { id: 'b1', name: 'nightly', status: 'RUNNING' },
      { id: 'b2', name: 'release', status: 'COMPLETED' },
    ];
    listBuilds.resolves(builds);

    const result = await service.listAll();
    expect(result).to.have.length(2);
    expect(result[0].name).to.equal('nightly');
  });
});
