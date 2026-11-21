import { expect } from 'chai';
import express from 'express';
import request from 'supertest';
import { listenLocal } from '../support/listenLocal';
import { PrincipalResolver } from '../../src/auth/PrincipalResolver';
import { makeWebDriverRouter } from '../../src/routers/webdriver.router';

describe('/wd/hub authentication failures', () => {
  it('answers a WebDriver-shaped 503 when the key verifier throws', async () => {
    const resolver = new PrincipalResolver({
      bootstrapKey: null,
      devMode: false,
      keys: {
        verify: async () => {
          throw new Error('db down');
        },
      },
    });
    const app = express();
    app.use('/wd/hub', makeWebDriverRouter({} as any, resolver));
    const res = await request(await listenLocal(app))
      .get('/wd/hub/status')
      .set('X-Xenon-API-Key', 'xk_secretsecret');
    expect(res.status).to.equal(503);
    expect(res.body.value.error).to.equal('unknown error');
    expect(res.body.value.message).to.match(/unavailable/i);
    expect(res.text).to.not.include('secretsecret');
  });
});
