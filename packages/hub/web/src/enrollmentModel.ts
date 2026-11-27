// Node enrollment tokens (ADR-0016) as the dashboard sees them. No React and no network here, so
// the rules can be tested on their own (test/dashboard/web-enrollment.spec.ts).

export type EnrollmentTokenState = 'active' | 'used' | 'expired' | 'revoked';

/** One row of `GET /xenon/api/v1/node-enrollment-tokens`. Never carries the token itself. */
export interface EnrollmentToken {
  id: string;
  name: string;
  state: EnrollmentTokenState;
  createdBy: { type: string; id: string };
  expiresAt: string;
  usedAt: string | null;
  usedByNodeId: string | null;
  revokedAt: string | null;
  createdAt: string;
}

/** The answer to creating one: the only time the Hub sends `token`. */
export interface CreatedEnrollmentToken extends EnrollmentToken {
  token: string;
}

/** How long a new token may wait for its Node. The Hub takes 1 minute to 7 days. */
export const EXPIRY_CHOICES: ReadonlyArray<{ minutes: number; label: string }> = [
  { minutes: 15, label: '15 minutes' },
  { minutes: 60, label: '1 hour' },
  { minutes: 24 * 60, label: '1 day' },
  { minutes: 7 * 24 * 60, label: '7 days' },
];
export const DEFAULT_EXPIRY_MINUTES = 60;
export const MAX_TOKEN_NAME = 200;

/** The body of a create request; an empty name is left to the Hub's default. */
export function createTokenBody(
  name: string,
  minutes: number,
): { name?: string; expiresInMinutes: number } {
  const trimmed = name.trim();
  return { ...(trimmed ? { name: trimmed } : {}), expiresInMinutes: minutes };
}

export type Tone = 'ok' | 'busy' | 'held' | 'warn' | 'error' | 'off';

export const TOKEN_STATE: Record<EnrollmentTokenState, { tone: Tone; label: string }> = {
  active: { tone: 'ok', label: 'Active' },
  used: { tone: 'off', label: 'Used' },
  expired: { tone: 'off', label: 'Expired' },
  revoked: { tone: 'off', label: 'Revoked' },
};

/** A state the Hub may add later is shown as it came, not hidden. */
export const tokenState = (state: string): { tone: Tone; label: string } =>
  TOKEN_STATE[state as EnrollmentTokenState] ?? { tone: 'off', label: state };

/** Active tokens first-class; the spent ones are history. */
export const isSpent = (t: Pick<EnrollmentToken, 'state'>): boolean => t.state !== 'active';

/** Only what a shell passes through unchanged; anything else is single-quoted. */
function shellWord(value: string): string {
  return /^[A-Za-z0-9._:/@%+=-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

export interface InstallCommands {
  linux: string;
  macos: string;
  /** Without a terminal: the token comes from a file only its owner can read. */
  unattended: string;
}

/**
 * The commands that enroll a Node (`scripts/install-node.sh`, docs/node-install.md). The token is
 * never part of a command: the installer refuses one on the command line, so it stays out of
 * shell history and `ps`. It asks for it with input hidden, or reads it from a file.
 */
export function installCommands(hubUrl: string): InstallCommands {
  const url = shellWord(hubUrl);
  return {
    linux: `sudo bash install-node.sh --hub-url ${url}`,
    macos: `bash install-node.sh --hub-url ${url}`,
    unattended: `bash install-node.sh --hub-url ${url} --enrollment-token-file FILE`,
  };
}
