import { createHmac, randomBytes } from 'node:crypto';
import { and, eq, isNull, lt, ne, newId, schema } from '@quotering/db';
import { badRequest, ruleViolation, unauthenticated } from '../errors';
import { decryptSecret, encryptSecret } from '../scheduling/calendar';
import { recordAudit } from './audit';
import { clock, type IdentityDeps, type RequestMeta } from './context';
import { verifyPassword } from './passwords';
import { generateToken, hashToken, ipPrefix } from './tokens';

const { mfaChallenges, mfaRecoveryCodes, users } = schema;

/** Encrypts authenticator secrets. Two-step sign-in is off on a server without one. */
export type MfaDeps = IdentityDeps & { secretsKey?: Buffer | null };

// ---- TOTP (RFC 6238) ----

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(text: string): Buffer {
  const clean = text.replace(/[\s=]/g, '').toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of clean) {
    const index = BASE32.indexOf(char);
    if (index === -1) throw new Error('Not base32');
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export const TOTP_PERIOD_SECONDS = 30;

/** The six-digit code for one 30-second step, HMAC-SHA1 as authenticator apps expect. */
export function totpCode(secret: Buffer, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = createHmac('sha1', secret).update(counter).digest();
  const offset = (digest[digest.length - 1] ?? 0) & 15;
  const binary = digest.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % 1_000_000).padStart(6, '0');
}

export const stepAt = (instant: Date): number =>
  Math.floor(instant.getTime() / 1000 / TOTP_PERIOD_SECONDS);

/**
 * The step a code belongs to, allowing one step either side for a clock that is slightly off.
 * Null when the code is wrong or its step was already used.
 */
export function matchTotp(
  secret: Buffer,
  code: string,
  now: Date,
  lastStep: number | null,
): number | null {
  const current = stepAt(now);
  for (const step of [current - 1, current, current + 1]) {
    if (lastStep !== null && step <= lastStep) continue;
    if (totpCode(secret, step) === code) return step;
  }
  return null;
}

// ---- Turning it on and off ----

const requireKey = (deps: MfaDeps): Buffer => {
  if (!deps.secretsKey) throw ruleViolation('Two-step sign-in is not set up on this server');
  return deps.secretsKey;
};

/** Starts setting up an authenticator app. Nothing changes for sign-in until a code confirms it. */
export async function startMfaSetup(
  deps: MfaDeps,
  user: { id: string; email: string },
): Promise<{ secret: string; otpauthUrl: string }> {
  const key = requireKey(deps);
  const [row] = await deps.db.select().from(users).where(eq(users.id, user.id));
  if (!row) throw unauthenticated();
  if (row.totpEnabledAt) throw ruleViolation('Two-step sign-in is already on');
  const secret = base32Encode(randomBytes(20));
  await deps.db
    .update(users)
    .set({ totpPendingSecret: encryptSecret(key, secret), updatedAt: clock(deps) })
    .where(eq(users.id, user.id));
  const label = encodeURIComponent(`QuoteRing:${user.email}`);
  return {
    secret,
    otpauthUrl: `otpauth://totp/${label}?secret=${secret}&issuer=QuoteRing&algorithm=SHA1&digits=6&period=${TOTP_PERIOD_SECONDS}`,
  };
}

const RECOVERY_CODES = 10;
const recoveryCode = (): string => {
  const text = base32Encode(randomBytes(5)).toLowerCase();
  return `${text.slice(0, 4)}-${text.slice(4, 8)}`;
};

/** Confirms the app with its first code and turns two-step sign-in on. Returns recovery codes, once. */
export async function enableMfa(
  deps: MfaDeps,
  user: { id: string },
  code: string,
  /** The session doing this. Every other session of the person is ended. */
  currentSessionId?: string,
): Promise<{ recoveryCodes: string[] }> {
  const key = requireKey(deps);
  const now = clock(deps);
  return deps.db.transaction(async (tx) => {
    const [row] = await tx.select().from(users).where(eq(users.id, user.id)).for('update');
    if (!row) throw unauthenticated();
    if (row.totpEnabledAt) throw ruleViolation('Two-step sign-in is already on');
    if (!row.totpPendingSecret) throw ruleViolation('Start setting up the app first');
    const secret = decryptSecret(key, row.totpPendingSecret);
    const step = matchTotp(base32Decode(secret), code, now, null);
    if (step === null) throw badRequest('That code is not right. Check the time on your phone.');
    await tx
      .update(users)
      .set({
        totpSecret: row.totpPendingSecret,
        totpPendingSecret: null,
        totpEnabledAt: now,
        totpLastStep: step,
        updatedAt: now,
      })
      .where(eq(users.id, user.id));
    await tx.delete(mfaRecoveryCodes).where(eq(mfaRecoveryCodes.userId, user.id));
    const codes = Array.from({ length: RECOVERY_CODES }, recoveryCode);
    await tx.insert(mfaRecoveryCodes).values(
      codes.map((value) => ({
        id: newId(),
        userId: user.id,
        codeHash: hashToken(value),
        createdAt: now,
      })),
    );
    // Someone turning this on may be doing so because another device is signed in as them. A
    // session opened with the password alone must not outlive the second step.
    await tx
      .delete(schema.sessions)
      .where(
        currentSessionId
          ? and(eq(schema.sessions.userId, user.id), ne(schema.sessions.id, currentSessionId))
          : eq(schema.sessions.userId, user.id),
      );
    await recordAudit(tx, { actorUserId: user.id, action: 'auth.mfa_enabled' });
    return { recoveryCodes: codes };
  });
}

type Tx = Parameters<Parameters<IdentityDeps['db']['transaction']>[0]>[0];

/** Accepts a code from the app or an unused recovery code, and spends it. */
async function spendCode(
  deps: MfaDeps,
  tx: Tx,
  row: typeof users.$inferSelect,
  code: string,
  now: Date,
): Promise<'app' | 'recovery' | null> {
  if (/^\d{6}$/.test(code)) {
    if (!row.totpSecret || !deps.secretsKey) return null;
    const step = matchTotp(
      base32Decode(decryptSecret(deps.secretsKey, row.totpSecret)),
      code,
      now,
      row.totpLastStep,
    );
    if (step === null) return null;
    await tx.update(users).set({ totpLastStep: step }).where(eq(users.id, row.id));
    return 'app';
  }
  const used = await tx
    .update(mfaRecoveryCodes)
    .set({ usedAt: now })
    .where(
      and(
        eq(mfaRecoveryCodes.userId, row.id),
        eq(mfaRecoveryCodes.codeHash, hashToken(code)),
        isNull(mfaRecoveryCodes.usedAt),
      ),
    )
    .returning({ id: mfaRecoveryCodes.id });
  return used.length > 0 ? 'recovery' : null;
}

/** Forgets the app, its recovery codes and any sign-in waiting for a code. */
export async function clearMfa(tx: Tx, userId: string, now: Date): Promise<void> {
  await tx
    .update(users)
    .set({
      totpSecret: null,
      totpPendingSecret: null,
      totpEnabledAt: null,
      totpLastStep: null,
      mfaFailures: 0,
      mfaLockedUntil: null,
      updatedAt: now,
    })
    .where(eq(users.id, userId));
  await tx.delete(mfaRecoveryCodes).where(eq(mfaRecoveryCodes.userId, userId));
  await tx.delete(mfaChallenges).where(eq(mfaChallenges.userId, userId));
}

/** Turns two-step sign-in off. Needs the password and a current code. */
export async function disableMfa(
  deps: MfaDeps,
  user: { id: string },
  input: { password: string; code: string },
): Promise<void> {
  const now = clock(deps);
  await deps.db.transaction(async (tx) => {
    const [row] = await tx.select().from(users).where(eq(users.id, user.id)).for('update');
    if (!row?.totpEnabledAt) throw ruleViolation('Two-step sign-in is not on');
    const passwordOk = await verifyPassword(row.passwordHash, input.password);
    const codeOk = passwordOk ? await spendCode(deps, tx, row, input.code, now) : null;
    if (!passwordOk || !codeOk) throw badRequest('The password or the code is not right');
    await clearMfa(tx, user.id, now);
    await recordAudit(tx, { actorUserId: user.id, action: 'auth.mfa_disabled' });
  });
}

// ---- The second step of signing in ----

const CHALLENGE_MS = 5 * 60_000;
const CHALLENGE_TRIES = 5;
/** Wrong codes in a row, across challenges, before the second step is locked for a while. */
export const MFA_USER_TRIES = 10;
export const MFA_LOCK_MS = 15 * 60_000;

export async function createMfaChallenge(tx: Tx, userId: string, now: Date): Promise<string> {
  // Older challenges of the same person stop working.
  await tx.delete(mfaChallenges).where(eq(mfaChallenges.userId, userId));
  const token = generateToken();
  await tx.insert(mfaChallenges).values({
    id: newId(),
    userId,
    tokenHash: hashToken(token),
    expiresAt: new Date(now.getTime() + CHALLENGE_MS),
    createdAt: now,
  });
  return token;
}

/**
 * Checks the code for a sign-in whose password was right. Five wrong codes end the challenge; a
 * new sign-in starts over from the password. Wrong codes are also counted per person across
 * challenges: after ten in a row no code is accepted for 15 minutes, so knowing the password does
 * not allow unlimited guessing.
 */
export async function verifyMfaChallenge(
  deps: MfaDeps,
  input: { challenge: string; code: string },
  meta: RequestMeta,
): Promise<{ userId: string; method: 'app' | 'recovery' }> {
  const now = clock(deps);
  const outcome = await deps.db.transaction(async (tx) => {
    await tx.delete(mfaChallenges).where(lt(mfaChallenges.expiresAt, now));
    const [challenge] = await tx
      .select()
      .from(mfaChallenges)
      .where(eq(mfaChallenges.tokenHash, hashToken(input.challenge)))
      .for('update');
    if (!challenge) return { error: 'expired' } as const;
    const [row] = await tx.select().from(users).where(eq(users.id, challenge.userId)).for('update');
    if (row?.status !== 'active' || !row.totpEnabledAt) {
      await tx.delete(mfaChallenges).where(eq(mfaChallenges.id, challenge.id));
      return { error: 'expired' } as const;
    }
    if (row.mfaLockedUntil && row.mfaLockedUntil > now) return { error: 'locked' } as const;
    const method = await spendCode(deps, tx, row, input.code, now);
    if (!method) {
      const attempts = challenge.attempts + 1;
      const failures = row.mfaFailures + 1;
      const locked = failures >= MFA_USER_TRIES;
      await tx
        .update(users)
        .set({
          mfaFailures: locked ? 0 : failures,
          mfaLockedUntil: locked ? new Date(now.getTime() + MFA_LOCK_MS) : row.mfaLockedUntil,
        })
        .where(eq(users.id, row.id));
      if (locked) {
        await tx.delete(mfaChallenges).where(eq(mfaChallenges.userId, row.id));
        await recordAudit(tx, {
          actorUserId: row.id,
          action: 'auth.mfa_locked',
          ipPrefix: ipPrefix(meta.ip),
          metadata: { minutes: MFA_LOCK_MS / 60_000 },
        });
        return { error: 'locked' } as const;
      }
      if (attempts >= CHALLENGE_TRIES) {
        await tx.delete(mfaChallenges).where(eq(mfaChallenges.id, challenge.id));
      } else {
        await tx.update(mfaChallenges).set({ attempts }).where(eq(mfaChallenges.id, challenge.id));
      }
      await recordAudit(tx, {
        actorUserId: row.id,
        action: 'auth.mfa_failed',
        ipPrefix: ipPrefix(meta.ip),
        metadata: { attempts },
      });
      return { error: 'wrong' } as const;
    }
    await tx.delete(mfaChallenges).where(eq(mfaChallenges.id, challenge.id));
    await tx
      .update(users)
      .set({ mfaFailures: 0, mfaLockedUntil: null })
      .where(eq(users.id, row.id));
    return { userId: row.id, method } as const;
  });
  if (outcome.error !== undefined) {
    throw unauthenticated(
      outcome.error === 'expired'
        ? 'This sign-in has expired. Enter your password again.'
        : outcome.error === 'locked'
          ? 'Too many wrong codes. Wait 15 minutes, then sign in again.'
          : 'That code is not right',
    );
  }
  return outcome;
}
