// packages/hub/test/reservation/DeviceBlockManager.spec.ts
import { expect } from 'chai';
import * as sinon from 'sinon';
import { DeviceBlockManager } from '../../src/reservation/DeviceBlockManager';

describe('DeviceBlockManager', () => {
  let manager: DeviceBlockManager;
  let prismaStub: any;

  beforeEach(() => {
    prismaStub = {
      device: {
        findFirst: sinon.stub(),
        update: sinon.stub(),
      },
    };
    manager = new DeviceBlockManager(prismaStub);
  });

  describe('block/unblock', () => {
    it('should block a device', async () => {
      const device = { id: 'db-1', udid: 'dev-1', userBlocked: false };
      prismaStub.device.findFirst.resolves(device);
      prismaStub.device.update.resolves({ ...device, userBlocked: true });

      await manager.blockDevice('dev-1');
      expect(prismaStub.device.update.calledOnce).to.be.true;
      expect(prismaStub.device.update.firstCall.args[0].data.userBlocked).to.be.true;
    });

    it('should unblock a device', async () => {
      const device = { id: 'db-1', udid: 'dev-1', userBlocked: true };
      prismaStub.device.findFirst.resolves(device);
      prismaStub.device.update.resolves({ ...device, userBlocked: false });

      await manager.unblockDevice('dev-1');
      expect(prismaStub.device.update.calledOnce).to.be.true;
      expect(prismaStub.device.update.firstCall.args[0].data.userBlocked).to.be.false;
    });

    it('should throw if device not found on block', async () => {
      prismaStub.device.findFirst.resolves(null);
      try {
        await manager.blockDevice('nonexistent');
        expect.fail('Should have thrown');
      } catch (err: any) {
        expect(err.message).to.include('not found');
      }
    });
  });

  describe('tags', () => {
    it('should update device tags', async () => {
      const device = { id: 'db-1', udid: 'dev-1', tags: null };
      prismaStub.device.findFirst.resolves(device);
      prismaStub.device.update.resolves({ ...device, tags: '["smoke","regression"]' });

      await manager.updateTags('dev-1', ['smoke', 'regression']);
      expect(prismaStub.device.update.calledOnce).to.be.true;
      const updateData = prismaStub.device.update.firstCall.args[0].data;
      expect(updateData.tags).to.equal(JSON.stringify(['smoke', 'regression']));
    });

    it('should get device tags as parsed array', async () => {
      const device = { id: 'db-1', udid: 'dev-1', tags: '["smoke","regression"]' };
      prismaStub.device.findFirst.resolves(device);

      const tags = await manager.getTags('dev-1');
      expect(tags).to.deep.equal(['smoke', 'regression']);
    });

    it('should return empty array if no tags set', async () => {
      const device = { id: 'db-1', udid: 'dev-1', tags: null };
      prismaStub.device.findFirst.resolves(device);

      const tags = await manager.getTags('dev-1');
      expect(tags).to.deep.equal([]);
    });
  });
});
