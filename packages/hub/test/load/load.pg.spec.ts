/**
 * A few seconds of the load tool against a real Hub process, so that it keeps working
 * (docs/load-testing.md). Skipped unless XENON_TEST_DATABASE_URL is set.
 */
import { expect } from 'chai';
import path from 'path';
import { TEST_DATABASE_URL } from '../support/testDb';
import { problems } from './report';
import { runLoad } from './runLoad';

(TEST_DATABASE_URL ? describe : describe.skip)('load tool (real Hub, real Postgres)', function () {
  this.timeout(180_000);

  it('runs sessions against its own Hub while Nodes drop, and leaves nothing held', async () => {
    const report = await runLoad({
      hubCommand: [
        process.execPath,
        '-r',
        'ts-node/register/transpile-only',
        path.resolve(__dirname, '../../src/index.ts'),
      ],
      seconds: 8,
      nodes: 2,
      devicesPerNode: 2,
      clients: 8,
      churnSeconds: 3,
    });

    expect(problems(report), JSON.stringify(report)).to.deep.equal([]);
    expect(report.granted).to.be.greaterThan(8);
    expect(report.grant.count).to.equal(report.granted);
    expect(report.read.count).to.be.greaterThan(0);
    expect(report.rssMb.max).to.be.greaterThan(0);
  });
});
