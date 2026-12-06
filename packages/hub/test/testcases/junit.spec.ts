import { expect } from 'chai';
import { readFileSync } from 'fs';
import { join } from 'path';
import { ReportError, parseJUnit, type ReportedTest } from '../../src/testcases/junit';

const fixture = (name: string) =>
  readFileSync(join(__dirname, '..', 'fixtures', 'junit', name), 'utf8');
const d = (iso: string) => new Date(iso);

const cases = (n: number) =>
  `<testsuite name="s">${Array.from({ length: n }, (_, i) => `<testcase name="t${i}"/>`).join('')}</testsuite>`;
const nest = (levels: number) =>
  '<testsuite name="x">'.repeat(levels) + '<testcase name="t"/>' + '</testsuite>'.repeat(levels);

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (err) {
    expect(err).to.be.instanceOf(ReportError);
    return (err as ReportError).code;
  }
  return undefined;
}

describe('parseJUnit fixtures', () => {
  it('reads what the wdio reporter writes', () => {
    const expected: ReportedTest[] = [
      {
        testCase: 'login.accepts_valid_credentials#Login flow accepts valid credentials',
        suite: 'Login flow',
        status: 'passed',
        startedAt: null,
        inheritedStartedAt: d('2026-12-06T10:00:00.000Z'),
        durationMs: 3250,
        message: null,
      },
      {
        testCase: 'login.rejects_bad_password#Login flow rejects a bad password',
        suite: 'Login flow',
        status: 'failed',
        startedAt: null,
        inheritedStartedAt: d('2026-12-06T10:00:00.000Z'),
        durationMs: 5500,
        message: "expected 'Welcome' to equal 'Invalid password'",
      },
      {
        testCase: 'login.remembers_user#Login flow remembers the user',
        suite: 'Login flow',
        status: 'skipped',
        startedAt: null,
        inheritedStartedAt: d('2026-12-06T10:00:00.000Z'),
        durationMs: 0,
        message: null,
      },
    ];
    expect(parseJUnit(fixture('wdio.xml'))).to.deep.equal(expected);
  });

  it('puts Surefire reruns before the testcase own result, in order', () => {
    const at = d('2026-12-06T11:30:00Z');
    const t = (
      testCase: string,
      status: ReportedTest['status'],
      durationMs: number | null,
      message: string | null,
      own: Date | null = null,
      inherited: Date | null = null,
    ): ReportedTest => ({
      testCase,
      suite: 'com.example.CheckoutTest',
      status,
      startedAt: own,
      ...(inherited && { inheritedStartedAt: inherited }),
      durationMs,
      message,
    });
    const card = 'com.example.CheckoutTest#paysWithCard';
    const voucher = 'com.example.CheckoutTest#paysWithVoucher';
    expect(parseJUnit(fixture('surefire-rerun.xml'))).to.deep.equal([
      // Reruns carry their testcase's own time only; the suite's is inherited by the result.
      t(card, 'failed', null, 'element not found'),
      t(card, 'failed', null, 'java.net.SocketTimeoutException: Read timed out'),
      t(card, 'passed', 1500, null, null, at),
      t(voucher, 'failed', 750, 'voucher rejected'),
      t(voucher, 'failed', 2000, 'voucher rejected again', null, at),
      t(
        'com.example.CheckoutTest#paysWithGiftCard',
        'passed',
        4000,
        null,
        d('2026-12-06T11:30:05Z'),
      ),
    ]);
  });

  it('reads pytest output, treating a zone-less timestamp as UTC', () => {
    const at = d('2026-12-06T12:00:00.123Z');
    expect(parseJUnit(fixture('pytest.xml'))).to.deep.equal([
      {
        testCase: 'tests.test_search.TestSearch#test_finds_phone',
        suite: 'pytest',
        status: 'passed',
        startedAt: null,
        inheritedStartedAt: at,
        durationMs: 812,
        message: null,
      },
      {
        testCase: 'tests.test_search.TestSearch#test_empty_query',
        suite: 'pytest',
        status: 'skipped',
        startedAt: null,
        inheritedStartedAt: at,
        durationMs: 1,
        message: null,
      },
      {
        testCase: 'tests.test_cart#test_adds_item',
        suite: 'pytest',
        status: 'failed',
        startedAt: null,
        inheritedStartedAt: at,
        durationMs: 1500,
        message: 'failed on setup with "RuntimeError: no device"',
      },
    ]);
  });

  it('takes the nearest named testsuite as the suite', () => {
    const outer = d('2026-12-06T09:00:00Z');
    const inner = d('2026-12-06T09:05:00Z');
    expect(parseJUnit(fixture('nested-testsuites.xml'))).to.deep.equal([
      {
        testCase: 'outerOnly',
        suite: 'outer',
        status: 'passed',
        startedAt: null,
        inheritedStartedAt: outer,
        durationMs: 1000,
        message: null,
      },
      {
        testCase: 'pkg.Inner#innerCase',
        suite: 'inner',
        status: 'passed',
        startedAt: null,
        inheritedStartedAt: inner,
        durationMs: 500,
        message: null,
      },
      {
        testCase: 'unnamedSuiteCase',
        suite: 'inner',
        status: 'passed',
        startedAt: null,
        inheritedStartedAt: inner,
        durationMs: 250,
        message: null,
      },
      {
        testCase: 'afterInner',
        suite: 'outer',
        status: 'passed',
        startedAt: null,
        inheritedStartedAt: outer,
        durationMs: 2000,
        message: null,
      },
    ]);
  });
});

describe('parseJUnit rules', () => {
  it('answers an empty list for an empty testsuites root', () => {
    expect(parseJUnit('<testsuites/>')).to.deep.equal([]);
  });

  it('lets a failure win over a skipped child', () => {
    const [t] = parseJUnit(
      '<testsuite><testcase name="a"><skipped/><failure>boom</failure></testcase></testsuite>',
    );
    expect(t.status).to.equal('failed');
    expect(t.message).to.equal('boom');
  });

  it('uses the testcase name alone when there is no classname', () => {
    expect(parseJUnit('<testsuite><testcase name="a"/></testsuite>')[0].testCase).to.equal('a');
  });

  it('gives no duration for a non-numeric or negative time', () => {
    const xml =
      '<testsuite><testcase name="a" time="abc"/><testcase name="b" time="-1"/><testcase name="c"/></testsuite>';
    expect(parseJUnit(xml).map((t) => t.durationMs)).to.deep.equal([null, null, null]);
  });

  it('gives no start time for an unparseable timestamp', () => {
    const xml = '<testsuite timestamp="yesterday"><testcase name="a"/></testsuite>';
    expect(parseJUnit(xml)[0].startedAt).to.equal(null);
  });

  it('cuts a message to 4000 without splitting a surrogate pair', () => {
    const text = 'a'.repeat(3999) + '\u{1F600}' + 'tail';
    const [t] = parseJUnit(
      `<testsuite><testcase name="a"><failure>${text}</failure></testcase></testsuite>`,
    );
    expect(t.message).to.equal('a'.repeat(3999));
    const long = 'b'.repeat(5000);
    const [u] = parseJUnit(
      `<testsuite><testcase name="a"><error message="${long}"/></testcase></testsuite>`,
    );
    expect(u.message).to.have.length(4000);
  });

  it('gives a failure with neither message nor text a null message', () => {
    const [t] = parseJUnit('<testsuite><testcase name="a"><failure/></testcase></testsuite>');
    expect(t).to.include({ status: 'failed', message: null });
  });
});

describe('parseJUnit limits and refusals', () => {
  it('accepts 5000 testcases and refuses 5001 as too_many', () => {
    expect(parseJUnit(cases(5000))).to.have.length(5000);
    expect(codeOf(() => parseJUnit(cases(5001)))).to.equal('too_many');
  });

  it('counts rerun entries toward the 5000 limit', () => {
    const xml = `<testsuite>${Array.from({ length: 2501 }, (_, i) => `<testcase name="t${i}"><rerunFailure message="x"/></testcase>`).join('')}</testsuite>`;
    expect(codeOf(() => parseJUnit(xml))).to.equal('too_many');
  });

  it('allows 16 levels of testsuite and refuses 17 as too_deep', () => {
    expect(parseJUnit(nest(16))).to.have.length(1);
    expect(codeOf(() => parseJUnit(nest(17)))).to.equal('too_deep');
  });

  it('refuses a root that is not testsuites or testsuite', () => {
    expect(codeOf(() => parseJUnit('<html><body/></html>'))).to.equal('not_junit');
  });

  it('refuses XML that does not parse', () => {
    expect(codeOf(() => parseJUnit('<testsuite><testcase name="a"></testsuite>'))).to.equal(
      'not_junit',
    );
    expect(codeOf(() => parseJUnit('not xml at all'))).to.equal('not_junit');
  });

  it('refuses empty and non-string input', () => {
    expect(codeOf(() => parseJUnit(''))).to.equal('not_junit');
    expect(codeOf(() => parseJUnit(undefined as any))).to.equal('not_junit');
    expect(codeOf(() => parseJUnit(Buffer.from('<testsuites/>') as any))).to.equal('not_junit');
  });

  it('refuses a DOCTYPE or ENTITY in any case before parsing', () => {
    expect(codeOf(() => parseJUnit('<!DOCTYPE testsuites><testsuites/>'))).to.equal('not_junit');
    expect(codeOf(() => parseJUnit('<!doctype testsuites><testsuites/>'))).to.equal('not_junit');
    expect(codeOf(() => parseJUnit('<testsuites><!eNtItY x "y"/></testsuites>'))).to.equal(
      'not_junit',
    );
  });

  it('refuses a billion-laughs document quickly', () => {
    const lols = ['<!ENTITY lol0 "lol">'];
    for (let i = 1; i <= 9; i++) {
      lols.push(`<!ENTITY lol${i} "${`&lol${i - 1};`.repeat(10)}">`);
    }
    const xml = `<?xml version="1.0"?><!DOCTYPE lolz [${lols.join('')}]><testsuite><testcase name="&lol9;"/></testsuite>`;
    const start = process.hrtime.bigint();
    expect(codeOf(() => parseJUnit(xml))).to.equal('not_junit');
    expect(Number(process.hrtime.bigint() - start) / 1e6).to.be.lessThan(100);
  });

  it('refuses 5001 testcases before building a document', () => {
    // Not well-formed on purpose: only the pre-scan can answer too_many for it.
    const xml = '<testsuite>' + '<testcase name="t"/>'.repeat(5001) + '<';
    expect(codeOf(() => parseJUnit(xml))).to.equal('too_many');
  });

  it('refuses a deep nest by its tags alone', () => {
    const xml = '<testsuite name="x">'.repeat(17) + '<';
    expect(codeOf(() => parseJUnit(xml))).to.equal('too_deep');
  });

  it('counts depth through a testsuites root and ignores self-closing suites', () => {
    expect(parseJUnit('<testsuites>' + nest(16) + '</testsuites>')).to.have.length(1);
    expect(codeOf(() => parseJUnit('<testsuites>' + nest(17) + '</testsuites>'))).to.equal(
      'too_deep',
    );
    const flat = '<testsuite name="a"/>'.repeat(40) + nest(16);
    expect(parseJUnit(`<testsuites>${flat}</testsuites>`)).to.have.length(1);
  });

  it('refuses a document of hundreds of thousands of tags quickly', () => {
    const xml = '<testsuite>' + '<a/>'.repeat(200_001) + '</testsuite>';
    const start = process.hrtime.bigint();
    expect(codeOf(() => parseJUnit(xml))).to.equal('not_junit');
    expect(Number(process.hrtime.bigint() - start) / 1e6).to.be.lessThan(200);
  });

  it('keeps reruns in document order even after an own failure', () => {
    // Surefire may write the first attempt as the own result; the contract is reruns first.
    const xml =
      '<testsuite><testcase name="a"><failure message="own"/><rerunFailure message="r1"/><rerunFailure message="r2"/></testcase></testsuite>';
    expect(parseJUnit(xml).map((t) => t.message)).to.deep.equal(['r1', 'r2', 'own']);
  });
});

describe('parseJUnit storable values', () => {
  it('strips NUL from ids, suites and messages', () => {
    const xml =
      '<testsuite name="s&#0;x"><testcase classname="c&#0;" name="n&#0;"><failure message="m&#0;m"/></testcase></testsuite>';
    expect(parseJUnit(xml)[0]).to.include({ testCase: 'c#n', suite: 'sx', message: 'mm' });
  });

  it('gives no duration beyond int4', () => {
    const xml =
      '<testsuite><testcase name="a" time="1e300"/><testcase name="b" time="2147483.647"/><testcase name="c" time="2147483.648"/></testsuite>';
    expect(parseJUnit(xml).map((t) => t.durationMs)).to.deep.equal([null, 2147483647, null]);
  });

  it('skips a testcase with neither name nor classname and uses either alone', () => {
    const xml =
      '<testsuite><testcase time="1"/><testcase classname="C"/><testcase name="n"/></testsuite>';
    expect(parseJUnit(xml).map((t) => t.testCase)).to.deep.equal(['C', 'n']);
  });

  it('cuts an over-long name to 512 and suite to 200 without splitting a pair', () => {
    const xml = `<testsuite name="${'s'.repeat(199)}\u{1F600}"><testcase name="${'n'.repeat(511)}\u{1F600}"/></testsuite>`;
    const [t] = parseJUnit(xml);
    expect(t.testCase).to.equal('n'.repeat(511));
    expect(t.suite).to.equal('s'.repeat(199));
  });
});

describe('parseJUnit timestamps and labels', () => {
  it("keeps a suite's timestamp apart from a testcase's own: only its own is the test's start", () => {
    const xml =
      '<testsuite name="s" timestamp="2026-12-06T10:00:00Z">' +
      '<testcase name="inherits"/>' +
      '<testcase name="own" timestamp="2026-12-06T10:00:05Z"/>' +
      '</testsuite>';
    const [inherits, own] = parseJUnit(xml);
    expect(inherits.startedAt).to.equal(null);
    expect(inherits.inheritedStartedAt).to.deep.equal(d('2026-12-06T10:00:00Z'));
    expect(own.startedAt).to.deep.equal(d('2026-12-06T10:00:05Z'));
    expect(own).to.not.have.property('inheritedStartedAt');
  });

  it("gives rerun children their testcase's own timestamp only, never the suite's", () => {
    const xml =
      '<testsuite name="s" timestamp="2026-12-06T10:00:00Z">' +
      '<testcase name="a"><rerunFailure message="r"/></testcase>' +
      '<testcase name="b" timestamp="2026-12-06T10:00:05Z"><flakyFailure message="f"/></testcase>' +
      '</testsuite>';
    const [aRerun, aOwn, bRerun] = parseJUnit(xml);
    expect(aRerun).to.include({ status: 'failed', startedAt: null });
    expect(aRerun).to.not.have.property('inheritedStartedAt');
    expect(aOwn.inheritedStartedAt).to.deep.equal(d('2026-12-06T10:00:00Z'));
    expect(bRerun.startedAt).to.deep.equal(d('2026-12-06T10:00:05Z'));
  });

  it('trims test ids and suites as the other readers do', () => {
    const [t] = parseJUnit(
      '<testsuite name="  s  "><testcase classname=" C " name="  n "/><testcase name="   "/></testsuite>',
    );
    expect(t).to.include({ testCase: 'C#n', suite: 's' });
    expect(parseJUnit('<testsuite><testcase name="   "/></testsuite>')).to.deep.equal([]);
  });
});

