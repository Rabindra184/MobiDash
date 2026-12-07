/**
 * `ci/xenon-run.sh`, the CI step, run for real against a fake Hub (docs/ci.md). Needs bash.
 */
import { expect } from 'chai';
import { spawn } from 'child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { FakeServer, KEY } from './support/fakeHub';

const V1 = '/xenon/api/v1';
const SCRIPT = resolve(__dirname, '../ci/xenon-run.sh');

describe('the CI step (ci/xenon-run.sh)', function () {
  this.timeout(60_000);

  let hub: FakeServer;
  let dir: string;
  let cli: string;

  before(() => {
    // The CLI from source, so the test needs no build.
    dir = mkdtempSync(join(tmpdir(), 'xenon-ci-cli-'));
    cli = join(dir, 'cli.js');
    writeFileSync(
      cli,
      `require(${JSON.stringify(require.resolve('ts-node'))}).register(` +
        `{ transpileOnly: true, project: ${JSON.stringify(resolve(__dirname, '../tsconfig.json'))} });\n` +
        `require(${JSON.stringify(resolve(__dirname, '../src/cli.ts'))});\n`,
    );
  });

  after(() => rmSync(dir, { recursive: true, force: true }));

  let work: string;

  beforeEach(async () => {
    hub = await new FakeServer().start();
    work = mkdtempSync(join(tmpdir(), 'xenon-ci-'));
    hub.on('POST', `${V1}/builds/test-results`, { body: { matched: 0, created: 1 } });
    hub.on('PUT', `${V1}/builds/info`, { body: { name: 'b', info: {} } });
    hub.on('GET', `${V1}/builds/test-cases`, { body: { items: [], next: null } });
  });

  afterEach(async () => {
    await hub.stop();
    rmSync(work, { recursive: true, force: true });
  });

  /** Runs the script in `work` with only what is given in its environment. */
  function step(command: string, env: Record<string, string> = {}) {
    return new Promise<{ code: number | null; out: string }>((done) => {
      const child = spawn('bash', [SCRIPT, command], {
        cwd: work,
        env: {
          PATH: process.env.PATH,
          HOME: work,
          XENON_CLI: cli,
          XENON_HUB_URL: hub.url,
          XENON_API_KEY: KEY,
          XENON_BUILD: 'ci-7',
          ...env,
        },
      });
      let out = '';
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (out += d));
      child.on('close', (code) => done({ code, out }));
    });
  }

  const reports = () => hub.calls('POST', `${V1}/builds/test-results`);
  const writeReport = 'mkdir -p out && echo "<testsuite/>" > out/junit.xml';

  it('runs the tests under the build name, then uploads their reports', async () => {
    const r = await step(`${writeReport} && printf %s "$XENON_BUILD" > seen`, {
      XENON_REPORTS: 'out/*.xml',
      XENON_VARIANT: 'android',
    });

    expect(r.code, r.out).to.equal(0);
    expect(readFileSync(join(work, 'seen'), 'utf8')).to.equal('ci-7');
    const [sent] = reports();
    expect(sent.query.get('name')).to.equal('ci-7');
    expect(sent.query.get('variant')).to.equal('android');
    expect(r.out).not.to.contain(KEY);
  });

  it('keeps the exit code of failing tests, and still uploads their reports', async () => {
    const r = await step(`${writeReport}; exit 7`, { XENON_REPORTS: 'out/*.xml' });

    expect(r.code, r.out).to.equal(7);
    expect(reports()).to.have.length(1);
  });

  it('fails passing tests whose report the Hub refused', async () => {
    hub.on('POST', `${V1}/builds/test-results`, {
      status: 400,
      body: { error: 'invalid_report', message: 'not a report' },
    });

    const r = await step(writeReport, { XENON_REPORTS: 'out/*.xml' });

    expect(r.code, r.out).to.equal(1);
  });

  it('fails when reports were asked for and none was written', async () => {
    const r = await step('true', { XENON_REPORTS: 'out/*.xml' });

    expect(r.code, r.out).to.equal(1);
    expect(r.out).to.contain('no report file');
    expect(reports()).to.have.length(0);
  });

  it('uploads the app first and names it to the tests', async () => {
    writeFileSync(join(work, 'app.apk'), 'apk');
    hub.on('POST', `${V1}/apps/uploads`, { body: { app: { id: 'app_9' }, upload: null } });

    const r = await step('printf %s "$XENON_APP" > seen', { XENON_APP_FILE: 'app.apk' });

    expect(r.code, r.out).to.equal(0);
    expect(readFileSync(join(work, 'seen'), 'utf8')).to.equal('xenon://app_9');
  });

  it('runs no test when the app cannot be uploaded', async () => {
    writeFileSync(join(work, 'app.apk'), 'apk');
    hub.on('POST', `${V1}/apps/uploads`, { status: 403, body: { error: 'forbidden' } });

    const r = await step('touch ran', { XENON_APP_FILE: 'app.apk' });

    expect(r.code, r.out).to.equal(3);
    expect(() => readFileSync(join(work, 'ran'))).to.throw();
  });

  it('writes a summary with the build and its page on the Hub', async () => {
    const summary = join(work, 'summary.md');

    const r = await step('true', { GITHUB_STEP_SUMMARY: summary, XENON_BUILD: 'ci 7&x' });

    expect(r.code, r.out).to.equal(0);
    const text = readFileSync(summary, 'utf8');
    expect(text).to.contain('ci 7&x');
    expect(text).to.contain(`${hub.url}/xenon/#/builds?name=ci%207%26x`);
    expect(text).to.contain('passed');
    expect(text).not.to.contain(KEY);
  });

  it('names a build after the CI run when none is given', async () => {
    const r = await step('printf %s "$XENON_BUILD" > seen', {
      XENON_BUILD: '',
      GITHUB_REPOSITORY: 'acme/shop',
      GITHUB_RUN_ID: '42',
      GITHUB_RUN_ATTEMPT: '2',
    });

    expect(r.code, r.out).to.equal(0);
    expect(readFileSync(join(work, 'seen'), 'utf8')).to.equal('shop-42-2');
  });

  it('gives the build name to later GitHub steps, on one line', async () => {
    const output = join(work, 'output');

    const r = await step('true', { GITHUB_OUTPUT: output, XENON_BUILD: 'ci-7\nother=1' });

    expect(r.code, r.out).to.equal(0);
    expect(readFileSync(output, 'utf8')).to.equal('build=ci-7other=1\n');
  });

  it('refuses to start without a command', async () => {
    const r = await step('');

    expect(r.code, r.out).to.equal(2);
  });
});
