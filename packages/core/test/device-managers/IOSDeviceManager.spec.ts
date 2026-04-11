import { expect } from 'chai';
import * as sinon from 'sinon';
import { EventEmitter } from 'events';
import { IOSDeviceManager } from '../../src/device-managers/IOSDeviceManager';
import { ProcessRegistry } from '../../src/process/ProcessRegistry';
import { Platform, DeviceStatus } from '../../src/enums';

describe('IOSDeviceManager', () => {
  let registry: ProcessRegistry;
  let manager: IOSDeviceManager;

  beforeEach(() => {
    registry = new ProcessRegistry();
    manager = new IOSDeviceManager(registry);
  });

  afterEach(() => sinon.restore());

  it('should instantiate without throwing', () => {
    expect(manager).to.be.instanceOf(IOSDeviceManager);
  });

  it('should expose a processRegistry', () => {
    expect((manager as any).processRegistry).to.equal(registry);
  });

  it('should kill all processes on shutdown via registry', () => {
    const killAllStub = sinon.stub(registry, 'killAll');
    manager.shutdown();
    expect(killAllStub.calledOnce).to.be.true;
  });
});

describe('IOSDeviceManager command methods (stubbed spawn)', () => {
  let mgr: IOSDeviceManager;
  let spawnStub: sinon.SinonStub;

  function makeFakeProcess(exitCode = 0, stdout = '', stderr = '') {
    const proc: any = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.kill = sinon.stub();
    proc.killed = false;
    setImmediate(() => {
      if (stdout) proc.stdout.emit('data', Buffer.from(stdout));
      if (stderr) proc.stderr.emit('data', Buffer.from(stderr));
      proc.emit('close', exitCode);
    });
    return proc;
  }

  beforeEach(() => {
    spawnStub = sinon.stub();
    mgr = new IOSDeviceManager(new ProcessRegistry(), { spawnFn: spawnStub });
  });

  afterEach(() => sinon.restore());

  it('should expose platform === "ios"', () => {
    expect(mgr.platform).to.equal('ios');
  });

  it('should throw on tap (not supported without WDA)', async () => {
    try {
      await mgr.tap!('udid', 10, 20);
      expect.fail('should have thrown');
    } catch (err: any) {
      expect(err.message).to.include('WDAClient');
    }
  });

  it('should throw on swipe (not supported without WDA)', async () => {
    try {
      await mgr.swipe!('udid', 0, 0, 100, 100, 500);
      expect.fail('should have thrown');
    } catch (err: any) {
      expect(err.message).to.include('WDAClient');
    }
  });

  it('installApp should spawn xcrun simctl install', async () => {
    spawnStub.returns(makeFakeProcess(0, ''));
    await mgr.installApp!('sim-1', '/tmp/MyApp.app');
    expect(spawnStub.calledOnce).to.be.true;
    expect(spawnStub.firstCall.args[0]).to.equal('xcrun');
    expect(spawnStub.firstCall.args[1]).to.deep.equal([
      'simctl', 'install', 'sim-1', '/tmp/MyApp.app',
    ]);
  });

  it('uninstallApp should spawn xcrun simctl uninstall', async () => {
    spawnStub.returns(makeFakeProcess(0, ''));
    await mgr.uninstallApp!('sim-1', 'com.example.app');
    expect(spawnStub.firstCall.args[1]).to.deep.equal([
      'simctl', 'uninstall', 'sim-1', 'com.example.app',
    ]);
  });

  it('listApps should return installed bundle IDs via simctl listapps', async () => {
    const fakeOutput = 'com.apple.example\ncom.test.foo\n';
    spawnStub.returns(makeFakeProcess(0, fakeOutput));
    const apps = await mgr.listApps!('sim-1');
    expect(apps).to.be.an('array');
    expect(apps.length).to.be.greaterThan(0);
  });

  it('getScreenshot should spawn xcrun simctl io screenshot and return base64', async () => {
    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xaa, 0xbb]);
    const proc: any = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.kill = sinon.stub();
    proc.killed = false;
    setImmediate(() => {
      proc.stdout.emit('data', fakePng);
      proc.emit('close', 0);
    });
    spawnStub.returns(proc);
    const result = await mgr.getScreenshot!('sim-1');
    expect(result).to.equal(fakePng.toString('base64'));
  });

  it('getLogs should spawn xcrun simctl spawn log show', async () => {
    spawnStub.returns(makeFakeProcess(0, 'Log line 1\nLog line 2\n'));
    const logs = await mgr.getLogs!('sim-1');
    expect(logs).to.include('Log line 1');
    expect(spawnStub.firstCall.args[0]).to.equal('xcrun');
  });

  it('checkHealth should report healthy if simctl bootstatus returns 0', async () => {
    spawnStub.returns(makeFakeProcess(0, 'Device booted'));
    const health = await mgr.checkHealth!({
      id: 'sim-1',
      udid: 'sim-1',
      nodeId: 'local',
      platform: Platform.IOS,
      version: '17.0',
      name: 'iPhone',
      status: DeviceStatus.FREE,
      lastUsedAt: null,
    });
    expect((health as any).healthStatus).to.equal('healthy');
  });

  it('getDevices should return simulators via simctl list --json', async () => {
    const fakeJson = JSON.stringify({
      devices: {
        'com.apple.CoreSimulator.SimRuntime.iOS-17-0': [
          {
            udid: 'sim-uuid-1',
            name: 'iPhone 15',
            state: 'Booted',
            isAvailable: true,
            deviceTypeIdentifier: 'com.apple.iphone15',
          },
          {
            udid: 'sim-uuid-2',
            name: 'iPhone SE',
            state: 'Shutdown',
            isAvailable: true,
            deviceTypeIdentifier: 'com.apple.iphonese',
          },
        ],
      },
    });
    // getDevices calls simctl list first, then `ios list` (which will fail with this single stub);
    // use onFirstCall for simctl, onSecondCall for ios list to reject.
    spawnStub.onFirstCall().returns(makeFakeProcess(0, fakeJson));
    spawnStub.onSecondCall().returns(makeFakeProcess(1, '', 'ios not found'));

    const devices = await mgr.getDevices!();
    expect(devices).to.be.an('array');
    expect(devices.length).to.be.at.least(2);
    expect(devices[0].platform).to.equal(Platform.IOS);
  });
});
