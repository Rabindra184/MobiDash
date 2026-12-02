import { expect } from 'chai';
import { crashKindWord, crashReportLogId, firstLine, sortCrashes } from '../../web/src/crashes';

const row = (over: Record<string, unknown> = {}) => ({
  id: 'c1',
  kind: 'crash' as const,
  process: 'com.example.app',
  pid: 100,
  app: true as boolean | null,
  at: 1000,
  summary: 'FATAL EXCEPTION: main\n\tat com.example.Foo.bar(Foo.java:1)',
  source: 'logcat' as const,
  artifact: null,
  ...over,
});

describe('dashboard crashes helpers', () => {
  it('names a crash "Crash" and an ANR "Not responding"', () => {
    expect(crashKindWord('crash')).to.equal('Crash');
    expect(crashKindWord('anr')).to.equal('Not responding');
  });

  it('takes the first non-empty line of a summary, trimmed', () => {
    expect(firstLine('\n  FATAL EXCEPTION: main \nat x')).to.equal('FATAL EXCEPTION: main');
    expect(firstLine('single')).to.equal('single');
    expect(firstLine('')).to.equal('');
    expect(firstLine('\r\nwin line\r\nnext')).to.equal('win line');
  });

  it('sorts oldest first and does not mutate the input', () => {
    const input = [
      row({ id: 'b', at: 2000 }),
      row({ id: 'a', at: 1000 }),
      row({ id: 'c', at: 1000 }),
    ];
    const out = sortCrashes(input);
    expect(out.map((c) => c.id)).to.deep.equal(['a', 'c', 'b']);
    expect(input[0].id).to.equal('b');
  });
});

describe('crashReportLogId', () => {
  const logs = [
    { id: 'art-1', name: 'device.log' },
    { id: 'art-2', name: 'Shop-2026-12-02-005759.ips' },
  ];

  it('finds the device log stored under the crash report file name', () => {
    expect(crashReportLogId(row({ artifact: 'Shop-2026-12-02-005759.ips' }), logs)).to.equal(
      'art-2',
    );
  });

  it('is null when no stored log has that name, so the button is hidden', () => {
    expect(crashReportLogId(row({ artifact: 'Other-2026-12-02-010000.ips' }), logs)).to.equal(null);
  });

  it('is null for a crash with no report or before the logs have loaded', () => {
    expect(crashReportLogId(row({ artifact: null }), logs)).to.equal(null);
    expect(crashReportLogId(row({ artifact: 'Shop-2026-12-02-005759.ips' }), null)).to.equal(null);
  });

  it('never treats the file name as an id', () => {
    expect(crashReportLogId(row({ artifact: 'art-1' }), logs)).to.equal(null);
  });
});
