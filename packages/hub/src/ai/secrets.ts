import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'crypto';

/**
 * Encryption of a secret the Hub must hand back to a provider, such as an AI API key
 * (docs/adr/0043). AES-256-GCM with a key derived from `XENON_SECRETS_KEY` and the organisation id
 * as associated data, so a row copied into another organisation's settings does not decrypt.
 *
 * `XENON_SECRETS_KEY` takes several comma-separated values, each at least 32 characters: the first
 * encrypts, every one decrypts, so a key is rotated by putting the new one first and saving the
 * secret again. Unset, nothing can be stored: the dashboard says so instead of keeping a key in
 * the clear.
 */

const VERSION = 'v1';
const MIN_LENGTH = 32;

export class SecretsUnavailable extends Error {
  constructor() {
    super('XENON_SECRETS_KEY is not set, so a secret cannot be stored');
  }
}

export class SecretsError extends Error {}

export interface Secrets {
  /** False when no secret is configured: `seal` would refuse. */
  readonly available: boolean;
  seal(plain: string, organizationId: string): string;
  open(sealed: string, organizationId: string): string;
}

function derive(secret: string): Buffer {
  return Buffer.from(hkdfSync('sha256', secret, 'xenon-secrets-v1', 'ai-settings', 32));
}

export function secretsFromEnv(env: NodeJS.ProcessEnv): Secrets {
  const raw = (env.XENON_SECRETS_KEY ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const secret of raw) {
    if (secret.length < MIN_LENGTH) {
      throw new Error(`XENON_SECRETS_KEY values must be at least ${MIN_LENGTH} characters`);
    }
  }
  const keys = raw.map(derive);
  return {
    available: keys.length > 0,
    seal(plain, organizationId) {
      if (keys.length === 0) throw new SecretsUnavailable();
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', keys[0], iv);
      cipher.setAAD(Buffer.from(organizationId));
      const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
      return [
        VERSION,
        iv.toString('base64url'),
        cipher.getAuthTag().toString('base64url'),
        body.toString('base64url'),
      ].join('.');
    },
    open(sealed, organizationId) {
      const [version, iv, tag, body] = sealed.split('.');
      if (version !== VERSION || !iv || !tag || body === undefined) {
        throw new SecretsError('the stored secret is in an unknown format');
      }
      for (const key of keys) {
        try {
          const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
          decipher.setAAD(Buffer.from(organizationId));
          decipher.setAuthTag(Buffer.from(tag, 'base64url'));
          return Buffer.concat([
            decipher.update(Buffer.from(body, 'base64url')),
            decipher.final(),
          ]).toString('utf8');
        } catch {
          // The next key may be the one it was sealed with.
        }
      }
      throw new SecretsError(
        keys.length === 0
          ? 'XENON_SECRETS_KEY is not set, so the stored secret cannot be read'
          : 'the stored secret does not decrypt with XENON_SECRETS_KEY',
      );
    },
  };
}
