import { and, eq, isNull, gt, newId, schema, withTenant } from '@quotering/db';
import { ROLE_LABELS } from '@quotering/shared';
import type { z } from 'zod';
import type { accountEmailJob } from '../jobRegistry';
import { clock, RESET_PASSWORD_TTL_MS, VERIFY_EMAIL_TTL_MS, type IdentityDeps } from './context';
import { mailTemplates, type Mail, type Mailer } from './mailer';
import { generateToken, hashToken } from './tokens';

/**
 * Emails about accounts, sent by the worker so that a slow or broken mail server delays nobody and
 * a failed attempt is made again. A job holds ids only. The single-use link is made here, at the
 * moment of sending, so no working link is ever stored in the queue.
 */

const { authTokens, invitations, tenants, users } = schema;

export interface AccountMailDeps extends Pick<IdentityDeps, 'db' | 'now' | 'webOrigin'> {
  mailer: Mailer;
}

type AccountEmail = z.infer<typeof accountEmailJob.schema>;

async function issueEmailToken(
  deps: AccountMailDeps,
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

/** The invitation email, with a fresh link. Null when the invitation is no longer open. */
async function invitationMail(
  deps: AccountMailDeps,
  tenantId: string,
  invitationId: string,
): Promise<Mail | null> {
  const token = generateToken();
  return withTenant(deps.db, tenantId, async (tx) => {
    const [tenant] = await tx
      .select({ name: tenants.name, status: tenants.status })
      .from(tenants)
      .where(eq(tenants.id, tenantId));
    if (tenant?.status !== 'active') return null;
    const [row] = await tx
      .update(invitations)
      .set({ tokenHash: hashToken(token) })
      .where(
        and(
          eq(invitations.tenantId, tenantId),
          eq(invitations.id, invitationId),
          isNull(invitations.acceptedAt),
          isNull(invitations.revokedAt),
          gt(invitations.expiresAt, clock(deps)),
        ),
      )
      .returning({ email: invitations.email, role: invitations.role });
    if (!row) return null;
    const link = `${deps.webOrigin}/invite?token=${encodeURIComponent(token)}`;
    return mailTemplates.invitation(row.email, link, tenant.name, ROLE_LABELS[row.role]);
  });
}

async function compose(deps: AccountMailDeps, job: AccountEmail): Promise<Mail | null> {
  if (job.kind === 'invitation') {
    return job.tenantId ? invitationMail(deps, job.tenantId, job.id) : null;
  }
  const [user] = await deps.db.select().from(users).where(eq(users.id, job.id));
  if (user?.status !== 'active') return null;
  switch (job.kind) {
    case 'verify_email': {
      if (user.emailVerifiedAt) return null;
      const token = await issueEmailToken(deps, user.id, 'verify_email', VERIFY_EMAIL_TTL_MS);
      return mailTemplates.verifyEmail(
        user.email,
        `${deps.webOrigin}/verify-email?token=${encodeURIComponent(token)}`,
      );
    }
    case 'reset_password': {
      // Asked for long ago: by now the email would only worry someone.
      const age = clock(deps).getTime() - new Date(job.requestedAt).getTime();
      if (age > RESET_PASSWORD_TTL_MS) return null;
      const token = await issueEmailToken(deps, user.id, 'reset_password', RESET_PASSWORD_TTL_MS);
      return mailTemplates.resetPassword(
        user.email,
        `${deps.webOrigin}/reset-password?token=${encodeURIComponent(token)}`,
      );
    }
    case 'already_registered':
      return mailTemplates.alreadyRegistered(user.email, `${deps.webOrigin}/login`);
    case 'two_step_reset':
      return mailTemplates.twoStepReset(user.email, `${deps.webOrigin}/account`);
  }
}

/** Sends one account email. A mail server failure is thrown, so the queue tries again. */
export async function sendAccountEmail(
  deps: AccountMailDeps,
  job: AccountEmail,
): Promise<'sent' | 'skipped'> {
  const mail = await compose(deps, job);
  if (!mail) return 'skipped';
  await deps.mailer.send(mail);
  return 'sent';
}
