import {
  and,
  desc,
  eq,
  gt,
  isNull,
  newId,
  or,
  schema,
  sql,
  withScope,
  withTenant,
  withUser,
  type Tx,
} from '@quotering/db';
import {
  decodeCursor,
  encodeCursor,
  manageableRoles,
  roleHasPermission,
  type AuditEvent,
  type Invitation,
  type InvitationPreview,
  type Member,
  type Permission,
  type Tenant,
  type TenantRole,
} from '@quotering/shared';
import { z } from 'zod';
import {
  AppError,
  badRequest,
  conflict,
  forbidden,
  foreignKeyViolation,
  notFound,
  ruleViolation,
  unauthenticated,
} from '../errors';
import { recordAudit } from './audit';
import { readEntitlements, seatsInUse } from './plans';
import { uniqueViolation, type AuthenticatedUser, type NewSession } from './auth';
import {
  clock,
  INVITATION_TTL_MS,
  queueAccountEmail,
  SESSION_ABSOLUTE_MS,
  SESSION_IDLE_MS,
  type IdentityDeps,
  type RequestMeta,
} from './context';
import { hashPassword, passwordProblem } from './passwords';
import { generateToken, hashToken, ipPrefix } from './tokens';

const { users, tenants, memberships, invitations, auditEvents, sessions } = schema;

/** A user acting inside one business. Built only by `resolveTenantAccess`. */
export interface TenantActor {
  tenantId: string;
  tenantName: string;
  userId: string;
  membershipId: string;
  role: TenantRole;
}

/**
 * Resolves what a user may do in a business from their membership, looked up on the server.
 *
 * A business the user does not belong to is reported as not found, exactly like one that does not
 * exist, so tenant ids cannot be probed.
 */
export async function resolveTenantAccess(
  deps: IdentityDeps,
  user: AuthenticatedUser,
  tenantId: string,
): Promise<TenantActor> {
  const [row] = await withUser(deps.db, user.id, (tx) =>
    tx
      .select({
        membershipId: memberships.id,
        role: memberships.role,
        membershipStatus: memberships.status,
        tenantName: tenants.name,
        tenantStatus: tenants.status,
      })
      .from(memberships)
      .innerJoin(tenants, eq(tenants.id, memberships.tenantId))
      .where(and(eq(memberships.userId, user.id), eq(memberships.tenantId, tenantId))),
  );
  if (!row || row.membershipStatus !== 'active') throw notFound('Business');
  if (row.tenantStatus !== 'active') {
    throw forbidden('This business account is suspended. Contact support.');
  }
  return {
    tenantId,
    tenantName: row.tenantName,
    userId: user.id,
    membershipId: row.membershipId,
    role: row.role,
  };
}

export function assertPermission(actor: TenantActor, permission: Permission): void {
  if (!roleHasPermission(actor.role, permission)) throw forbidden();
}

const toTenant = (row: typeof tenants.$inferSelect): Tenant => ({
  id: row.id,
  name: row.name,
  slug: row.slug,
  status: row.status as Tenant['status'],
  createdAt: row.createdAt.toISOString(),
});

export async function getTenant(deps: IdentityDeps, actor: TenantActor): Promise<Tenant> {
  const [row] = await withTenant(deps.db, actor.tenantId, (tx) =>
    tx.select().from(tenants).where(eq(tenants.id, actor.tenantId)),
  );
  if (!row) throw notFound('Business');
  return toTenant(row);
}

export async function updateTenant(
  deps: IdentityDeps,
  actor: TenantActor,
  input: { name: string },
): Promise<Tenant> {
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    const [row] = await tx
      .update(tenants)
      .set({ name: input.name, updatedAt: clock(deps) })
      .where(eq(tenants.id, actor.tenantId))
      .returning();
    if (!row) throw notFound('Business');
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'tenant.updated',
      targetType: 'tenant',
      targetId: actor.tenantId,
      metadata: { fields: ['name'] },
    });
    return toTenant(row);
  });
}

// ---- Members ----

async function selectMembers(tx: Tx, tenantId: string, membershipId?: string) {
  return tx
    .select({
      id: memberships.id,
      userId: memberships.userId,
      name: users.name,
      email: users.email,
      role: memberships.role,
      status: memberships.status,
      joinedAt: memberships.createdAt,
    })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .where(
      membershipId
        ? and(eq(memberships.tenantId, tenantId), eq(memberships.id, membershipId))
        : eq(memberships.tenantId, tenantId),
    )
    .orderBy(users.name);
}

type MemberRow = Awaited<ReturnType<typeof selectMembers>>[number];
const toMember = (row: MemberRow): Member => ({
  ...row,
  status: row.status as Member['status'],
  joinedAt: row.joinedAt.toISOString(),
});

export async function listMembers(deps: IdentityDeps, actor: TenantActor): Promise<Member[]> {
  const rows = await withTenant(deps.db, actor.tenantId, (tx) => selectMembers(tx, actor.tenantId));
  return rows.map(toMember);
}

/**
 * Rules that protect a business from locking itself out or being taken over from inside:
 *  - nobody changes their own role or status
 *  - only an owner can create, change or remove an owner
 */
function assertCanManage(actor: TenantActor, target: MemberRow, newRole?: TenantRole): void {
  if (target.userId === actor.userId) {
    throw new AppError('rule_violation', 'You cannot change your own role or access');
  }
  const allowed = manageableRoles(actor.role);
  if (!allowed.includes(target.role)) {
    throw forbidden('Only an owner can change another owner');
  }
  if (newRole && !allowed.includes(newRole)) {
    throw forbidden('Only an owner can grant the owner role');
  }
}

/**
 * Refuses when the plan's people are all used, counting open invitations. Taken under a lock, so two
 * requests at once cannot pass the limit together.
 */
async function assertSeatAvailable(tx: Tx, tenantId: string, now: Date): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`seats:${tenantId}`}, 0))`);
  const { limits } = await readEntitlements(tx, tenantId);
  if ((await seatsInUse(tx, tenantId, now)) >= limits.members) {
    throw ruleViolation(
      `This plan allows ${limits.members} people, counting open invitations. Remove someone or revoke an invitation first.`,
    );
  }
}

export async function updateMember(
  deps: IdentityDeps,
  actor: TenantActor,
  membershipId: string,
  input: { role?: TenantRole | undefined; status?: 'active' | 'disabled' | undefined },
): Promise<Member> {
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    const [target] = await selectMembers(tx, actor.tenantId, membershipId);
    if (!target) throw notFound('Team member');
    assertCanManage(actor, target, input.role);
    // Turning someone back on takes a seat, like an invitation does.
    if (input.status === 'active' && target.status !== 'active') {
      await assertSeatAvailable(tx, actor.tenantId, clock(deps));
    }

    await tx
      .update(memberships)
      .set({
        ...(input.role ? { role: input.role } : {}),
        ...(input.status ? { status: input.status } : {}),
        updatedAt: clock(deps),
      })
      .where(and(eq(memberships.tenantId, actor.tenantId), eq(memberships.id, membershipId)));

    if (input.role && input.role !== target.role) {
      await recordAudit(tx, {
        tenantId: actor.tenantId,
        actorUserId: actor.userId,
        action: 'member.role_changed',
        targetType: 'membership',
        targetId: membershipId,
        metadata: { from: target.role, to: input.role, userId: target.userId },
      });
    }
    if (input.status && input.status !== target.status) {
      await recordAudit(tx, {
        tenantId: actor.tenantId,
        actorUserId: actor.userId,
        action: input.status === 'disabled' ? 'member.disabled' : 'member.enabled',
        targetType: 'membership',
        targetId: membershipId,
        metadata: { userId: target.userId },
      });
    }
    const [updated] = await selectMembers(tx, actor.tenantId, membershipId);
    if (!updated) throw notFound('Team member');
    return toMember(updated);
  });
}

/**
 * Removes a person from the business. Leads and conversations assigned to them become unassigned.
 * Someone with visits or sent messages stays in the records: their access is switched off instead.
 */
export async function removeMember(
  deps: IdentityDeps,
  actor: TenantActor,
  membershipId: string,
): Promise<void> {
  const { tenantId } = actor;
  const { leads, conversations } = schema;
  const work = withTenant(deps.db, tenantId, async (tx) => {
    const [target] = await selectMembers(tx, tenantId, membershipId);
    if (!target) throw notFound('Team member');
    assertCanManage(actor, target);
    await tx
      .update(leads)
      .set({ assignedMembershipId: null })
      .where(and(eq(leads.tenantId, tenantId), eq(leads.assignedMembershipId, membershipId)));
    await tx
      .update(conversations)
      .set({ assignedMembershipId: null })
      .where(
        and(
          eq(conversations.tenantId, tenantId),
          eq(conversations.assignedMembershipId, membershipId),
        ),
      );
    await tx
      .delete(memberships)
      .where(and(eq(memberships.tenantId, actor.tenantId), eq(memberships.id, membershipId)));
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'member.removed',
      targetType: 'membership',
      targetId: membershipId,
      metadata: { userId: target.userId, role: target.role },
    });
  });
  try {
    await work;
  } catch (error) {
    if (!foreignKeyViolation(error)) throw error;
    throw ruleViolation(
      'This person has visits or messages in your records and cannot be removed. Turn off their access instead: they can no longer sign in, and the records keep their name.',
    );
  }
}

// ---- Invitations ----

const toInvitation = (row: typeof invitations.$inferSelect): Invitation => ({
  id: row.id,
  email: row.email,
  role: row.role,
  expiresAt: row.expiresAt.toISOString(),
  createdAt: row.createdAt.toISOString(),
});

const openInvitation = (now: Date) =>
  and(
    isNull(invitations.acceptedAt),
    isNull(invitations.revokedAt),
    gt(invitations.expiresAt, now),
  );

export async function listInvitations(
  deps: IdentityDeps,
  actor: TenantActor,
): Promise<Invitation[]> {
  const rows = await withTenant(deps.db, actor.tenantId, (tx) =>
    tx
      .select()
      .from(invitations)
      .where(and(eq(invitations.tenantId, actor.tenantId), openInvitation(clock(deps))))
      .orderBy(desc(invitations.createdAt)),
  );
  return rows.map(toInvitation);
}

/**
 * Refuses until the person has shown the email address is theirs. Otherwise anybody could open an
 * account in someone else's name and write to strangers from it.
 */
export async function assertEmailConfirmed(
  tx: Tx,
  actor: Pick<TenantActor, 'userId'>,
  action: string,
): Promise<void> {
  const [user] = await tx
    .select({ verifiedAt: users.emailVerifiedAt })
    .from(users)
    .where(eq(users.id, actor.userId));
  if (!user?.verifiedAt) {
    throw ruleViolation(
      `Confirm your email address before you ${action}. The link was emailed to you, and the overview page can send another.`,
    );
  }
}

export async function createInvitation(
  deps: IdentityDeps,
  actor: TenantActor,
  input: { email: string; role: TenantRole },
): Promise<Invitation> {
  if (!manageableRoles(actor.role).includes(input.role)) {
    throw forbidden('Only an owner can invite another owner');
  }
  const now = clock(deps);
  const invitation = await withTenant(deps.db, actor.tenantId, async (tx) => {
    await assertEmailConfirmed(tx, actor, 'invite people');
    const existingMember = await tx
      .select({ id: memberships.id })
      .from(memberships)
      .innerJoin(users, eq(users.id, memberships.userId))
      .where(and(eq(memberships.tenantId, actor.tenantId), eq(users.email, input.email)));
    if (existingMember.length > 0) throw conflict('This person is already on the team');

    // An expired invitation no longer counts; close it so a fresh one can be issued.
    await tx
      .update(invitations)
      .set({ revokedAt: now })
      .where(
        and(
          eq(invitations.tenantId, actor.tenantId),
          eq(invitations.email, input.email),
          isNull(invitations.acceptedAt),
          isNull(invitations.revokedAt),
          sql`${invitations.expiresAt} <= ${now}`,
        ),
      );

    await assertSeatAvailable(tx, actor.tenantId, now);

    try {
      // A savepoint, so a duplicate does not abort the surrounding transaction.
      const [row] = await tx.transaction((inner) =>
        inner
          .insert(invitations)
          .values({
            id: newId(),
            tenantId: actor.tenantId,
            email: input.email,
            role: input.role,
            // Matches no link. The worker makes the real one when it sends the email.
            tokenHash: hashToken(generateToken()),
            invitedByUserId: actor.userId,
            expiresAt: new Date(now.getTime() + INVITATION_TTL_MS),
          })
          .returning(),
      );
      if (!row) throw new Error('Invitation was not created');
      await recordAudit(tx, {
        tenantId: actor.tenantId,
        actorUserId: actor.userId,
        action: 'invitation.created',
        targetType: 'invitation',
        targetId: row.id,
        metadata: { role: input.role },
      });
      await queueAccountEmail(
        deps,
        { kind: 'invitation', id: row.id, tenantId: actor.tenantId },
        tx,
      );
      return row;
    } catch (error) {
      if (uniqueViolation(error) === 'invitations_open_unique') {
        throw conflict('This person already has a pending invitation');
      }
      throw error;
    }
  });

  return toInvitation(invitation);
}

export async function revokeInvitation(
  deps: IdentityDeps,
  actor: TenantActor,
  invitationId: string,
): Promise<void> {
  await withTenant(deps.db, actor.tenantId, async (tx) => {
    const [row] = await tx
      .update(invitations)
      .set({ revokedAt: clock(deps) })
      .where(
        and(
          eq(invitations.tenantId, actor.tenantId),
          eq(invitations.id, invitationId),
          isNull(invitations.acceptedAt),
          isNull(invitations.revokedAt),
        ),
      )
      .returning({ id: invitations.id });
    if (!row) throw notFound('Invitation');
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'invitation.revoked',
      targetType: 'invitation',
      targetId: invitationId,
    });
  });
}

const INVALID_INVITATION = 'This invitation is not valid or has expired. Ask for a new one.';

/** Reads an invitation by its token. The token itself is the only credential. */
async function findOpenInvitation(deps: IdentityDeps, token: string) {
  const tokenHash = hashToken(token);
  const [row] = await withScope(deps.db, { inviteTokenHash: tokenHash }, (tx) =>
    tx
      .select()
      .from(invitations)
      .where(and(eq(invitations.tokenHash, tokenHash), openInvitation(clock(deps)))),
  );
  if (!row) throw badRequest(INVALID_INVITATION);
  return row;
}

export async function previewInvitation(
  deps: IdentityDeps,
  token: string,
): Promise<InvitationPreview> {
  const invitation = await findOpenInvitation(deps, token);
  const [tenant] = await withTenant(deps.db, invitation.tenantId, (tx) =>
    tx.select({ name: tenants.name }).from(tenants).where(eq(tenants.id, invitation.tenantId)),
  );
  const existing = await deps.db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, invitation.email));
  return {
    tenantName: tenant?.name ?? '',
    email: invitation.email,
    role: invitation.role,
    accountExists: existing.length > 0,
  };
}

/**
 * Accepts an invitation.
 *  - If an account exists for the invited address, the caller must be signed in as that account.
 *  - Otherwise an account is created from `name` and `password`; its email counts as verified
 *    because the token was delivered to that mailbox.
 * Returns a new session only when an account was created.
 */
export async function acceptInvitation(
  deps: IdentityDeps,
  input: { token: string; name?: string | undefined; password?: string | undefined },
  signedIn: AuthenticatedUser | null,
  meta: RequestMeta,
): Promise<{ tenantId: string; session: NewSession | null }> {
  const invitation = await findOpenInvitation(deps, input.token);
  const now = clock(deps);
  const [existing] = await deps.db.select().from(users).where(eq(users.email, invitation.email));

  let userId: string;
  let newUser: { name: string; passwordHash: string } | null = null;
  if (existing) {
    if (!signedIn)
      throw unauthenticated(`Sign in as ${invitation.email} to accept this invitation`);
    if (signedIn.id !== existing.id) {
      throw forbidden(`This invitation is for ${invitation.email}. Sign in with that account.`);
    }
    userId = existing.id;
  } else {
    if (!input.name || !input.password) {
      throw new AppError('validation_failed', 'Enter your name and choose a password', [
        ...(!input.name ? [{ path: 'body/name', message: 'Enter your name' }] : []),
        ...(!input.password ? [{ path: 'body/password', message: 'Choose a password' }] : []),
      ]);
    }
    const problem = passwordProblem(input.password, { email: invitation.email });
    if (problem) {
      throw new AppError('validation_failed', 'Choose a stronger password', [
        { path: 'body/password', message: problem },
      ]);
    }
    userId = newId();
    newUser = { name: input.name, passwordHash: await hashPassword(input.password) };
  }

  const session = await withTenant(deps.db, invitation.tenantId, async (tx) => {
    // Claim the invitation first: of two concurrent requests, only one gets a row back.
    const [claimed] = await tx
      .update(invitations)
      .set({ acceptedAt: now })
      .where(and(eq(invitations.id, invitation.id), openInvitation(now)))
      .returning({ id: invitations.id });
    if (!claimed) throw badRequest(INVALID_INVITATION);

    if (newUser) {
      await tx.insert(users).values({
        id: userId,
        email: invitation.email,
        name: newUser.name,
        passwordHash: newUser.passwordHash,
        emailVerifiedAt: now,
      });
    }
    await tx
      .insert(memberships)
      .values({ id: newId(), tenantId: invitation.tenantId, userId, role: invitation.role })
      .onConflictDoNothing({ target: [memberships.tenantId, memberships.userId] });
    await recordAudit(tx, {
      tenantId: invitation.tenantId,
      actorUserId: userId,
      action: 'invitation.accepted',
      targetType: 'invitation',
      targetId: invitation.id,
      metadata: { role: invitation.role },
      ipPrefix: ipPrefix(meta.ip),
    });

    if (!newUser) return null;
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
  });

  return { tenantId: invitation.tenantId, session };
}

// ---- Audit ----

const auditCursorSchema = z.object({ t: z.string(), id: z.string() });

export async function listAuditEvents(
  deps: IdentityDeps,
  actor: TenantActor,
  page: { limit: number; cursor?: string | undefined },
): Promise<{ items: AuditEvent[]; nextCursor: string | null }> {
  const cursor = page.cursor ? decodeCursor(page.cursor, auditCursorSchema) : null;
  if (page.cursor && !cursor) throw badRequest('The cursor is not valid');

  const rows = await withTenant(deps.db, actor.tenantId, (tx) =>
    tx
      .select({ event: auditEvents, actorName: users.name })
      .from(auditEvents)
      .leftJoin(users, eq(users.id, auditEvents.actorUserId))
      .where(
        and(
          eq(auditEvents.tenantId, actor.tenantId),
          cursor
            ? or(
                sql`${auditEvents.createdAt} < ${cursor.t}::timestamptz`,
                and(
                  sql`${auditEvents.createdAt} = ${cursor.t}::timestamptz`,
                  sql`${auditEvents.id} < ${cursor.id}::uuid`,
                ),
              )
            : undefined,
        ),
      )
      .orderBy(desc(auditEvents.createdAt), desc(auditEvents.id))
      .limit(page.limit + 1),
  );

  const hasMore = rows.length > page.limit;
  const visible = hasMore ? rows.slice(0, page.limit) : rows;
  const last = visible.at(-1);
  return {
    items: visible.map(({ event, actorName }) => ({
      id: event.id,
      action: event.action,
      actorUserId: event.actorUserId,
      actorName,
      targetType: event.targetType,
      targetId: event.targetId,
      metadata: event.metadata,
      createdAt: event.createdAt.toISOString(),
    })),
    nextCursor:
      hasMore && last
        ? encodeCursor({ t: last.event.createdAt.toISOString(), id: last.event.id })
        : null,
  };
}
