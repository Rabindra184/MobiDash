/**
 * The address an agent's WebDriver session takes its commands at (ADR-0030).
 *
 * appium-mcp's WebDriver library sends the URL's credential with `POST /session` only, so every
 * later command would arrive anonymous. The create therefore answers `appium:directConnect*`,
 * which that library follows: a path holding a secret that stands for the token the session was
 * created with, for that session alone. The token behind it is resolved again on every command, so
 * revocation, expiry and the IP allowlist apply as they would had the client sent it.
 */
import { randomBytes } from 'crypto';
import { sha256Hex } from '../auth/secrets';

/** Named in the log redaction lists: the secret is a bearer secret wherever the path is seen. */
export const COMMAND_SECRET_PREFIX = 'xwc1.';

/**
 * `text` with any command address secret taken out. A client's errors quote the address, so a test
 * that records one would otherwise keep the secret where others in the organisation can read it.
 */
export function withoutCommandSecrets(text: string): string {
  return text.replace(/xwc1\.[\w-]+/g, '[secret]');
}

export class CommandAddresses {
  /** Keyed by the secret's hash, so a lookup compares nothing secret. */
  private readonly bySecret = new Map<string, { appiumId: string; token: string }>();

  /** A secret that stands for `token` on this one session. */
  issue(appiumId: string, token: string): string {
    const secret = COMMAND_SECRET_PREFIX + randomBytes(32).toString('base64url');
    this.bySecret.set(sha256Hex(secret), { appiumId, token });
    return secret;
  }

  /** The token behind `secret` when it was issued for `appiumId`; else null. */
  tokenFor(secret: string, appiumId: string): string | null {
    const found = this.bySecret.get(sha256Hex(secret));
    return found && found.appiumId === appiumId ? found.token : null;
  }

  /** The session is gone: so is its address. */
  drop(appiumId: string): void {
    for (const [hash, entry] of this.bySecret) {
      if (entry.appiumId === appiumId) this.bySecret.delete(hash);
    }
  }
}
