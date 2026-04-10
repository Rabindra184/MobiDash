import { expect }              from 'chai';
import * as sinon              from 'sinon';
import { LocalSessionManager } from '../../src/session/LocalSessionManager';
import { HealingOrchestrator } from '@xenon/core';
import { StreamManager }       from '../../src/stream/StreamManager';
import { ProcessRegistry }     from '@xenon/core';

describe('LocalSessionManager', () => {
  let manager: LocalSessionManager;
  let healStub: sinon.SinonStub;

  beforeEach(() => {
    healStub = sinon.stub().resolves({ healed: false });
    const orchestrator  = { heal: healStub } as unknown as HealingOrchestrator;
    const streamManager = new StreamManager({
      processRegistry: new ProcessRegistry(),
      maxConcurrent:   10,
    });
    manager = new LocalSessionManager({ orchestrator, streamManager, appiumPort: 4724 });
  });

  afterEach(() => sinon.restore());

  it('should start empty', () => {
    expect(manager.activeSessions()).to.equal(0);
  });

  it('should register a new session', () => {
    manager.addSession('sess-1', 'emulator-5554', 'android');
    expect(manager.activeSessions()).to.equal(1);
  });

  it('should remove a session on end', () => {
    manager.addSession('sess-1', 'emulator-5554', 'android');
    manager.endSession('sess-1');
    expect(manager.activeSessions()).to.equal(0);
  });

  it('should call healing when findElement fails', async () => {
    manager.addSession('sess-1', 'emulator-5554', 'android');
    const result = await manager.onFindElementFailed('sess-1', '#btn', '<xml/>');
    expect(healStub.calledOnce).to.be.true;
  });
});
