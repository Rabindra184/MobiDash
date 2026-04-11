import { expect } from 'chai';
import http from 'node:http';
import { startHealthServer, stopHealthServer } from '../../src/health/healthServer';

function httpGet(url: string): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ statusCode: res.statusCode!, body }));
    }).on('error', reject);
  });
}

describe('Node healthServer', () => {
  const port = 9876;

  afterEach(async () => {
    await stopHealthServer();
  });

  it('should respond 200 with {"status":"ok"} on /xenon/health', async () => {
    await startHealthServer(port);
    const { statusCode, body } = await httpGet(`http://localhost:${port}/xenon/health`);
    expect(statusCode).to.equal(200);
    const parsed = JSON.parse(body);
    expect(parsed).to.have.property('status', 'ok');
    expect(parsed).to.have.property('ts');
  });

  it('should respond 404 on unknown paths', async () => {
    await startHealthServer(port);
    const { statusCode } = await httpGet(`http://localhost:${port}/unknown`);
    expect(statusCode).to.equal(404);
  });

  it('should be idempotent — calling startHealthServer twice does not throw', async () => {
    await startHealthServer(port);
    await startHealthServer(port);
    const { statusCode } = await httpGet(`http://localhost:${port}/xenon/health`);
    expect(statusCode).to.equal(200);
  });
});
