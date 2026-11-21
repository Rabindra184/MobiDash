import { expect } from 'chai';
import { randomBytes, scryptSync } from 'crypto';
import {
  checkPasswordPolicy,
  hashPassword,
  normalizeEmail,
  verifyPassword,
} from '../../src/auth/passwords';
import { COMMON_PASSWORDS } from '../../src/auth/common-passwords';

describe('passwords', function () {
  this.timeout(30_000);

  it('hashes as scrypt$N$r$p$salt$hash with the documented parameters', async () => {
    const h = await hashPassword('correct horse battery');
    expect(h).to.match(/^scrypt\$32768\$8\$1\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/);
    const parts = h.split('$');
    expect(Buffer.from(parts[5], 'base64')).to.have.length(64);
  });

  it('salts every hash', async () => {
    expect(await hashPassword('correct horse battery')).to.not.equal(
      await hashPassword('correct horse battery'),
    );
  });

  it('verifies the right password and rejects a wrong one', async () => {
    const h = await hashPassword('correct horse battery');
    expect(await verifyPassword('correct horse battery', h)).to.equal(true);
    expect(await verifyPassword('correct horse batterz', h)).to.equal(false);
  });

  it('uses the parameters stored in the hash, not the current defaults', async () => {
    const salt = randomBytes(16);
    const dk = scryptSync('another long passphrase', salt, 64, { N: 1024, r: 8, p: 1 });
    const stored = `scrypt$1024$8$1$${salt.toString('base64')}$${dk.toString('base64')}`;
    expect(await verifyPassword('another long passphrase', stored)).to.equal(true);
  });

  it('verifies composed and decomposed input identically', async () => {
    const h = await hashPassword('café au lait 2024');
    expect(await verifyPassword('café au lait 2024', h)).to.equal(true);
  });

  it('returns false, never throws, on a malformed stored hash', async () => {
    for (const bad of [
      '',
      'garbage',
      'scrypt$x$8$1$aa$bb',
      'scrypt$32768$8$1$aa',
      'bcrypt$32768$8$1$aa$bb',
      'scrypt$32768$8$1$$',
      'scrypt$0$8$1$aa$bb',
      'scrypt$32768$8$1$AAAA$AAAA',
      'scrypt$1000$8$1$AAAA$AAAA',
      'scrypt$4294967296$8$1$AAAA$AAAA',
    ]) {
      expect(await verifyPassword('whatever password', bad), bad).to.equal(false);
    }
  });

  describe('checkPasswordPolicy', () => {
    it('accepts a 12-character password', () => {
      expect(checkPasswordPolicy('x7Kp!q2vNb9z')).to.equal(null);
    });
    it('refuses 11 characters with a reason', () => {
      expect(checkPasswordPolicy('x7Kp!q2vNb9')).to.match(/at least 12/);
    });
    it('refuses a common password, compared case-insensitively', () => {
      expect(checkPasswordPolicy('password1234')).to.match(/common/);
      expect(checkPasswordPolicy('PassWord1234')).to.match(/common/);
    });
    it('checks the NFKC form: full-width common passwords are refused', () => {
      expect(checkPasswordPolicy('ｐａｓｓｗｏｒｄ１２３４')).to.match(/common/);
    });
    it('measures length on the NFKC form: combining pairs do not pad the length', () => {
      expect(checkPasswordPolicy('é'.repeat(6))).to.match(/at least 12/);
    });
    it('has no composition rules', () => {
      expect(checkPasswordPolicy('alllowercasebutlongenough')).to.equal(null);
    });
    it('ships a built-in list that is all lowercase and includes password1234', () => {
      expect(COMMON_PASSWORDS.has('password1234')).to.equal(true);
      for (const p of COMMON_PASSWORDS) expect(p).to.equal(p.toLowerCase());
    });
  });

  it('normalizeEmail trims and lowercases', () => {
    expect(normalizeEmail('  Bob@Example.COM \n')).to.equal('bob@example.com');
  });
});
