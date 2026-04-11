import { expect } from 'chai';
import sinon from 'sinon';
import { DashboardCommands } from '../../src/dashboard/DashboardCommands';

describe('DashboardCommands', () => {
  let commands: DashboardCommands;
  let mockPrisma: any;
  let mockBroadcaster: any;

  beforeEach(() => {
    mockPrisma = {
      session: {
        findUnique: sinon.stub(),
        update: sinon.stub(),
      },
      log: {
        create: sinon.stub().resolves({}),
      },
      sessionLog: {
        create: sinon.stub().resolves({}),
      },
    };
    mockBroadcaster = {
      emitSessionStopped: sinon.stub(),
    };
    commands = new DashboardCommands(mockPrisma, mockBroadcaster);
  });

  it('should detect xenon-prefixed commands', () => {
    expect(commands.isDashboardCommand('xenon: setSessionName')).to.be.true;
    expect(commands.isDashboardCommand('xe:setSessionStatus')).to.be.true;
    expect(commands.isDashboardCommand('click')).to.be.false;
  });

  it('should process setSessionName from object args', async () => {
    mockPrisma.session.update.resolves({});
    const req: any = { body: { script: 'xenon: setSessionName', args: [{ name: 'Login Test' }] } };
    const res: any = { status: sinon.stub().returnsThis(), json: sinon.stub() };

    await commands.process('s1', req, res);

    expect(mockPrisma.session.update.calledOnce).to.be.true;
    const updateData = mockPrisma.session.update.firstCall.args[0].data;
    expect(updateData.name).to.equal('Login Test');
    expect(res.status.calledWith(200)).to.be.true;
  });

  it('should process setSessionName from string args', async () => {
    mockPrisma.session.update.resolves({});
    const req: any = { body: { script: 'xenon: setSessionName', args: ['My Test'] } };
    const res: any = { status: sinon.stub().returnsThis(), json: sinon.stub() };

    await commands.process('s1', req, res);

    const updateData = mockPrisma.session.update.firstCall.args[0].data;
    expect(updateData.name).to.equal('My Test');
  });

  it('should process setSessionStatus and normalize "passed" to "success"', async () => {
    mockPrisma.session.update.resolves({});
    const req: any = { body: { script: 'xenon: setSessionStatus', args: [{ status: 'passed' }] } };
    const res: any = { status: sinon.stub().returnsThis(), json: sinon.stub() };

    await commands.process('s1', req, res);

    const updateData = mockPrisma.session.update.firstCall.args[0].data;
    expect(updateData.status).to.equal('success');
    expect(mockBroadcaster.emitSessionStopped.calledOnce).to.be.true;
  });

  it('should process debug command', async () => {
    const req: any = { body: { script: 'xenon: debug', args: ['something happened'] } };
    const res: any = { status: sinon.stub().returnsThis(), json: sinon.stub() };

    await commands.process('s1', req, res);

    expect(mockPrisma.log.create.calledOnce).to.be.true;
    const logData = mockPrisma.log.create.firstCall.args[0].data;
    expect(logData.logType).to.equal('DEBUG');
    expect(logData.message).to.equal('something happened');
  });

  it('should process addTag and append to existing tags', async () => {
    mockPrisma.session.findUnique.resolves({ tags: '["smoke"]' });
    mockPrisma.session.update.resolves({});

    const req: any = { body: { script: 'xenon: addTag', args: ['regression'] } };
    const res: any = { status: sinon.stub().returnsThis(), json: sinon.stub() };

    await commands.process('s1', req, res);

    const updateData = mockPrisma.session.update.firstCall.args[0].data;
    const tags = JSON.parse(updateData.tags);
    expect(tags).to.deep.equal(['smoke', 'regression']);
  });
});
