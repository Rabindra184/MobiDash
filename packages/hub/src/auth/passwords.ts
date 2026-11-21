import { randomBytes, scrypt, timingSafeEqual } from 'crypto';
import { COMMON_PASSWORDS } from './common-passwords';

const N = 2 ** 15;
const R = 8;
const P = 1;
const KEY_LENGTH = 64;
const SALT_LENGTH = 16;
const MIN_LENGTH = 12;

// Limits applied to the parameters read back from a stored hash, so a damaged or hostile row
// cannot make verification allocate gigabytes.
const MAX_N = 2 ** 17;
const MAX_R = 16;
const MAX_P = 16;

function derive(
  password: string,
  salt: Buffer,
  n: number,
  r: number,
  p: number,
  length: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(
      password.normalize('NFKC'),
      salt,
      length,
      { N: n, r, p, maxmem: 256 * n * r + 128 * r * p },
      (err, key) => (err ? reject(err) : resolve(key)),
    );
  });
}

/** `scrypt$N$r$p$saltB64$hashB64`; the parameters travel with the hash so they can be raised later. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_LENGTH);
  const key = await derive(password, salt, N, R, P, KEY_LENGTH);
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64')}$${key.toString('base64')}`;
}

function parsePositiveInt(s: string): number | null {
  return /^[1-9][0-9]{0,9}$/.test(s) ? Number(s) : null;
}

/** Constant-time against the derived key; false, never an exception, for a malformed hash. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  try {
    const parts = typeof stored === 'string' ? stored.split('$') : [];
    if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
    const n = parsePositiveInt(parts[1]);
    const r = parsePositiveInt(parts[2]);
    const p = parsePositiveInt(parts[3]);
    if (n === null || r === null || p === null) return false;
    if (n < 2 || (n & (n - 1)) !== 0 || n > MAX_N || r > MAX_R || p > MAX_P) return false;
    const salt = Buffer.from(parts[4], 'base64');
    const expected = Buffer.from(parts[5], 'base64');
    if (salt.length === 0 || expected.length === 0) return false;
    const actual = await derive(password, salt, n, r, p, expected.length);
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

/** null when the password is acceptable, otherwise the reason it is not. No composition rules. */
export function checkPasswordPolicy(password: string): string | null {
  if (typeof password !== 'string') return `Password must be at least ${MIN_LENGTH} characters`;
  // Hashing uses the NFKC form, so the policy must judge that same form.
  const form = password.normalize('NFKC');
  if ([...form].length < MIN_LENGTH) {
    return `Password must be at least ${MIN_LENGTH} characters`;
  }
  if (COMMON_PASSWORDS.has(form.toLowerCase())) {
    return 'Password is too common; choose a less guessable one';
  }
  return null;
}

/** Email addresses are stored and looked up trimmed and lowercased. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}
