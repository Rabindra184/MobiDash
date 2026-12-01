import { expect } from 'chai';
import { randomBytes } from 'crypto';
import {
  base32Decode,
  base32Encode,
  hotp,
  matchTotp,
  newTotpSecret,
  otpauthUri,
  totpAt,
  totpStep,
} from '../../src/auth/totp';
import { normalizeRecoveryCode } from '../../src/auth/MfaService';

describe('TOTP (RFC 6238)', () => {
  // RFC 6238 appendix B, SHA-1, 8 digits, key "12345678901234567890".
  const key = Buffer.from('12345678901234567890', 'ascii');
  const vectors: Array<[number, string]> = [
    [59, '94287082'],
    [1111111109, '07081804'],
    [1111111111, '14050471'],
    [1234567890, '89005924'],
    [2000000000, '69279037'],
    [20000000000, '65353130'],
  ];
  for (const [seconds, code] of vectors) {
    it(`matches the RFC vector at T=${seconds}`, () => {
      expect(hotp(key, totpStep(seconds * 1000), 8)).to.equal(code);
    });
  }

  it('matches RFC 4226 HOTP vectors at 6 digits', () => {
    const expected = ['755224', '287082', '359152', '969429', '338314'];
    expected.forEach((code, counter) => expect(hotp(key, counter)).to.equal(code));
  });

  it('round-trips base32 and makes 160-bit secrets', () => {
    for (let i = 0; i < 20; i++) {
      const buf = randomBytes(1 + i);
      expect(base32Decode(base32Encode(buf)).equals(buf)).to.equal(true);
    }
    expect(base32Decode(newTotpSecret())).to.have.length(20);
    expect(() => base32Decode('not base32!')).to.throw();
  });

  it('accepts a code one step either side, and nothing further', () => {
    const secret = newTotpSecret();
    const now = 1_800_000_000_000;
    const step = totpStep(now);
    expect(matchTotp(secret, totpAt(secret, now), now)).to.equal(step);
    expect(matchTotp(secret, totpAt(secret, now - 30_000), now)).to.equal(step - 1);
    expect(matchTotp(secret, totpAt(secret, now + 30_000), now)).to.equal(step + 1);
    expect(matchTotp(secret, totpAt(secret, now + 60_000), now)).to.equal(null);
    expect(matchTotp(secret, totpAt(secret, now - 60_000), now)).to.equal(null);
  });

  it('refuses anything that is not six digits', () => {
    const secret = newTotpSecret();
    const now = Date.now();
    const code = totpAt(secret, now);
    for (const bad of ['', '12345', '1234567', `${code} `, 'abcdef', `0x${code}`]) {
      expect(matchTotp(secret, bad, now), bad).to.equal(null);
    }
  });

  it('builds an otpauth URI an authenticator reads, with nothing but issuer and account', () => {
    const uri = new URL(otpauthUri('JBSWY3DPEHPK3PXP', 'a@b.io'));
    expect(uri.protocol).to.equal('otpauth:');
    expect(uri.host).to.equal('totp');
    expect(decodeURIComponent(uri.pathname)).to.equal('/Xenon:a@b.io');
    expect(uri.searchParams.get('secret')).to.equal('JBSWY3DPEHPK3PXP');
    expect(uri.searchParams.get('issuer')).to.equal('Xenon');
    expect(uri.searchParams.get('period')).to.equal('30');
    expect(uri.searchParams.get('digits')).to.equal('6');
  });

  it('normalizes recovery codes: case, dashes and spaces do not matter', () => {
    expect(normalizeRecoveryCode('abcd-efgh-ijkl-mn23')).to.equal('ABCDEFGHIJKLMN23');
    expect(normalizeRecoveryCode(' ABCD EFGH IJKL MN23 ')).to.equal('ABCDEFGHIJKLMN23');
  });
});
