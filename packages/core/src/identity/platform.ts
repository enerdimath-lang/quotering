import { and, desc, eq, or, schema, sql, withPlatform } from '@quotering/db';
import {
  decodeCursor,
  encodeCursor,
  type PlatformTenant,
  type PlatformUser,
} from '@quotering/shared';
import { z } from 'zod';
import { AppError, badRequest, forbidden, notFound } from '../errors';
import { recordAudit } from './audit';
import type { AuthenticatedUser } from './auth';
import { clock, type IdentityDeps } from './context';

const { users, tenants, sessions } = schema;

const cursorSchema = z.object({ t: z.string(), id: z.string() });

export interface SearchPage {
  q?: string | undefined;
  limit: number;
  cursor?: string | undefined;
}

/** Every platform operation starts here. The flag comes from the database row behind the session. */
export function assertPlatformAdmin(user: AuthenticatedUser): void {
  if (!user.isPlatformAdmin) throw forbidden();
}

const escapeLike = (value: string) => value.replace(/[\\%_]/g, (c) => `\\${c}`);

function decode(cursor: string | undefined) {
  if (!cursor) return null;
  const decoded = decodeCursor(cursor, cursorSchema);
  if (!decoded) throw badRequest('The cursor is not valid');
  return decoded;
}

export async function listTenants(
  deps: IdentityDeps,
  admin: AuthenticatedUser,
  page: SearchPage,
): Promise<{ items: PlatformTenant[]; nextCursor: string | null }> {
  assertPlatformAdmin(admin);
  const cursor = decode(page.cursor);
  const pattern = page.q ? `%${escapeLike(page.q.toLowerCase())}%` : null;

  const rows = await withPlatform(deps.db, (tx) =>
    tx
      .select({
        tenant: tenants,
        // Table-qualified by hand: Drizzle omits the table name in single-table selects, which
        // would make the subquery compare against its own columns.
        memberCount: sql<number>`(select count(*)::int from memberships m where m.tenant_id = "tenants"."id")`,
      })
      .from(tenants)
      .where(
        and(
          pattern
            ? or(sql`lower(${tenants.name}) like ${pattern}`, sql`${tenants.slug} like ${pattern}`)
            : undefined,
          cursor
            ? or(
                sql`${tenants.createdAt} < ${cursor.t}::timestamptz`,
                and(
                  sql`${tenants.createdAt} = ${cursor.t}::timestamptz`,
                  sql`${tenants.id} < ${cursor.id}::uuid`,
                ),
              )
            : undefined,
        ),
      )
      .orderBy(desc(tenants.createdAt), desc(tenants.id))
      .limit(page.limit + 1),
  );
  const hasMore = rows.length > page.limit;
  const visible = hasMore ? rows.slice(0, page.limit) : rows;
  const last = visible.at(-1);
  return {
    items: visible.map(({ tenant, memberCount }) => ({
      id: tenant.id,
      name: tenant.name,
      slug: tenant.slug,
      status: tenant.status as PlatformTenant['status'],
      suspendedReason: tenant.suspendedReason,
      memberCount,
      plan: tenant.plan,
      createdAt: tenant.createdAt.toISOString(),
    })),
    nextCursor:
      hasMore && last
        ? encodeCursor({ t: last.tenant.createdAt.toISOString(), id: last.tenant.id })
        : null,
  };
}

export async function setTenantStatus(
  deps: IdentityDeps,
  admin: AuthenticatedUser,
  tenantId: string,
  change: { status: 'suspended'; reason: string } | { status: 'active' },
): Promise<void> {
  assertPlatformAdmin(admin);
  await withPlatform(deps.db, async (tx) => {
    const [row] = await tx
      .update(tenants)
      .set({
        status: change.status,
        suspendedReason: change.status === 'suspended' ? change.reason : null,
        updatedAt: clock(deps),
      })
      .where(eq(tenants.id, tenantId))
      .returning({ id: tenants.id });
    if (!row) throw notFound('Business');
    await recordAudit(tx, {
      tenantId,
      actorUserId: admin.id,
      action:
        change.status === 'suspended' ? 'platform.tenant_suspended' : 'platform.tenant_reactivated',
      targetType: 'tenant',
      targetId: tenantId,
      metadata: change.status === 'suspended' ? { reason: change.reason } : {},
    });
  });
}

export async function listUsers(
  deps: IdentityDeps,
  admin: AuthenticatedUser,
  page: SearchPage,
): Promise<{ items: PlatformUser[]; nextCursor: string | null }> {
  assertPlatformAdmin(admin);
  const cursor = decode(page.cursor);
  const pattern = page.q ? `%${escapeLike(page.q.toLowerCase())}%` : null;

  const rows = await withPlatform(deps.db, (tx) =>
    tx
      .select({
        user: users,
        tenantCount: sql<number>`(select count(*)::int from memberships m where m.user_id = "users"."id")`,
      })
      .from(users)
      .where(
        and(
          pattern
            ? or(sql`${users.email} like ${pattern}`, sql`lower(${users.name}) like ${pattern}`)
            : undefined,
          cursor
            ? or(
                sql`${users.createdAt} < ${cursor.t}::timestamptz`,
                and(
                  sql`${users.createdAt} = ${cursor.t}::timestamptz`,
                  sql`${users.id} < ${cursor.id}::uuid`,
                ),
              )
            : undefined,
        ),
      )
      .orderBy(desc(users.createdAt), desc(users.id))
      .limit(page.limit + 1),
  );
  const hasMore = rows.length > page.limit;
  const visible = hasMore ? rows.slice(0, page.limit) : rows;
  const last = visible.at(-1);
  return {
    items: visible.map(({ user, tenantCount }) => ({
      id: user.id,
      email: user.email,
      name: user.name,
      status: user.status as PlatformUser['status'],
      isPlatformAdmin: user.isPlatformAdmin,
      emailVerified: user.emailVerifiedAt !== null,
      tenantCount,
      createdAt: user.createdAt.toISOString(),
    })),
    nextCursor:
      hasMore && last
        ? encodeCursor({ t: last.user.createdAt.toISOString(), id: last.user.id })
        : null,
  };
}

/** Disabling a user signs them out everywhere. An administrator cannot disable their own account. */
export async function setUserStatus(
  deps: IdentityDeps,
  admin: AuthenticatedUser,
  userId: string,
  status: 'active' | 'disabled',
): Promise<void> {
  assertPlatformAdmin(admin);
  if (userId === admin.id) {
    throw new AppError('rule_violation', 'You cannot disable your own account');
  }
  await withPlatform(deps.db, async (tx) => {
    const [row] = await tx
      .update(users)
      .set({ status, updatedAt: clock(deps) })
      .where(eq(users.id, userId))
      .returning({ id: users.id });
    if (!row) throw notFound('User');
    if (status === 'disabled') {
      await tx.delete(sessions).where(eq(sessions.userId, userId));
    }
    await recordAudit(tx, {
      actorUserId: admin.id,
      action: status === 'disabled' ? 'platform.user_disabled' : 'platform.user_enabled',
      targetType: 'user',
      targetId: userId,
    });
  });
}

/**
 * Grants or removes the platform role. Not exposed over HTTP: it is run from the command line by
 * someone with database access, so a compromised web session cannot create an administrator.
 */
export async function setPlatformAdmin(
  deps: IdentityDeps,
  email: string,
  isPlatformAdmin: boolean,
): Promise<boolean> {
  return withPlatform(deps.db, async (tx) => {
    const [row] = await tx
      .update(users)
      .set({ isPlatformAdmin, updatedAt: clock(deps) })
      .where(eq(users.email, email.trim().toLowerCase()))
      .returning({ id: users.id });
    if (!row) return false;
    await recordAudit(tx, {
      action: isPlatformAdmin ? 'platform.admin_granted' : 'platform.admin_revoked',
      targetType: 'user',
      targetId: row.id,
      metadata: { via: 'cli' },
    });
    return true;
  });
}
