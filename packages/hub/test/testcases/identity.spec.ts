import { expect } from 'chai';
import {
  buildInfoOf,
  defaultVariant,
  endVerdictFromArgs,
  ignoredCapabilities,
  testRefFromArgs,
  testRefOf,
} from '../../src/testcases/identity';

describe('testRefOf', () => {
  it('reads all four capabilities from the top level', () => {
    const { ref, dropped } = testRefOf({
      'xenon:testCase': 'Login#ok',
      'xenon:suite': 'smoke',
      'xenon:role': 'caller',
      'xenon:testVariant': 'pixel',
    });
    expect(ref).to.deep.equal({
      testCase: 'Login#ok',
      suite: 'smoke',
      role: 'caller',
      variant: 'pixel',
    });
    expect(dropped).to.deep.equal([]);
  });

  it('reads them from inside appium:options and xenon:options', () => {
    expect(testRefOf({ 'appium:options': { 'xenon:testCase': 'A', suite: 'S' } }).ref).to.include({
      testCase: 'A',
      suite: 'S',
    });
    expect(
      testRefOf({ 'xenon:options': { testCase: 'B', role: 'r', testVariant: 'v' } }).ref,
    ).to.deep.equal({ testCase: 'B', suite: null, role: 'r', variant: 'v' });
  });

  it('prefers the options over the top level, as Appium does', () => {
    const { ref } = testRefOf({
      'xenon:testCase': 'top',
      'appium:options': { 'xenon:testCase': 'inner' },
    });
    expect(ref?.testCase).to.equal('inner');
  });

  it('reads appium:options before xenon:options before the top level', () => {
    const caps = {
      'xenon:testCase': 'top',
      'xenon:options': { testCase: 'xenon-options' },
      'appium:options': { testCase: 'appium-options' },
    };
    expect(testRefOf(caps).ref?.testCase).to.equal('appium-options');
    const { 'appium:options': _ignored, ...withoutAppium } = caps;
    expect(testRefOf(withoutAppium).ref?.testCase).to.equal('xenon-options');
  });

  it('reads xenon:<name> before the bare name within one source', () => {
    expect(
      testRefOf({ 'xenon:options': { testCase: 'bare', 'xenon:testCase': 'prefixed' } }).ref
        ?.testCase,
    ).to.equal('prefixed');
  });

  it('a bad value in appium:options shadows a good one below it and is named', () => {
    const out = testRefOf({ 'xenon:testCase': 'top', 'appium:options': { 'xenon:testCase': 5 } });
    expect(out).to.deep.equal({ ref: null, dropped: ['xenon:testCase'] });
  });

  it('drops a 513-character test id and names it', () => {
    const out = testRefOf({ 'xenon:testCase': 'a'.repeat(513), 'xenon:suite': 's' });
    expect(out.ref).to.equal(null);
    expect(out.dropped).to.deep.equal(['xenon:testCase']);
  });

  it('keeps the test id when the suite is not a string', () => {
    const out = testRefOf({ 'xenon:testCase': 'T', 'xenon:suite': 5 });
    expect(out.ref).to.deep.equal({ testCase: 'T', suite: null, role: null, variant: null });
    expect(out.dropped).to.deep.equal(['xenon:suite']);
  });

  it('ignores the other three without naming them when there is no test id', () => {
    const out = testRefOf({ 'xenon:suite': 's', 'xenon:role': 5 });
    expect(out).to.deep.equal({ ref: null, dropped: [] });
  });

  it('drops a suite, variant and role over their limits', () => {
    const out = testRefOf({
      'xenon:testCase': 'T',
      'xenon:suite': 's'.repeat(201),
      'xenon:testVariant': 'v'.repeat(101),
      'xenon:role': 'r'.repeat(41),
    });
    expect(out.ref).to.deep.equal({ testCase: 'T', suite: null, role: null, variant: null });
    expect(out.dropped).to.have.members(['xenon:suite', 'xenon:testVariant', 'xenon:role']);
  });
});

describe('testRefFromArgs', () => {
  it('takes a bare string as the test id', () => {
    expect(testRefFromArgs('A#b')).to.deep.equal({
      testCase: 'A#b',
      suite: null,
      role: null,
      variant: null,
    });
  });

  it('takes an object with its optional parts', () => {
    expect(testRefFromArgs({ testCase: 'T', suite: 'S', role: 'R', variant: 'V' })).to.deep.equal({
      testCase: 'T',
      suite: 'S',
      role: 'R',
      variant: 'V',
    });
  });

  it('answers a message for an object with no test id', () => {
    expect(testRefFromArgs({})).to.be.a('string');
    expect(testRefFromArgs(undefined)).to.be.a('string');
    expect(testRefFromArgs({ testCase: 'a'.repeat(513) })).to.be.a('string');
    expect(testRefFromArgs({ testCase: 'T', suite: 3 })).to.be.a('string');
  });
});

describe('endVerdictFromArgs', () => {
  it('takes a bare status', () => {
    expect(endVerdictFromArgs('passed')).to.deep.equal({ status: 'passed', message: null });
  });

  it('refuses a status that is not lower case', () => {
    expect(endVerdictFromArgs({ status: 'FAILED' })).to.be.a('string');
    expect(endVerdictFromArgs('error')).to.be.a('string');
    expect(endVerdictFromArgs(undefined)).to.be.a('string');
  });

  it('cuts a 5000-character message to 4000', () => {
    const out = endVerdictFromArgs({ status: 'failed', message: 'x'.repeat(5000) });
    expect(out).to.be.an('object');
    expect((out as { message: string }).message).to.have.length(4000);
  });

  it('refuses a message that is not a string', () => {
    expect(endVerdictFromArgs({ status: 'skipped', message: 4 })).to.be.a('string');
  });
});

describe('buildInfoOf', () => {
  it('keeps the commit and refuses an http run URL', () => {
    const out = buildInfoOf({ commit: 'abc1234', runUrl: 'http://x' });
    expect(out.info).to.deep.equal({ commit: 'abc1234' });
    expect(out.refused).to.deep.equal(['runUrl']);
  });

  it('accepts an https run URL and the other fields', () => {
    const out = buildInfoOf({
      commit: 'A'.repeat(40),
      branch: 'main',
      pullRequest: 12,
      repository: 'org/repo',
      runUrl: 'https://ci.example/run/1',
      provider: 'github',
    });
    expect(out.refused).to.deep.equal([]);
    expect(out.info.pullRequest).to.equal(12);
    expect(out.info.runUrl).to.equal('https://ci.example/run/1');
  });

  it('refuses a numeric-string pull request and keeps a number', () => {
    expect(buildInfoOf({ pullRequest: '12' })).to.deep.equal({
      info: {},
      refused: ['pullRequest'],
    });
    expect(buildInfoOf({ pullRequest: 12 }).info).to.deep.equal({ pullRequest: 12 });
    expect(buildInfoOf({ pullRequest: 0 }).refused).to.deep.equal(['pullRequest']);
    expect(buildInfoOf({ pullRequest: 1.5 }).refused).to.deep.equal(['pullRequest']);
  });

  it('refuses a short or non-hex commit and over-long text fields', () => {
    const out = buildInfoOf({
      commit: 'abc12',
      branch: 'b'.repeat(201),
      repository: 'r'.repeat(201),
      provider: 'p'.repeat(41),
      runUrl: 'https://x/' + 'a'.repeat(2000),
    });
    expect(out.info).to.deep.equal({});
    expect(out.refused).to.have.members(['commit', 'branch', 'repository', 'provider', 'runUrl']);
    expect(buildInfoOf({ commit: 'g'.repeat(10) }).refused).to.deep.equal(['commit']);
  });

  it('trims a run URL before checking it', () => {
    expect(buildInfoOf({ runUrl: '  https://ci.example/run/1 \n' }).info).to.deep.equal({
      runUrl: 'https://ci.example/run/1',
    });
    expect(buildInfoOf({ runUrl: '   ' }).refused).to.deep.equal(['runUrl']);
  });

  it('refuses a run URL with a NUL or a lone surrogate, which new URL() accepts', () => {
    for (const runUrl of [
      'https://ci.example/run/\u00001',
      'https://ci.example/run/\ud8001',
      'https://ci.example/\udc00',
      'https://ci.example/run/1\u0000',
    ]) {
      expect(buildInfoOf({ runUrl, branch: 'main' }), JSON.stringify(runUrl)).to.deep.equal({
        info: { branch: 'main' },
        refused: ['runUrl'],
      });
    }
    // A well formed pair is fine.
    expect(buildInfoOf({ runUrl: 'https://ci.example/\ud83d\ude00' }).refused).to.deep.equal([]);
  });

  it('refuses a run URL that carries a user name or password', () => {
    expect(buildInfoOf({ runUrl: 'https://user:secret@ci.example/run/1' })).to.deep.equal({
      info: {},
      refused: ['runUrl'],
    });
    expect(buildInfoOf({ runUrl: 'https://token@ci.example/run/1' }).refused).to.deep.equal([
      'runUrl',
    ]);
  });

  it('never throws on a value that is not an object', () => {
    expect(buildInfoOf(null)).to.deep.equal({ info: {}, refused: [] });
    expect(buildInfoOf(undefined)).to.deep.equal({ info: {}, refused: [] });
    expect(buildInfoOf('x').refused).to.deep.equal(['buildInfo']);
  });
});

describe('defaultVariant', () => {
  it('names the platform in lower case, else nothing', () => {
    expect(defaultVariant('iOS')).to.equal('ios');
    expect(defaultVariant('Android')).to.equal('android');
    expect(defaultVariant(null)).to.equal('');
    expect(defaultVariant('tvOS')).to.equal('');
  });
});

describe('ignoredCapabilities', () => {
  it('names what cannot be read by capability, a build field by its path', () => {
    expect(
      ignoredCapabilities({
        'xenon:testCase': 'Login#ok',
        'xenon:role': 'r'.repeat(100),
        'xenon:buildInfo': { commit: 'abc1234', runUrl: 'http://ci.example.test/1' },
      }),
    ).to.deep.equal(['xenon:role', 'xenon:buildInfo.runUrl']);
  });

  it('names a build information that is not an object once, as itself', () => {
    expect(ignoredCapabilities({ 'xenon:buildInfo': 'main' })).to.deep.equal(['xenon:buildInfo']);
    expect(ignoredCapabilities({ 'xenon:build': 'nightly' })).to.deep.equal([]);
  });
});

describe('storable text on the session paths', () => {
  it('refuses a test id, suite or role holding NUL in startTest, naming the field', () => {
    expect(testRefFromArgs('Login\u0000#ok'))
      .to.be.a('string')
      .and.match(/^testCase/);
    expect(testRefFromArgs({ testCase: 'Login#ok', suite: 's\u0000' }))
      .to.be.a('string')
      .and.match(/^suite/);
    expect(testRefFromArgs({ testCase: 'Login#ok', role: 'r\u0000' }))
      .to.be.a('string')
      .and.match(/^role/);
  });

  it('drops a capability test id holding NUL and names it', () => {
    expect(testRefOf({ 'xenon:testCase': 'a\u0000b' })).to.deep.equal({
      ref: null,
      dropped: ['xenon:testCase'],
    });
  });

  it('replaces a lone surrogate in a test id', () => {
    expect(testRefFromArgs('Login\ud800#ok')).to.include({ testCase: 'Login�#ok' });
  });

  it('strips NUL from an endTest message and keeps the failed verdict', () => {
    expect(endVerdictFromArgs({ status: 'failed', message: 'boom\u0000here' })).to.deep.equal({
      status: 'failed',
      message: 'boomhere',
    });
  });

  it('cuts an endTest message at 4000 without leaving half a surrogate pair', () => {
    const verdict = endVerdictFromArgs({
      status: 'failed',
      message: 'a'.repeat(3999) + '\u{1F600}' + 'tail',
    });
    expect(verdict).to.deep.equal({ status: 'failed', message: 'a'.repeat(3999) });
  });

  it('replaces a lone surrogate in an endTest message', () => {
    expect(endVerdictFromArgs({ status: 'failed', message: 'x\udc00y' })).to.deep.equal({
      status: 'failed',
      message: 'x�y',
    });
  });
});
