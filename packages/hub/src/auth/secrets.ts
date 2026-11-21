import { createHash, randomBytes, timingSafeEqual } from 'crypto';

/** Constant-time string comparison; false (never throws) when the lengths differ. */
export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Random token, base64url encoded. The default 32 bytes gives 43 characters. */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

/** Lower-case hex SHA-256, how every stored secret is hashed. */
export function sha256Hex(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}
