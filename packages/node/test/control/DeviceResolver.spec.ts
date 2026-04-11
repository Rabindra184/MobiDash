import { expect } from 'chai';
import sinon from 'sinon';
import { DeviceResolver } from '../../src/control/DeviceResolver';

describe('DeviceResolver', () => {
  let resolver: DeviceResolver;
  let mockDeviceStore: any;
  let mockAndroidManager: any;
  let mockIOSManager: any;

  beforeEach(() => {
    mockDeviceStore = {
      findDevice: sinon.stub(),
    };
    mockAndroidManager = {
      platform: 'android',
      tap: sinon.stub().resolves(),
      swipe: sinon.stub().resolves(),
      typeText: sinon.stub().resolves(),
      pressKey: sinon.stub().resolves(),
      getScreenshot: sinon.stub().resolves('base64data'),
      getClipboard: sinon.stub().resolves('clipboard'),
      setClipboard: sinon.stub().resolves(),
      lock: sinon.stub().resolves(),
      unlock: sinon.stub().resolves(),
      installApp: sinon.stub().resolves(),
      uninstallApp: sinon.stub().resolves(),
      listApps: sinon.stub().resolves([]),
      getLogs: sinon.stub().resolves('logs'),
      executeShell: sinon.stub().resolves('output'),
    };
    mockIOSManager = {
      platform: 'ios',
      tap: sinon.stub().resolves(),
      swipe: sinon.stub().resolves(),
      typeText: sinon.stub().resolves(),
      pressKey: sinon.stub().resolves(),
      getScreenshot: sinon.stub().resolves('base64data'),
      getClipboard: sinon.stub().resolves('clipboard'),
      setClipboard: sinon.stub().resolves(),
    };
    resolver = new DeviceResolver(mockDeviceStore, [mockAndroidManager, mockIOSManager]);
  });

  it('should resolve a known android device', async () => {
    mockDeviceStore.findDevice.resolves({ udid: 'abc', platform: 'android' });
    const result = await resolver.resolve('abc');
    expect(result).to.not.be.null;
    expect(result!.device.platform).to.equal('android');
    expect(result!.manager).to.equal(mockAndroidManager);
  });

  it('should resolve a known ios device', async () => {
    mockDeviceStore.findDevice.resolves({ udid: 'xyz', platform: 'ios' });
    const result = await resolver.resolve('xyz');
    expect(result!.manager).to.equal(mockIOSManager);
  });

  it('should return null for unknown device', async () => {
    mockDeviceStore.findDevice.resolves(null);
    const result = await resolver.resolve('unknown');
    expect(result).to.be.null;
  });

  it('should return null if no manager matches platform', async () => {
    mockDeviceStore.findDevice.resolves({ udid: 'abc', platform: 'windows' });
    const result = await resolver.resolve('abc');
    expect(result).to.not.be.null;
    expect(result!.manager).to.be.null;
  });
});
