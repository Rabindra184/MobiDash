import { expect } from 'chai';
import * as sinon from 'sinon';
import { AppInstaller } from '../../src/apps/AppInstaller';

describe('AppInstaller', () => {
  let installer: AppInstaller;
  let repoStub: any;
  let nodeRegistryStub: any;
  let controlProxyStub: any;

  beforeEach(() => {
    repoStub = {
      getAppById: sinon.stub(),
    };
    nodeRegistryStub = {
      findNodeForDevice: sinon.stub(),
    };
    controlProxyStub = {
      sendInstallCommand: sinon.stub().resolves({ success: true }),
    };
    installer = new AppInstaller(repoStub, nodeRegistryStub, controlProxyStub);
  });

  it('should throw if app not found in repository', async () => {
    repoStub.getAppById.resolves(null);
    try {
      await installer.installOnDevice('nonexistent-app', 'device-udid');
      expect.fail('Should have thrown');
    } catch (err: any) {
      expect(err.message).to.include('App not found');
    }
  });

  it('should throw if device node not found', async () => {
    repoStub.getAppById.resolves({ id: 'app-1', filepath: '/tmp/app.apk', name: 'test.apk' });
    nodeRegistryStub.findNodeForDevice.resolves(null);
    try {
      await installer.installOnDevice('app-1', 'unknown-device');
      expect.fail('Should have thrown');
    } catch (err: any) {
      expect(err.message).to.include('not found');
    }
  });

  it('should send install command to node via control proxy', async () => {
    repoStub.getAppById.resolves({ id: 'app-1', filepath: '/tmp/app.apk', name: 'test.apk', platform: 'android' });
    nodeRegistryStub.findNodeForDevice.resolves({ nodeId: 'node-1', socketId: 'sock-1' });

    const result = await installer.installOnDevice('app-1', 'device-123');
    expect(result.success).to.be.true;
    expect(controlProxyStub.sendInstallCommand.calledOnce).to.be.true;
    const callArgs = controlProxyStub.sendInstallCommand.firstCall.args;
    expect(callArgs[0]).to.equal('sock-1');
    expect(callArgs[1]).to.equal('device-123');
    expect(callArgs[2]).to.include('/tmp/app.apk');
  });
});
