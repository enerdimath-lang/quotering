import { and, eq, gt, isNull, lt, ne, newId, schema, sql, withUser } from '@quotering/db';
import type { MeResponse, RegisterRequest, SessionSummary } from '@quotering/shared';
import { entitledFeatures, featureOverridesSchema } from '@quotering/shared';
import { AppError, badRequest, conflict, unauthenticated } from '../errors';
import { recordAudit } from './audit';
import { createMfaChallenge, verifyMfaChallenge, type MfaDeps } from './mfa';
import {
  clock,
  RESET_PASSWORD_TTL_MS,
  sendMailSafely,
  SESSION_ABSOLUTE_MS,
  SESSION_IDLE_MS,
  SESSION_TOUCH_INTERVAL_MS,
  VERIFY_EMAIL_TTL_MS,
  type IdentityDeps,
  type RequestMeta,
} from './context';
import { mailTemplates } from './mailer';
import { burnPasswordCheck, hashPassword, passwordProblem, verifyPassword } from './passwords';
import { generateToken, hashToken, ipPrefix } from './tokens';

const { users, sessions, authTokens, tenants, memberships } = schema;

export interface AuthenticatedUser {
  id: string;
  email: string;
  name: string;
  emailVerified: boolean;
  isPlatformAdmin: boolean;
  mfaEnabled: boolean;
}

export interface ResolvedSession {
  sessionId: string;
  user: AuthenticatedUser;
}

export interface NewSession {
  /** The cookie value. Shown to the browser once; only its hash is stored. */
  token: string;
  sessionId: string;
  expiresAt: Date;
}

type UserRow = typeof users.$inferSelect;

const toUser = (row: UserRow): AuthenticatedUser => ({
  id: row.id,
  email: row.email,
  name: row.name,
  emailVerified: row.emailVerifiedAt !== null,
  isPlatformAdmin: row.isPlatformAdmin,
  mfaEnabled: row.totpEnabledAt !== null,
});

function assertPassword(password: string, email?: string): void {
  const problem = passwordProblem(password, email ? { email } : {});
  if (problem) {
    throw new AppError('validation_failed', 'Choose a stronger password', [
      { path: 'body/password', message: problem },
    ]);
  }
}

export function slugify(name: string): string {
  const base = name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return base.length >= 3 ? base : `business-${base}`.replace(/-$/, '');
}

async function insertSession(
  tx: Parameters<Parameters<IdentityDeps['db']['transaction']>[0]>[0],
  userId: string,
  meta: RequestMeta,
  now: Date,
): Promise<NewSession> {
  const token = generateToken();
  const sessionId = newId();
  const expiresAt = new Date(now.getTime() + SESSION_IDLE_MS);
  await tx.insert(sessions).values({
    id: sessionId,
    userId,
    tokenHash: hashToken(token),
    createdAt: now,
    lastUsedAt: now,
    expiresAt,
    absoluteExpiresAt: new Date(now.getTime() + SESSION_ABSOLUTE_MS),
    userAgent: meta.userAgent?.slice(0, 300) ?? null,
    ipPrefix: ipPrefix(meta.ip),
  });
  return { token, sessionId, expiresAt };
}

async function issueEmailToken(
  deps: IdentityDeps,
  userId: string,
  purpose: 'verify_email' | 'reset_password',
  ttlMs: number,
): Promise<string> {
  const token = generateToken();
  const now = clock(deps);
  await deps.db.transaction(async (tx) => {
    // A new link replaces older unused ones for the same purpose.
    await tx
      .update(authTokens)
      .set({ usedAt: now })
      .where(
        and(
          eq(authTokens.userId, userId),
          eq(authTokens.purpose, purpose),
          isNull(authTokens.usedAt),
        ),
      );
    await tx.insert(authTokens).values({
      id: newId(),
      userId,
      purpose,
      tokenHash: hashToken(token),
      expiresAt: new Date(now.getTime() + ttlMs),
    });
  });
  return token;
}

/** Marks a token used and returns its user, or null when it is unknown, expired or already used. */
async function consumeEmailToken(
  tx: Parameters<Parameters<IdentityDeps['db']['transaction']>[0]>[0],
  token: string,
  purpose: 'verify_email' | 'reset_password',
  now: Date,
): Promise<string | null> {
  const [row] = await tx
    .update(authTokens)
    .set({ usedAt: now })
    .where(
      and(
        eq(authTokens.tokenHash, hashToken(token)),
        eq(authTokens.purpose, purpose),
        isNull(authTokens.usedAt),
        gt(authTokens.expiresAt, now),
      ),
    )
    .returning({ userId: authTokens.userId });
  return row?.userId ?? null;
}

async function sendVerification(
  deps: IdentityDeps,
  user: { id: string; email: string },
): Promise<void> {
  const token = await issueEmailToken(deps, user.id, 'verify_email', VERIFY_EMAIL_TTL_MS);
  const link = `${deps.webOrigin}/verify-email?token=${encodeURIComponent(token)}`;
  await sendMailSafely(deps, () => deps.mailer.send(mailTemplates.verifyEmail(user.email, link)));
}

/**
 * Creates a user, their business and an owner membership in one transaction, and signs them in.
 *
 * An existing address is reported as a conflict. That reveals the address is registered, which is
 * accepted here because the route is tightly rate limited and the alternative (a silent success)
 * would leave a legitimate user stuck. Sign-in and password reset never reveal it.
 */
export async function register(
  deps: IdentityDeps,
  input: RegisterRequest,
  meta: RequestMeta,
): Promise<{ session: NewSession; userId: string; tenantId: string }> {
  assertPassword(input.password, input.email);
  const passwordHash = await hashPassword(input.password);
  const now = clock(deps);
  const userId = newId();
  const tenantId = newId();

  const existing = await deps.db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, input.email));
  if (existing.length > 0) {
    await sendMailSafely(deps, () =>
      deps.mailer.send(mailTemplates.alreadyRegistered(input.email, `${deps.webOrigin}/login`)),
    );
    throw conflict('An account with this email already exists. Sign in instead.');
  }

  const baseSlug = slugify(input.businessName);
  let session: NewSession | undefined;
  for (let attempt = 0; attempt < 5 && !session; attempt += 1) {
    const slug =
      attempt === 0
        ? baseSlug
        : `${baseSlug}-${generateToken()
            .slice(0, 5)
            .toLowerCase()
            .replace(/[^a-z0-9]/g, 'x')}`;
    try {
      session = await deps.db.transaction(async (tx) => {
        await tx.execute(sql`select set_config('app.tenant_id', ${tenantId}, true)`);
        await tx
          .insert(users)
          .values({ id: userId, email: input.email, name: input.name, passwordHash });
        await tx.insert(tenants).values({ id: tenantId, name: input.businessName, slug });
        await tx.insert(memberships).values({ id: newId(), tenantId, userId, role: 'owner' });
        await recordAudit(tx, {
          tenantId,
          actorUserId: userId,
          action: 'tenant.created',
          targetType: 'tenant',
          targetId: tenantId,
          ipPrefix: ipPrefix(meta.ip),
        });
        return insertSession(tx, userId, meta, now);
      });
    } catch (error) {
      const constraint = uniqueViolation(error);
      if (constraint === 'tenants_slug_unique') continue;
      if (constraint === 'users_email_unique') {
        throw conflict('An account with this email already exists. Sign in instead.');
      }
      throw error;
    }
  }
  if (!session) throw new Error('Could not allocate a unique slug');

  await sendVerification(deps, { id: userId, email: input.email });
  return { session, userId, tenantId };
}

/** Name of the violated unique constraint, if `error` is a PostgreSQL unique violation. */
export function uniqueViolation(error: unknown): string | null {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
    const candidate = current as { code?: unknown; constraint?: unknown; cause?: unknown };
    if (candidate.code === '23505') {
      return typeof candidate.constraint === 'string' ? candidate.constraint : 'unknown';
    }
    current = candidate.cause;
  }
  return null;
}

const BAD_CREDENTIALS = 'Email or password is incorrect';

/**
 * Checks credentials and opens a session. Every failure looks the same to the caller and takes
 * about the same time, whether the email is unknown, the password is wrong or the account is
 * disabled.
 */
export async function login(
  deps: IdentityDeps,
  input: { email: string; password: string },
  meta: RequestMeta,
): Promise<
  { session: NewSession; user: AuthenticatedUser; challenge?: undefined } | { challenge: string }
> {
  const [user] = await deps.db.select().from(users).where(eq(users.email, input.email));
  let ok = false;
  if (user) {
    ok = await verifyPassword(user.passwordHash, input.password);
  } else {
    await burnPasswordCheck(input.password);
  }

  if (!user || !ok || user.status !== 'active') {
    await deps.db.transaction((tx) =>
      recordAudit(tx, {
        actorUserId: user?.id ?? null,
        action: 'auth.login_failed',
        metadata: { reason: !user ? 'unknown_email' : !ok ? 'wrong_password' : 'account_disabled' },
        ipPrefix: ipPrefix(meta.ip),
      }),
    );
    throw unauthenticated(BAD_CREDENTIALS);
  }

  const now = clock(deps);
  // The password was right. With an authenticator app, a code is still needed before a session.
  if (user.totpEnabledAt) {
    const challenge = await deps.db.transaction((tx) => createMfaChallenge(tx, user.id, now));
    return { challenge };
  }
  const session = await deps.db.transaction(async (tx) => {
    await recordAudit(tx, {
      actorUserId: user.id,
      action: 'auth.login',
      ipPrefix: ipPrefix(meta.ip),
    });
    return insertSession(tx, user.id, meta, now);
  });
  return { session, user: toUser(user) };
}

/** Finishes a sign-in that needed a code, and starts the session. */
export async function completeMfaLogin(
  deps: MfaDeps,
  input: { challenge: string; code: string },
  meta: RequestMeta,
): Promise<{ session: NewSession; user: AuthenticatedUser }> {
  const { userId, method } = await verifyMfaChallenge(deps, input, meta);
  const now = clock(deps);
  return deps.db.transaction(async (tx) => {
    const [user] = await tx.select().from(users).where(eq(users.id, userId));
    if (!user) throw unauthenticated(BAD_CREDENTIALS);
    await recordAudit(tx, {
      actorUserId: user.id,
      action: 'auth.login',
      ipPrefix: ipPrefix(meta.ip),
      metadata: { mfa: method },
    });
    return { session: await insertSession(tx, user.id, meta, now), user: toUser(user) };
  });
}

/**
 * Finds the session for a cookie value. Returns null for unknown, expired or revoked sessions and
 * for disabled users. Extends the idle expiry, at most once per touch interval.
 */
export async function resolveSession(
  deps: IdentityDeps,
  token: string,
): Promise<ResolvedSession | null> {
  if (token.length < 20 || token.length > 200) return null;
  const now = clock(deps);
  const [row] = await deps.db
    .select({ session: sessions, user: users })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(eq(sessions.tokenHash, hashToken(token)));
  if (!row) return null;
  const { session, user } = row;
  if (session.expiresAt <= now || session.absoluteExpiresAt <= now || user.status !== 'active') {
    return null;
  }
  if (now.getTime() - session.lastUsedAt.getTime() > SESSION_TOUCH_INTERVAL_MS) {
    const idle = new Date(now.getTime() + SESSION_IDLE_MS);
    await deps.db
      .update(sessions)
      .set({
        lastUsedAt: now,
        expiresAt: idle < session.absoluteExpiresAt ? idle : session.absoluteExpiresAt,
      })
      .where(eq(sessions.id, session.id));
  }
  return { sessionId: session.id, user: toUser(user) };
}

export async function logout(deps: IdentityDeps, sessionId: string, userId: string): Promise<void> {
  await deps.db.transaction(async (tx) => {
    await tx.delete(sessions).where(and(eq(sessions.id, sessionId), eq(sessions.userId, userId)));
    await recordAudit(tx, { actorUserId: userId, action: 'auth.logout' });
  });
}

/** The signed-in user and the businesses they can open. */
export async function getMe(deps: IdentityDeps, user: AuthenticatedUser): Promise<MeResponse> {
  const rows = await withUser(deps.db, user.id, (tx) =>
    tx
      .select({
        tenantId: tenants.id,
        tenantName: tenants.name,
        tenantSlug: tenants.slug,
        tenantStatus: tenants.status,
        role: memberships.role,
        plan: tenants.plan,
        overrides: tenants.featureOverrides,
      })
      .from(memberships)
      .innerJoin(tenants, eq(tenants.id, memberships.tenantId))
      .where(and(eq(memberships.userId, user.id), eq(memberships.status, 'active')))
      .orderBy(tenants.name),
  );
  return {
    user,
    memberships: rows.map(({ plan, overrides, ...row }) => ({
      ...row,
      tenantStatus: row.tenantStatus as 'active' | 'suspended',
      features: entitledFeatures(plan, featureOverridesSchema.safeParse(overrides).data ?? {}),
    })),
  };
}

export async function listSessions(
  deps: IdentityDeps,
  userId: string,
  currentSessionId: string,
): Promise<SessionSummary[]> {
  const now = clock(deps);
  const rows = await deps.db
    .select()
    .from(sessions)
    .where(and(eq(sessions.userId, userId), gt(sessions.expiresAt, now)))
    .orderBy(sql`${sessions.lastUsedAt} desc`);
  return rows.map((row) => ({
    id: row.id,
    current: row.id === currentSessionId,
    createdAt: row.createdAt.toISOString(),
    lastUsedAt: row.lastUsedAt.toISOString(),
    userAgent: row.userAgent,
  }));
}

/** Revokes one of the caller's own sessions. Another user's session id is simply not found. */
export async function revokeSession(
  deps: IdentityDeps,
  userId: string,
  sessionId: string,
): Promise<boolean> {
  return deps.db.transaction(async (tx) => {
    const deleted = await tx
      .delete(sessions)
      .where(and(eq(sessions.id, sessionId), eq(sessions.userId, userId)))
      .returning({ id: sessions.id });
    if (deleted.length === 0) return false;
    await recordAudit(tx, {
      actorUserId: userId,
      action: 'auth.session_revoked',
      targetType: 'session',
      targetId: sessionId,
    });
    return true;
  });
}

/** Always succeeds from the caller's point of view, so it cannot be used to test which emails exist. */
export async function requestPasswordReset(deps: IdentityDeps, email: string): Promise<void> {
  const [user] = await deps.db.select().from(users).where(eq(users.email, email));
  if (!user || user.status !== 'active') return;
  const token = await issueEmailToken(deps, user.id, 'reset_password', RESET_PASSWORD_TTL_MS);
  const link = `${deps.webOrigin}/reset-password?token=${encodeURIComponent(token)}`;
  await sendMailSafely(deps, () => deps.mailer.send(mailTemplates.resetPassword(user.email, link)));
}

/** Sets a new password from an emailed link and signs the user out everywhere. */
export async function resetPassword(
  deps: IdentityDeps,
  input: { token: string; password: string },
  meta: RequestMeta,
): Promise<void> {
  const now = clock(deps);
  // Hash before the transaction: it is slow, and the token must be consumed atomically.
  const passwordHash = await hashPassword(input.password);
  await deps.db.transaction(async (tx) => {
    const userId = await consumeEmailToken(tx, input.token, 'reset_password', now);
    if (!userId)
      throw badRequest('This reset link is not valid or has expired. Request a new one.');
    const [user] = await tx.select().from(users).where(eq(users.id, userId));
    if (!user) throw badRequest('This reset link is not valid or has expired. Request a new one.');
    assertPassword(input.password, user.email);
    await tx
      .update(users)
      // Completing a reset proves control of the mailbox.
      .set({ passwordHash, updatedAt: now, emailVerifiedAt: user.emailVerifiedAt ?? now })
      .where(eq(users.id, userId));
    await tx.delete(sessions).where(eq(sessions.userId, userId));
    await recordAudit(tx, {
      actorUserId: userId,
      action: 'auth.password_reset',
      ipPrefix: ipPrefix(meta.ip),
    });
  });
}

/** Changes the password of a signed-in user and revokes every other session. */
export async function changePassword(
  deps: IdentityDeps,
  session: ResolvedSession,
  input: { currentPassword: string; newPassword: string },
): Promise<void> {
  const [user] = await deps.db.select().from(users).where(eq(users.id, session.user.id));
  if (!user || !(await verifyPassword(user.passwordHash, input.currentPassword))) {
    throw new AppError('validation_failed', 'Your current password is incorrect', [
      { path: 'body/currentPassword', message: 'Your current password is incorrect' },
    ]);
  }
  assertPassword(input.newPassword, user.email);
  const passwordHash = await hashPassword(input.newPassword);
  const now = clock(deps);
  await deps.db.transaction(async (tx) => {
    await tx.update(users).set({ passwordHash, updatedAt: now }).where(eq(users.id, user.id));
    await tx
      .delete(sessions)
      .where(and(eq(sessions.userId, user.id), ne(sessions.id, session.sessionId)));
    await recordAudit(tx, { actorUserId: user.id, action: 'auth.password_changed' });
  });
}

export async function verifyEmail(deps: IdentityDeps, token: string): Promise<void> {
  const now = clock(deps);
  await deps.db.transaction(async (tx) => {
    const userId = await consumeEmailToken(tx, token, 'verify_email', now);
    if (!userId) {
      throw badRequest('This confirmation link is not valid or has expired. Request a new one.');
    }
    await tx
      .update(users)
      .set({ emailVerifiedAt: now, updatedAt: now })
      .where(and(eq(users.id, userId), isNull(users.emailVerifiedAt)));
    await recordAudit(tx, { actorUserId: userId, action: 'auth.email_verified' });
  });
}

export async function resendVerification(
  deps: IdentityDeps,
  user: AuthenticatedUser,
): Promise<void> {
  if (user.emailVerified) return;
  await sendVerification(deps, user);
}

/** Housekeeping: removes expired sessions and spent tokens. Run on a schedule by the worker. */
export async function purgeExpiredAuthRecords(
  deps: Pick<IdentityDeps, 'db' | 'now'>,
): Promise<{ sessions: number; tokens: number }> {
  const now = clock(deps);
  const removedSessions = await deps.db
    .delete(sessions)
    .where(sql`${sessions.expiresAt} <= ${now} or ${sessions.absoluteExpiresAt} <= ${now}`)
    .returning({ id: sessions.id });
  const removedTokens = await deps.db
    .delete(authTokens)
    .where(lt(authTokens.expiresAt, new Date(now.getTime() - 24 * 60 * 60 * 1000)))
    .returning({ id: authTokens.id });
  return { sessions: removedSessions.length, tokens: removedTokens.length };
}
