import { expect } from 'chai';
import * as sinon from 'sinon';
import { AppRepository } from '../../src/apps/AppRepository';

describe('AppRepository', () => {
  let repo: AppRepository;
  let prismaStub: any;
  let fsStub: any;

  beforeEach(() => {
    prismaStub = {
      app: {
        findMany: sinon.stub().resolves([]),
        findUnique: sinon.stub(),
        create: sinon.stub(),
        delete: sinon.stub(),
      },
    };
    fsStub = {
      ensureDir: sinon.stub().resolves(),
      writeFile: sinon.stub().resolves(),
      exists: sinon.stub().resolves(true),
      remove: sinon.stub().resolves(),
    };
    repo = new AppRepository(prismaStub, '/tmp/xenon-apps', fsStub);
  });

  it('should list all apps ordered by createdAt desc', async () => {
    const mockApps = [{ id: '1', name: 'test.apk' }];
    prismaStub.app.findMany.resolves(mockApps);

    const apps = await repo.listApps();
    expect(apps).to.deep.equal(mockApps);
    expect(prismaStub.app.findMany.calledOnce).to.be.true;
    expect(prismaStub.app.findMany.firstCall.args[0]).to.deep.include({
      orderBy: { createdAt: 'desc' },
    });
  });

  it('should return app by id', async () => {
    const mockApp = { id: 'abc', name: 'demo.ipa', filepath: '/tmp/demo.ipa' };
    prismaStub.app.findUnique.resolves(mockApp);

    const app = await repo.getAppById('abc');
    expect(app).to.deep.equal(mockApp);
  });

  it('should reject upload when no file data provided', async () => {
    try {
      await repo.uploadApp(null as any);
      expect.fail('Should have thrown');
    } catch (err: any) {
      expect(err.message).to.include('No file');
    }
  });

  it('should skip upload if MD5 already exists (dedup)', async () => {
    const existingApp = { id: 'existing', name: 'app.apk', md5: 'abc123' };
    prismaStub.app.findUnique.resolves(existingApp);

    const file = { name: 'app.apk', data: Buffer.from('test'), mimetype: 'application/octet-stream', size: 4 };
    const result = await repo.uploadApp(file);
    expect(result).to.deep.equal(existingApp);
    expect(prismaStub.app.create.called).to.be.false;
  });

  it('should save file and create DB record on new upload', async () => {
    prismaStub.app.findUnique.resolves(null);
    const createdApp = { id: 'new-id', name: 'test.apk' };
    prismaStub.app.create.resolves(createdApp);

    const file = { name: 'test.apk', data: Buffer.from('binary'), mimetype: 'application/vnd.android.package-archive', size: 6 };
    const result = await repo.uploadApp(file);
    expect(result).to.deep.equal(createdApp);
    expect(fsStub.writeFile.calledOnce).to.be.true;
    expect(prismaStub.app.create.calledOnce).to.be.true;
  });

  it('should delete file from disk and DB record', async () => {
    const mockApp = { id: 'del-1', filepath: '/tmp/xenon-apps/del-1.apk' };
    prismaStub.app.findUnique.resolves(mockApp);

    await repo.deleteApp('del-1');
    expect(fsStub.remove.calledOnce).to.be.true;
    expect(prismaStub.app.delete.calledOnce).to.be.true;
  });

  it('should detect platform from file extension', () => {
    expect(repo.detectPlatform('test.apk')).to.equal('android');
    expect(repo.detectPlatform('test.ipa')).to.equal('ios');
    expect(repo.detectPlatform('test.zip')).to.be.null;
  });
});
