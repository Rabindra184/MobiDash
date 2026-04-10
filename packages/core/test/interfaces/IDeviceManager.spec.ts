import { expect } from 'chai';
import type { IDeviceManager } from '../../src/interfaces/IDeviceManager';
import type { IDevice } from '../../src/interfaces/IDevice';

describe('IDeviceManager interface', () => {
  it('should be implementable with the required getDevices method', () => {
    const manager: IDeviceManager = {
      getDevices: async (_deviceTypes, _existingDeviceDetails) => [],
    };
    expect(manager.getDevices).to.be.a('function');
  });

  it('should accept all optional interaction methods', () => {
    const manager: IDeviceManager = {
      getDevices: async () => [],
      tap: async (_udid: string, _x: number, _y: number) => {},
      swipe: async (_udid, _x, _y, _endX, _endY, _duration) => {},
      typeText: async (_udid, _text) => {},
      pressKey: async (_udid, _keyCode) => {},
      installApp: async (_udid, _appPath) => {},
      uninstallApp: async (_udid, _bundleId) => {},
      getScreenshot: async (_udid) => 'base64data',
      getClipboard: async (_udid) => 'clipboard',
      setClipboard: async (_udid, _content) => {},
      touchAndHold: async (_udid, _x, _y, _duration) => {},
      lock: async (_udid) => {},
      unlock: async (_udid) => {},
      listApps: async (_udid) => ['com.app1', 'com.app2'],
      getLogs: async (_udid) => 'log output',
      executeShell: async (_udid, _command) => 'shell output',
      getPageSource: async (_udid) => '<hierarchy/>',
    };
    expect(manager.tap).to.be.a('function');
    expect(manager.swipe).to.be.a('function');
    expect(manager.typeText).to.be.a('function');
    expect(manager.pressKey).to.be.a('function');
    expect(manager.installApp).to.be.a('function');
    expect(manager.uninstallApp).to.be.a('function');
    expect(manager.getScreenshot).to.be.a('function');
    expect(manager.getClipboard).to.be.a('function');
    expect(manager.setClipboard).to.be.a('function');
    expect(manager.touchAndHold).to.be.a('function');
    expect(manager.lock).to.be.a('function');
    expect(manager.unlock).to.be.a('function');
    expect(manager.listApps).to.be.a('function');
    expect(manager.getLogs).to.be.a('function');
    expect(manager.executeShell).to.be.a('function');
    expect(manager.getPageSource).to.be.a('function');
  });

  it('should accept health check methods', () => {
    const manager: IDeviceManager = {
      getDevices: async () => [],
      getAdditionalDeviceInfo: async (_device) => ({}),
      checkHealth: async (_device) => ({ healthStatus: 'healthy' }),
      recoverHealth: async (_device) => true,
      readyForSession: async (_device) => true,
    };
    expect(manager.getAdditionalDeviceInfo).to.be.a('function');
    expect(manager.checkHealth).to.be.a('function');
    expect(manager.recoverHealth).to.be.a('function');
    expect(manager.readyForSession).to.be.a('function');
  });

  it('should work with only the required getDevices method (all others optional)', () => {
    const minimalManager: IDeviceManager = {
      getDevices: async () => [],
    };
    expect(minimalManager.tap).to.be.undefined;
    expect(minimalManager.swipe).to.be.undefined;
    expect(minimalManager.getScreenshot).to.be.undefined;
  });
});
