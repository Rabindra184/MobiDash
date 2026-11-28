import { expect } from 'chai';
import { harFailed, harMatches, harRows } from '../../web/src/har';

const entry = (over: Record<string, unknown> = {}) => ({
  startedDateTime: '2026-11-27T10:00:00.000Z',
  time: 123.4,
  request: {
    method: 'POST',
    url: 'https://api.example.test/v1/login?next=%2Fhome',
    headers: [{ name: 'Content-Type', value: 'application/json' }],
    postData: { mimeType: 'application/json', text: '{"user":"a"}' },
  },
  response: {
    status: 200,
    statusText: 'OK',
    headers: [{ name: 'Content-Type', value: 'application/json; charset=utf-8' }],
    content: { size: 42, mimeType: 'application/json; charset=utf-8', text: '{"ok":true}' },
  },
  ...over,
});

describe('Network capture rows (har.ts)', () => {
  it('reads an entry into a row: host, path with query, type without parameters', () => {
    const [row] = harRows({ log: { version: '1.2', entries: [entry()] } });
    expect(row).to.include({
      index: 0,
      method: 'POST',
      host: 'api.example.test',
      path: '/v1/login?next=%2Fhome',
      status: 200,
      mimeType: 'application/json',
      size: 42,
      timeMs: 123.4,
      requestBody: '{"user":"a"}',
      responseBody: '{"ok":true}',
    });
    expect(row!.requestHeaders).to.deep.equal([
      { name: 'Content-Type', value: 'application/json' },
    ]);
  });

  it('gives no rows for something that is not a HAR, and skips junk entries', () => {
    expect(harRows(null)).to.deep.equal([]);
    expect(harRows({ log: { entries: 'x' } })).to.deep.equal([]);
    expect(harRows({ log: { entries: [null, 3, entry()] } })).to.have.length(1);
  });

  it('copes with a missing response, a relative URL and a binary body', () => {
    const [row] = harRows({
      log: {
        entries: [
          {
            request: { method: 'GET', url: '/relative' },
            response: { content: { encoding: 'base64', text: 'AAAA' } },
          },
        ],
      },
    });
    expect(row).to.include({ status: 0, host: '', path: '/relative', responseBody: null });
    expect(harFailed(row!)).to.equal(true);
  });

  it('counts no response and 4xx/5xx as failed, and matches every word of a query', () => {
    const rows = harRows({
      log: {
        entries: [
          entry(),
          entry({ response: { status: 404, content: {} } }),
          entry({ response: { status: 503, content: {} } }),
        ],
      },
    });
    expect(rows.map(harFailed)).to.deep.equal([false, true, true]);
    expect(harMatches(rows[1]!, 'login 404')).to.equal(true);
    expect(harMatches(rows[1]!, 'login 500')).to.equal(false);
    expect(harMatches(rows[0]!, '')).to.equal(true);
  });

  it('reads the Node pass-through marks: a working tunnel is not a failure, a refusal is', () => {
    const [tunnel, refused] = harRows({
      log: {
        entries: [
          {
            request: { method: 'CONNECT', url: 'https://example.com:443' },
            response: { status: 0, content: {} },
            comment: 'passed through without decryption',
            _passthrough: true,
            _failure: null,
          },
          {
            request: { method: 'CONNECT', url: 'https://pinned.test:443' },
            response: { status: 0, content: {} },
            _passthrough: true,
            _failure: 'not_decrypted',
          },
        ],
      },
    });
    expect(tunnel).to.include({ passthrough: true, failure: null });
    expect(harFailed(tunnel!)).to.equal(false);
    expect(refused).to.include({ passthrough: true, failure: 'not_decrypted' });
    expect(harFailed(refused!)).to.equal(true);
  });
});
