import { randomBytes } from 'crypto';
import type { Secrets } from '../ai/secrets';
import type { AuditEventInput } from '../audit/AuditService';
import { DEFAULT_ORG_ID } from './principal';
import { randomToken, sha256Hex } from './secrets';
import { base32Encode, matchTotp, newTotpSecret, otpauthUri } from './totp';

/**
 * A second factor for local password sign-in (ADR-0052): TOTP with single-use recovery codes.
 *
 * Users are global, so a factor belongs to the person, not to an organisation. Its secret is
 * sealed with `XENON_SECRETS_KEY` (ADR-0043's sealing) bound to the user (`user:<id>` as
 * associated data), so a row copied onto another user does not open. Recovery codes are stored as
 * SHA-256 of 80 random bits each, shown once.
 *
 * A password that passes when a second factor is needed gives a challenge, not a session: a
 * random token whose hash is a `mfa_challenges` row, single use, five minutes, at most
 * `CHALLENGE_ATTEMPTS` codes. Accepted TOTP steps are recorded per user, so a code is good once.
 */

export const CHALLENGE_TTL_MS = 5 * 60_000;
export const CHALLENGE_ATTEMPTS = 5;
export const RECOVERY_CODE_COUNT = 10;

export type ChallengeKind = 'verify' | 'enroll';
export type FirstFactor = 'password' | 'invite';
export type SecondFactorUsed = 'totp' | 'recovery_code';

/** What the person typed at the second step: a six-digit code or a recovery code. */
export interface SecondFactorInput {
  code?: string;
  recoveryCode?: string;
}

export class MfaUnavailableError extends Error {
  constructor() {
    super('XENON_SECRETS_KEY is not set, so a second factor cannot be stored');
  }
}

export class MfaStateError extends Error {
  constructor(
    readonly code: 'mfa_enabled' | 'mfa_not_enrolled' | 'mfa_required',
    message: string,
  ) {
    super(message);
  }
}

export interface MfaServiceOptions {
  now?: () => Date;
  /** Writes a user-level event into each of the user's organisations (`UserService.recordForUser`). */
  recordForUser?: (userId: string, event: Omit<AuditEventInput, 'orgId'>) => Promise<void>;
}

/** Recovery codes: 16 base32 characters (80 bits) in four groups, case and dashes ignored. */
function newRecoveryCode(): string {
  return base32Encode(randomBytes(10)).match(/.{4}/g)!.join('-');
}

export function normalizeRecoveryCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z2-7]/g, '');
}

const aad = (userId: string) => `user:${userId}`;

export interface ChallengeRow {
  id: string;
  userId: string;
  kind: ChallengeKind;
  method: FirstFactor;
  pendingSecretEnc: string | null;
  createdAt: Date;
}

export class MfaService {
  private readonly now: () => Date;

  constructor(
    private readonly db: any,
    private readonly secrets: Secrets,
    private readonly options: MfaServiceOptions = {},
  ) {
    this.now = options.now ?? (() => new Date());
  }

  /** False when `XENON_SECRETS_KEY` is unset: nobody can enroll and no organisation require MFA. */
  get available(): boolean {
    return this.secrets.available;
  }

  private record(userId: string, event: Omit<AuditEventInput, 'orgId'>): Promise<void> {
    return this.options.recordForUser?.(userId, event) ?? Promise.resolve();
  }

  // ── Organisation rule ───

  /** Whether local password sign-in into `orgId` needs a second factor. */
  async orgRequiresMfa(orgId: string): Promise<boolean> {
    const row = await this.db.orgSecuritySettings.findUnique({
      where: { organizationId: orgId },
      select: { mfaRequired: true },
    });
    return row?.mfaRequired === true;
  }

  /**
   * The organisations a user belongs to for this rule: their memberships, or the default one for a
   * platform admin without any (where such an admin works).
   */
  private async organizationsOfUser(userId: string): Promise<string[]> {
    const rows: Array<{ organizationId: string }> = await this.db.membership.findMany({
      where: { userId },
      select: { organizationId: true },
    });
    if (rows.length > 0) return rows.map((r) => r.organizationId);
    const user = await this.db.user.findUnique({
      where: { id: userId },
      select: { platformAdmin: true },
    });
    return user?.platformAdmin ? [DEFAULT_ORG_ID] : [];
  }

  // ── The person's factor ───

  /** The user's confirmed factor, if any. */
  private async confirmedFactor(userId: string) {
    const row = await this.db.userMfa.findUnique({ where: { userId } });
    return row?.confirmedAt ? row : null;
  }

  async status(userId: string): Promise<{
    enabled: boolean;
    enabledAt: Date | null;
    recoveryCodesLeft: number;
    requiredBy: string[];
  }> {
    const row = await this.confirmedFactor(userId);
    const left = row
      ? await this.db.userRecoveryCode.count({ where: { userId, usedAt: null } })
      : 0;
    const requiredBy: string[] = [];
    for (const orgId of await this.organizationsOfUser(userId)) {
      if (await this.orgRequiresMfa(orgId)) requiredBy.push(orgId);
    }
    return {
      enabled: !!row,
      enabledAt: row?.confirmedAt ?? null,
      recoveryCodesLeft: left,
      requiredBy,
    };
  }

  /**
   * What a correct password still needs before a session: `verify` when the person has a factor,
   * `enroll` when one of `orgIds` (where the sign-in may land) requires one and they have none,
   * null when nothing is needed.
   */
  async secondStepFor(userId: string, orgIds: string[]): Promise<ChallengeKind | null> {
    if (await this.confirmedFactor(userId)) return 'verify';
    for (const orgId of orgIds) if (await this.orgRequiresMfa(orgId)) return 'enroll';
    return null;
  }

  /** Starts (or restarts) enrollment in a live session: a fresh secret, not yet in force. */
  async beginEnrollment(
    userId: string,
    email: string,
  ): Promise<{ secret: string; otpauthUrl: string }> {
    if (!this.available) throw new MfaUnavailableError();
    if (await this.confirmedFactor(userId)) {
      throw new MfaStateError('mfa_enabled', 'Two-step sign-in is already on; turn it off first');
    }
    const secret = newTotpSecret();
    const secretEnc = this.secrets.seal(secret, aad(userId));
    await this.db.userMfa.upsert({
      where: { userId },
      create: { userId, secretEnc },
      update: { secretEnc, confirmedAt: null, lastUsedStep: null },
    });
    return { secret, otpauthUrl: otpauthUri(secret, email) };
  }

  /**
   * Confirms a pending enrollment with its first code. Returns the recovery codes (shown once), or
   * null for a wrong code.
   */
  async confirmEnrollment(userId: string, code: string): Promise<string[] | null> {
    const row = await this.db.userMfa.findUnique({ where: { userId } });
    if (!row) throw new MfaStateError('mfa_not_enrolled', 'Start enrollment first');
    if (row.confirmedAt) {
      throw new MfaStateError('mfa_enabled', 'Two-step sign-in is already on');
    }
    const step = matchTotp(
      this.secrets.open(row.secretEnc, aad(userId)),
      code,
      this.now().getTime(),
    );
    if (step === null) return null;
    const codes = await this.db.$transaction(async (tx: any) => {
      const { count } = await tx.userMfa.updateMany({
        where: { userId, confirmedAt: null, secretEnc: row.secretEnc },
        data: { confirmedAt: this.now(), lastUsedStep: step },
      });
      if (count === 0) return null;
      return this.replaceRecoveryCodes(tx, userId);
    });
    if (codes) {
      await this.record(userId, {
        action: 'auth.mfa.enroll',
        target: { type: 'user', id: userId },
      });
    }
    return codes;
  }

  /**
   * Checks a code against the user's confirmed factor: a TOTP code for a step newer than the last
   * accepted one (recorded atomically, so a code is good once), or an unused recovery code (spent).
   */
  async verify(userId: string, input: SecondFactorInput): Promise<SecondFactorUsed | null> {
    const row = await this.confirmedFactor(userId);
    if (!row) return null;
    if (typeof input.code === 'string' && input.code) {
      const step = matchTotp(
        this.secrets.open(row.secretEnc, aad(userId)),
        input.code.replace(/\s/g, ''),
        this.now().getTime(),
      );
      if (step === null) return null;
      const { count } = await this.db.userMfa.updateMany({
        where: {
          userId,
          confirmedAt: { not: null },
          OR: [{ lastUsedStep: null }, { lastUsedStep: { lt: step } }],
        },
        data: { lastUsedStep: step },
      });
      return count === 1 ? 'totp' : null;
    }
    if (typeof input.recoveryCode === 'string' && input.recoveryCode) {
      const normalized = normalizeRecoveryCode(input.recoveryCode);
      if (normalized.length !== 16) return null;
      const { count } = await this.db.userRecoveryCode.updateMany({
        where: { userId, codeHash: sha256Hex(normalized), usedAt: null },
        data: { usedAt: this.now() },
      });
      if (count !== 1) return null;
      await this.record(userId, {
        action: 'auth.mfa.recovery_code_used',
        target: { type: 'user', id: userId },
      });
      return 'recovery_code';
    }
    return null;
  }

  /** New recovery codes (the old ones stop working); needs a confirmed factor. */
  async regenerateRecoveryCodes(userId: string): Promise<string[]> {
    if (!(await this.confirmedFactor(userId))) {
      throw new MfaStateError('mfa_not_enrolled', 'Two-step sign-in is off');
    }
    const codes = await this.db.$transaction((tx: any) => this.replaceRecoveryCodes(tx, userId));
    await this.record(userId, {
      action: 'auth.mfa.recovery_codes',
      target: { type: 'user', id: userId },
    });
    return codes;
  }

  private async replaceRecoveryCodes(tx: any, userId: string): Promise<string[]> {
    await tx.userRecoveryCode.deleteMany({ where: { userId } });
    const codes = Array.from({ length: RECOVERY_CODE_COUNT }, newRecoveryCode);
    await tx.userRecoveryCode.createMany({
      data: codes.map((c) => ({ userId, codeHash: sha256Hex(normalizeRecoveryCode(c)) })),
    });
    return codes;
  }

  /**
   * The person turns their factor off. Refused while an organisation of theirs requires one: the
   * next sign-in would only make them enroll again, and the rule is the organisation's to lift.
   */
  async disable(userId: string): Promise<void> {
    const { requiredBy } = await this.status(userId);
    if (requiredBy.length > 0) {
      throw new MfaStateError(
        'mfa_required',
        'An organisation you belong to requires two-step sign-in',
      );
    }
    await this.remove(userId);
    await this.record(userId, { action: 'auth.mfa.disable', target: { type: 'user', id: userId } });
  }

  /** Removes the factor and its codes (an admin's reset, or `disable`). True when one existed. */
  async remove(userId: string): Promise<boolean> {
    return this.db.$transaction(async (tx: any) => {
      const { count } = await tx.userMfa.deleteMany({ where: { userId } });
      await tx.userRecoveryCode.deleteMany({ where: { userId } });
      // A pending sign-in step must not outlive the factor it was for.
      await tx.mfaChallenge.updateMany({
        where: { userId, usedAt: null },
        data: { usedAt: this.now() },
      });
      return count > 0;
    });
  }

  // ── Sign-in challenges ───

  /** A new challenge for the second step of a sign-in; the token is returned once, never stored. */
  async issueChallenge(
    userId: string,
    kind: ChallengeKind,
    method: FirstFactor,
  ): Promise<{ token: string; expiresAt: Date }> {
    if (kind === 'enroll' && !this.available) throw new MfaUnavailableError();
    const token = randomToken();
    const now = this.now();
    const expiresAt = new Date(now.getTime() + CHALLENGE_TTL_MS);
    // Expired rows of anyone go with each new one; they are never read again.
    await this.db.mfaChallenge.deleteMany({ where: { expiresAt: { lt: now } } });
    await this.db.mfaChallenge.create({
      data: { userId, tokenHash: sha256Hex(token), kind, method, createdAt: now, expiresAt },
    });
    return { token, expiresAt };
  }

  /** A live, unused challenge, without spending an attempt; null otherwise. */
  async peekChallenge(token: string): Promise<ChallengeRow | null> {
    if (typeof token !== 'string' || !token || token.length > 256) return null;
    const row = await this.db.mfaChallenge.findUnique({ where: { tokenHash: sha256Hex(token) } });
    if (!row || row.usedAt || row.expiresAt.getTime() <= this.now().getTime()) return null;
    if (row.attempts >= CHALLENGE_ATTEMPTS) return null;
    return row;
  }

  /**
   * An enroll challenge's secret: made on the first ask and kept on the challenge (sealed), so
   * asking again shows the same one. Null for an unknown, spent or verify challenge.
   */
  async challengeEnrollment(
    token: string,
    email: string,
  ): Promise<{ secret: string; otpauthUrl: string } | null> {
    const row = await this.peekChallenge(token);
    if (!row || row.kind !== 'enroll') return null;
    if (!this.available) throw new MfaUnavailableError();
    let secret: string;
    if (row.pendingSecretEnc) {
      secret = this.secrets.open(row.pendingSecretEnc, aad(row.userId));
    } else {
      secret = newTotpSecret();
      const sealed = this.secrets.seal(secret, aad(row.userId));
      const { count } = await this.db.mfaChallenge.updateMany({
        where: { id: row.id, pendingSecretEnc: null },
        data: { pendingSecretEnc: sealed },
      });
      if (count === 0) {
        // A concurrent ask stored one first: show that one.
        const again = await this.db.mfaChallenge.findUnique({ where: { id: row.id } });
        if (!again?.pendingSecretEnc) return null;
        secret = this.secrets.open(again.pendingSecretEnc, aad(row.userId));
      }
    }
    return { secret, otpauthUrl: otpauthUri(secret, email) };
  }

  /**
   * Spends one attempt on the challenge and checks the code. On success the challenge is used up
   * and, for an enroll challenge, the factor is confirmed and recovery codes are made. Null when
   * the challenge is unknown, spent, expired or out of attempts, or the code is wrong.
   */
  async completeChallenge(
    token: string,
    input: SecondFactorInput,
  ): Promise<
    | { ok: true; challenge: ChallengeRow; used: SecondFactorUsed; recoveryCodes?: string[] }
    | { ok: false; challenge: ChallengeRow | null }
  > {
    if (typeof token !== 'string' || !token || token.length > 256) {
      return { ok: false, challenge: null };
    }
    const now = this.now();
    // One statement: concurrent attempts each take their own count, never more than the cap.
    const rows: any[] = await this.db.$queryRaw`
      UPDATE mfa_challenges SET attempts = attempts + 1
       WHERE token_hash = ${sha256Hex(token)}
         AND used_at IS NULL
         AND expires_at > (${now}::timestamptz AT TIME ZONE 'utc')
         AND attempts < ${CHALLENGE_ATTEMPTS}
      RETURNING id, user_id, kind, method, pending_secret_enc, created_at`;
    if (rows.length === 0) return { ok: false, challenge: null };
    const r = rows[0];
    const challenge: ChallengeRow = {
      id: r.id,
      userId: r.user_id,
      kind: r.kind,
      method: r.method,
      pendingSecretEnc: r.pending_secret_enc,
      createdAt: r.created_at,
    };
    const spend = async (tx: any): Promise<boolean> =>
      (
        await tx.mfaChallenge.updateMany({
          where: { id: challenge.id, usedAt: null },
          data: { usedAt: this.now() },
        })
      ).count === 1;

    if (challenge.kind === 'verify') {
      const used = await this.verify(challenge.userId, input);
      if (!used) return { ok: false, challenge };
      if (!(await spend(this.db))) return { ok: false, challenge };
      return { ok: true, challenge, used };
    }

    // enroll: the first code for the secret this challenge showed.
    if (!challenge.pendingSecretEnc || typeof input.code !== 'string') {
      return { ok: false, challenge };
    }
    const secret = this.secrets.open(challenge.pendingSecretEnc, aad(challenge.userId));
    const step = matchTotp(secret, input.code.replace(/\s/g, ''), now.getTime());
    if (step === null) return { ok: false, challenge };
    const recoveryCodes: string[] | null = await this.db.$transaction(async (tx: any) => {
      if (!(await spend(tx))) return null;
      // Enrolled meanwhile (another tab): that factor stands; this one is not installed over it.
      const existing = await tx.userMfa.findUnique({ where: { userId: challenge.userId } });
      if (existing?.confirmedAt) return null;
      await tx.userMfa.upsert({
        where: { userId: challenge.userId },
        create: {
          userId: challenge.userId,
          secretEnc: challenge.pendingSecretEnc,
          confirmedAt: this.now(),
          lastUsedStep: step,
        },
        update: {
          secretEnc: challenge.pendingSecretEnc,
          confirmedAt: this.now(),
          lastUsedStep: step,
        },
      });
      return this.replaceRecoveryCodes(tx, challenge.userId);
    });
    if (!recoveryCodes) return { ok: false, challenge };
    await this.record(challenge.userId, {
      action: 'auth.mfa.enroll',
      target: { type: 'user', id: challenge.userId },
      detail: { at: 'sign_in' },
    });
    return { ok: true, challenge, used: 'totp', recoveryCodes };
  }
}
