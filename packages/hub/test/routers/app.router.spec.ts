import { expect } from 'chai';
import * as sinon from 'sinon';
import express from 'express';
import request from 'supertest';
import { listenLocal } from '../support/listenLocal';
import { createAppRouter } from '../../src/routers/app.router';

function makeRepo() {
  return {
    listApps: sinon.stub().resolves([{ id: 'a1', name: 'app.apk', filepath: '/tmp/a1.apk' }]),
    getAppById: sinon
      .stub()
      .resolves({
        id: 'a1',
        name: 'app.apk',
        filepath: '/tmp/nonexistent.apk',
        filename: 'app.apk',
      }),
    uploadApp: sinon.stub().resolves({ id: 'new', name: 'upload.apk' }),
    deleteApp: sinon.stub().resolves(),
    detectPlatform: sinon.stub().returns('android'),
  };
}

describe('App router', () => {
  let app: express.Application;
  let repo: ReturnType<typeof makeRepo>;

  beforeEach(() => {
    repo = makeRepo();
    app = express();
    app.use(express.json());
    app.use('/xenon/api/apps', createAppRouter(repo as any));
  });

  afterEach(() => sinon.restore());

  it('GET / should list apps', async () => {
    const res = await request(await listenLocal(app)).get('/xenon/api/apps');
    expect(res.status).to.equal(200);
    expect(res.body).to.be.an('array');
    expect(res.body[0].id).to.equal('a1');
    expect(repo.listApps.calledOnce).to.be.true;
  });

  it('GET /:id/download should 404 when file missing on disk', async () => {
    const res = await request(await listenLocal(app)).get('/xenon/api/apps/a1/download');
    expect(res.status).to.equal(404);
  });

  it('GET /:id/download should 404 when app not found', async () => {
    repo.getAppById.resolves(null);
    const res = await request(await listenLocal(app)).get('/xenon/api/apps/missing/download');
    expect(res.status).to.equal(404);
  });

  it('POST / without files should 400', async () => {
    const res = await request(await listenLocal(app))
      .post('/xenon/api/apps')
      .send({});
    expect(res.status).to.equal(400);
  });

  it('DELETE /:id should return 204', async () => {
    const res = await request(await listenLocal(app)).delete('/xenon/api/apps/a1');
    expect(res.status).to.equal(204);
    expect(repo.deleteApp.calledOnceWith('a1')).to.be.true;
  });
});
