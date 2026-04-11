import { expect } from 'chai';
import * as sinon from 'sinon';
import { EventEmitter } from 'events';
import {
  AndroidDeviceManager,
  withDeviceTimeout,
  SpawnFn,
} from '../../src/device-managers/AndroidDeviceManager';

/**
 * Minimal fake ChildProcess used for stubbing `spawn`. Emits the supplied
 * stdout/stderr/close events asynchronously on the next tick so that listener
 * registration (which happens synchronously inside `runAdb`) completes first.
 */
function makeFakeProcess(exitCode = 0, stdout: string | Buffer = '', stderr = ''): any {
  const proc: any = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.kill = () => {};
  proc.killed = false;
  setImmediate(() => {
    if (stdout && (stdout as any).length > 0) {
      proc.stdout.emit('data', Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout));
    }
    if (stderr && stderr.length > 0) {
      proc.stderr.emit('data', Buffer.from(stderr));
    }
    proc.emit('close', exitCode);
  });
  return proc;
}

describe('AndroidDeviceManager', () => {
  describe('withDeviceTimeout', () => {
    it('should resolve with the value if the promise resolves within the timeout', async () => {
      const fast = Promise.resolve('result');
      const result = await withDeviceTimeout(fast, 1000);
      expect(result).to.equal('result');
    });

    it('should resolve with undefined if the promise exceeds the timeout', async () => {
      const slow = new Promise<string>((resolve) => setTimeout(() => resolve('late'), 500));
      const result = await withDeviceTimeout(slow, 50);
      expect(result).to.be.undefined;
    });

    it('should resolve with undefined if the promise rejects', async () => {
      const failing = Promise.reject(new Error('adb crashed'));
      const result = await withDeviceTimeout(failing, 1000);
      expect(result).to.be.undefined;
    });
  });

  describe('command methods (injected spawnFn)', () => {
    let spawnStub: sinon.SinonStub;
    let mgr: AndroidDeviceManager;

    beforeEach(() => {
      spawnStub = sinon.stub();
      const spawnFn: SpawnFn = (cmd, args) => spawnStub(cmd, args);
      mgr = new AndroidDeviceManager({ spawnFn });
    });

    it('constructs with zero-arg and exposes platform === "android"', () => {
      const zero = new AndroidDeviceManager();
      expect(zero.platform).to.equal('android');
      // Structural IDeviceManager check.
      expect(typeof zero.getDevices).to.equal('function');
      expect(typeof zero.tap).to.equal('function');
      expect(typeof zero.swipe).to.equal('function');
      expect(typeof zero.installApp).to.equal('function');
    });

    it('tap spawns adb with correct args', async () => {
      spawnStub.returns(makeFakeProcess(0, ''));
      await mgr.tap('emu-1', 100, 200);
      expect(spawnStub.calledOnce).to.equal(true);
      expect(spawnStub.firstCall.args[0]).to.equal('adb');
      expect(spawnStub.firstCall.args[1]).to.deep.equal([
        '-s', 'emu-1', 'shell', 'input', 'tap', '100', '200',
      ]);
    });

    it('swipe spawns adb with correct args', async () => {
      spawnStub.returns(makeFakeProcess(0, ''));
      await mgr.swipe('dev-2', 10, 20, 110, 220, 500);
      expect(spawnStub.firstCall.args[1]).to.deep.equal([
        '-s', 'dev-2', 'shell', 'input', 'swipe',
        '10', '20', '110', '220', '500',
      ]);
    });

    it('typeText escapes spaces as %s', async () => {
      spawnStub.returns(makeFakeProcess(0, ''));
      await mgr.typeText('dev-3', 'hello world');
      expect(spawnStub.firstCall.args[1]).to.deep.equal([
        '-s', 'dev-3', 'shell', 'input', 'text', 'hello%sworld',
      ]);
    });

    it('pressKey spawns adb with correct keyevent args', async () => {
      spawnStub.returns(makeFakeProcess(0, ''));
      await mgr.pressKey('dev-4', 'KEYCODE_HOME');
      expect(spawnStub.firstCall.args[1]).to.deep.equal([
        '-s', 'dev-4', 'shell', 'input', 'keyevent', 'KEYCODE_HOME',
      ]);
    });

    it('touchAndHold delegates to swipe with equal start/end', async () => {
      spawnStub.returns(makeFakeProcess(0, ''));
      await mgr.touchAndHold('dev-5', 50, 60, 2000);
      expect(spawnStub.firstCall.args[1]).to.deep.equal([
        '-s', 'dev-5', 'shell', 'input', 'swipe',
        '50', '60', '50', '60', '2000',
      ]);
    });

    it('getScreenshot returns base64 string from adb exec-out output', async () => {
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
      spawnStub.returns(makeFakeProcess(0, png));
      const b64 = await mgr.getScreenshot('dev-6');
      expect(b64).to.equal(png.toString('base64'));
      expect(spawnStub.firstCall.args[1]).to.deep.equal([
        '-s', 'dev-6', 'exec-out', 'screencap', '-p',
      ]);
    });

    it('installApp spawns `adb install -r`', async () => {
      spawnStub.returns(makeFakeProcess(0, 'Success'));
      await mgr.installApp('dev-7', '/tmp/app.apk');
      expect(spawnStub.firstCall.args[1]).to.deep.equal([
        '-s', 'dev-7', 'install', '-r', '/tmp/app.apk',
      ]);
    });

    it('uninstallApp spawns `adb uninstall`', async () => {
      spawnStub.returns(makeFakeProcess(0, 'Success'));
      await mgr.uninstallApp('dev-8', 'com.example.app');
      expect(spawnStub.firstCall.args[1]).to.deep.equal([
        '-s', 'dev-8', 'uninstall', 'com.example.app',
      ]);
    });

    it('listApps parses `pm list packages` output', async () => {
      const stdout = 'package:com.android.chrome\npackage:com.example.foo\nrandom line\n';
      spawnStub.returns(makeFakeProcess(0, stdout));
      const apps = await mgr.listApps('dev-9');
      expect(apps).to.deep.equal(['com.android.chrome', 'com.example.foo']);
    });

    it('executeShell rejects commands not in the allowlist', async () => {
      let threw = false;
      try {
        await mgr.executeShell('dev-a', 'rm -rf /');
      } catch (err: any) {
        threw = true;
        expect(err.message).to.match(/not in the allowlist/);
      }
      expect(threw).to.equal(true);
      expect(spawnStub.called).to.equal(false);
    });

    it('executeShell permits allowlisted commands', async () => {
      spawnStub.returns(makeFakeProcess(0, 'abc'));
      const out = await mgr.executeShell('dev-b', 'getprop ro.product.model');
      expect(out).to.equal('abc');
      expect(spawnStub.firstCall.args[1]).to.deep.equal([
        '-s', 'dev-b', 'shell', 'getprop', 'ro.product.model',
      ]);
    });

    it('runAdb rejects on non-zero exit code', async () => {
      spawnStub.returns(makeFakeProcess(1, '', 'no device'));
      let threw = false;
      try {
        await mgr.tap('dev-c', 1, 2);
      } catch (err: any) {
        threw = true;
        expect(err.message).to.match(/exited with code 1/);
      }
      expect(threw).to.equal(true);
    });

    it('getDevices returns IDevice[] built from `adb devices` CLI fallback', async () => {
      // Force CLI fallback by constructing a manager where appium-adb is unavailable.
      // Sequence: `adb devices` -> then for each udid `getprop ro.product.model` and `.sdk`.
      const calls: string[][] = [];
      spawnStub.callsFake((_cmd: string, args: readonly string[]) => {
        calls.push([...args]);
        const joined = args.join(' ');
        if (joined === 'devices') {
          return makeFakeProcess(0, 'List of devices attached\nemu-1\tdevice\nemu-2\tdevice\n');
        }
        if (joined.includes('ro.product.model')) {
          return makeFakeProcess(0, 'PixelTest\n');
        }
        if (joined.includes('ro.build.version.sdk')) {
          return makeFakeProcess(0, '34\n');
        }
        return makeFakeProcess(0, '');
      });

      // Bypass the appium-adb code path by monkey-patching listConnectedUdids.
      (mgr as any).listConnectedUdids = async () =>
        (mgr as any).listUdidsViaCLI();

      const devices = await mgr.getDevices();
      expect(devices).to.have.length(2);
      expect(devices[0].udid).to.equal('emu-1');
      expect(devices[0].platform).to.equal('ANDROID');
      expect(devices[0].version).to.equal('34');
      expect(devices[0].name).to.equal('PixelTest');
      expect(devices[1].udid).to.equal('emu-2');
    });
  });
});
