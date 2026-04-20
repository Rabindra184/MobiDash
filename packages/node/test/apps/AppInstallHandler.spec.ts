import { expect } from 'chai';
import * as sinon from 'sinon';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { AppInstallHandler } from '../../src/apps/AppInstallHandler';

describe('AppInstallHandler', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xenon-install-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    sinon.restore();
  });

  it('installs from local file path via resolved manager', async () => {
    const apkPath = path.join(tmpDir, 'app.apk');
    fs.writeFileSync(apkPath, 'dummy-apk-bytes');

    const installApp = sinon.stub().resolves();
    const resolver = {
      resolve: sinon.stub().resolves({
        device: { udid: 'emu-5554', platform: 'android' },
        manager: { platform: 'android', installApp },
      }),
    } as any;

    const handler = new AppInstallHandler({ resolver, tmpDir });
    const result = await handler.handle({
      installId: 'i1',
      udid: 'emu-5554',
      appSource: apkPath,
      platform: 'android',
    });

    expect(result.success).to.equal(true);
    expect(installApp.calledOnceWith('emu-5554', apkPath)).to.equal(true);
  });

  it('returns failure when device not found', async () => {
    const resolver = { resolve: sinon.stub().resolves(null) } as any;
    const handler = new AppInstallHandler({ resolver, tmpDir });

    const result = await handler.handle({
      installId: 'i2',
      udid: 'missing',
      appSource: '/nope.apk',
      platform: 'android',
    });

    expect(result.success).to.equal(false);
    expect(result.message).to.include('not found on this Node');
  });

  it('returns failure when app file missing on disk', async () => {
    const resolver = {
      resolve: sinon.stub().resolves({
        device: { udid: 'x', platform: 'android' },
        manager: { platform: 'android', installApp: sinon.stub().resolves() },
      }),
    } as any;
    const handler = new AppInstallHandler({ resolver, tmpDir });

    const result = await handler.handle({
      installId: 'i3',
      udid: 'x',
      appSource: path.join(tmpDir, 'does-not-exist.apk'),
      platform: 'android',
    });

    expect(result.success).to.equal(false);
    expect(result.message).to.include('App file not found');
  });

  it('downloads URL source and cleans up tmp file', async () => {
    const installApp = sinon.stub().resolves();
    const resolver = {
      resolve: sinon.stub().resolves({
        device: { udid: 'u', platform: 'android' },
        manager: { platform: 'android', installApp },
      }),
    } as any;

    const downloader = {
      download: sinon.stub().callsFake(async (_url: string, dest: string) => {
        fs.writeFileSync(dest, 'downloaded');
      }),
    };

    const handler = new AppInstallHandler({ resolver, tmpDir, downloader });
    const result = await handler.handle({
      installId: 'i4',
      udid: 'u',
      appSource: 'http://hub/xenon/api/apps/abc/download',
      platform: 'android',
    });

    expect(result.success).to.equal(true);
    expect(downloader.download.calledOnce).to.equal(true);
    expect(installApp.calledOnce).to.equal(true);
    // tmp file cleaned
    const tmpFile = path.join(tmpDir, 'i4.apk');
    expect(fs.existsSync(tmpFile)).to.equal(false);
  });

  it('reports failure when installApp throws', async () => {
    const apkPath = path.join(tmpDir, 'app.apk');
    fs.writeFileSync(apkPath, 'x');

    const resolver = {
      resolve: sinon.stub().resolves({
        device: { udid: 'z', platform: 'android' },
        manager: { platform: 'android', installApp: sinon.stub().rejects(new Error('adb exploded')) },
      }),
    } as any;
    const handler = new AppInstallHandler({ resolver, tmpDir });

    const result = await handler.handle({
      installId: 'i5',
      udid: 'z',
      appSource: apkPath,
      platform: 'android',
    });

    expect(result.success).to.equal(false);
    expect(result.message).to.equal('adb exploded');
  });
});
