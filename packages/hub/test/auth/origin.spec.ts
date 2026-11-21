import { expect } from 'chai';
import { originAllowed } from '../../src/auth/origin';

const req = (headers: Record<string, string>) => ({ headers }) as any;

describe('originAllowed', () => {
  it("allows the Hub's own origin, by the Host header, over either scheme", () => {
    expect(originAllowed(req({ host: 'hub:4723', origin: 'http://hub:4723' }), [])).to.equal(true);
    expect(originAllowed(req({ host: 'Hub:4723', origin: 'https://hub:4723' }), [])).to.equal(true);
  });

  it('allows XENON_ALLOWED_ORIGINS exactly', () => {
    const allowed = ['https://dash.example'];
    expect(originAllowed(req({ host: 'hub', origin: 'https://dash.example' }), allowed)).to.equal(
      true,
    );
    expect(originAllowed(req({ host: 'hub', origin: 'http://dash.example' }), allowed)).to.equal(
      false,
    );
  });

  it('refuses another origin, a different port, null and garbage', () => {
    for (const origin of ['https://evil.example', 'http://hub:4724', 'null', 'not a url']) {
      expect(originAllowed(req({ host: 'hub:4723', origin }), []), origin).to.equal(false);
    }
  });

  it('refuses a missing Origin unless told to allow it', () => {
    expect(originAllowed(req({ host: 'hub' }), [])).to.equal(false);
    expect(originAllowed(req({ host: 'hub' }), [], { allowMissing: true })).to.equal(true);
    expect(
      originAllowed(req({ host: 'hub', origin: 'https://evil.example' }), [], {
        allowMissing: true,
      }),
    ).to.equal(false);
  });

  it('refuses when there is no Host to compare with', () => {
    expect(originAllowed(req({ origin: 'http://hub' }), [])).to.equal(false);
  });

  it('uses X-Forwarded-Host for the own origin only when proxy trust is on', () => {
    const r = req({
      host: '10.0.0.5:4723',
      'x-forwarded-host': 'hub.example.com',
      origin: 'https://hub.example.com',
    });
    expect(originAllowed(r, [])).to.equal(false);
    expect(originAllowed(r, [], { trustProxy: true })).to.equal(true);
  });
});
