// packages/hub/test/reservation/DeviceBlockManager.spec.ts
import { expect } from 'chai';
import * as sinon from 'sinon';
import { DeviceBlockManager } from '../../src/reservation/DeviceBlockManager';

const ORG = 'org_b';

describe('DeviceBlockManager', () => {
  let manager: DeviceBlockManager;
  let prismaStub: any;
  let admin: any;

  beforeEach(() => {
    prismaStub = {
      device: {
        findFirst: sinon.stub(),
        update: sinon.stub(),
      },
    };
    admin = {
      enterMaintenance: sinon.stub().resolves('MAINTENANCE'),
      exitMaintenance: sinon.stub().resolves('AVAILABLE'),
      quarantine: sinon.stub().resolves('QUARANTINED'),
      unquarantine: sinon.stub().resolves('AVAILABLE'),
    };
    manager = new DeviceBlockManager(prismaStub, admin);
  });

  describe('block/unblock', () => {
    it('should block a device by putting it in maintenance', async () => {
      await manager.blockDevice(ORG, 'dev-1', 'cracked screen');
      expect(admin.enterMaintenance.firstCall.args).to.deep.equal([ORG, 'dev-1', 'cracked screen']);
    });

    it('should unblock a device', async () => {
      await manager.unblockDevice(ORG, 'dev-1');
      expect(admin.exitMaintenance.firstCall.args).to.deep.equal([ORG, 'dev-1']);
    });

    it('should throw if device not found on block', async () => {
      admin.enterMaintenance.rejects(new Error('Device not found: nonexistent'));
      let message = '';
      await manager.blockDevice(ORG, 'nonexistent').catch((err) => (message = err.message));
      expect(message).to.equal('Device not found: nonexistent');
    });

    it('should quarantine and release from quarantine', async () => {
      await manager.quarantineDevice(ORG, 'dev-1', 'keeps rebooting');
      await manager.unquarantineDevice(ORG, 'dev-1');
      expect(admin.quarantine.firstCall.args).to.deep.equal([ORG, 'dev-1', 'keeps rebooting']);
      expect(admin.unquarantine.firstCall.args).to.deep.equal([ORG, 'dev-1']);
    });
  });

  describe('tags', () => {
    it('should update device tags', async () => {
      prismaStub.device.findFirst.resolves({ id: 'db-1', udid: 'dev-1', tags: null });
      prismaStub.device.update.resolves({});

      await manager.updateTags(ORG, 'dev-1', ['smoke', 'regression']);

      expect(prismaStub.device.findFirst.firstCall.args[0].where).to.deep.equal({
        udid: 'dev-1',
        organizationId: ORG,
      });
      const updateArg = prismaStub.device.update.firstCall.args[0];
      expect(updateArg.data.tags).to.equal(JSON.stringify(['smoke', 'regression']));
    });

    it('should get device tags as parsed array', async () => {
      prismaStub.device.findFirst.resolves({ id: 'db-1', udid: 'dev-1', tags: '["smoke","ci"]' });
      expect(await manager.getTags(ORG, 'dev-1')).to.deep.equal(['smoke', 'ci']);
    });

    it('should return empty array if no tags set', async () => {
      prismaStub.device.findFirst.resolves({ id: 'db-1', udid: 'dev-1', tags: null });
      expect(await manager.getTags(ORG, 'dev-1')).to.deep.equal([]);
    });
  });
});
