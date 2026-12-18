import { sql } from 'drizzle-orm';
import type { Database, Tx } from './client';
import { isUuid } from './ids';

export class TenantContextError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TenantContextError';
  }
}

/** What a transaction is allowed to see. Row-level security policies read these settings. */
export interface Scope {
  /** Rows of this tenant. */
  tenantId?: string;
  /** The signed-in user: unlocks that user's own memberships and the tenants they belong to. */
  userId?: string;
  /** Platform console access. Callers must have verified the platform role and must audit. */
  platform?: boolean;
  /** SHA-256 hash of an invitation token: unlocks that single invitation. */
  inviteTokenHash?: string;
  /**
   * The slug in the address of a public page: unlocks reading that one active business, so the
   * page can find out which tenant it belongs to. It unlocks nothing else.
   */
  publicSlug?: string;
  /**
   * The business number a provider event was addressed to: unlocks reading that one phone-number
   * row, so the event's tenant can be found. It unlocks nothing else.
   */
  calledNumber?: string;
  /**
   * SHA-256 hash of an API key a request presented: unlocks reading that one key row, so the
   * request's tenant can be found. It unlocks nothing else.
   */
  apiKeyHash?: string;
}

/**
 * Runs `fn` in a transaction with the given scope.
 *
 * `set_config(..., true)` is transaction-local: it is cleared at commit or rollback, so a setting
 * cannot leak to the next request that borrows the same pooled connection.
 */
export async function withScope<T>(
  db: Database,
  scope: Scope,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  if (scope.tenantId !== undefined && !isUuid(scope.tenantId)) {
    throw new TenantContextError('A valid tenant id is required');
  }
  if (scope.userId !== undefined && !isUuid(scope.userId)) {
    throw new TenantContextError('A valid user id is required');
  }
  if (scope.inviteTokenHash !== undefined && !/^[0-9a-f]{64}$/.test(scope.inviteTokenHash)) {
    throw new TenantContextError('A valid token hash is required');
  }
  if (scope.publicSlug !== undefined && !/^[a-z0-9-]{3,63}$/.test(scope.publicSlug)) {
    throw new TenantContextError('A valid slug is required');
  }
  if (scope.calledNumber !== undefined && !/^\+[1-9][0-9]{6,14}$/.test(scope.calledNumber)) {
    throw new TenantContextError('A valid phone number is required');
  }
  if (scope.apiKeyHash !== undefined && !/^[0-9a-f]{64}$/.test(scope.apiKeyHash)) {
    throw new TenantContextError('A valid key hash is required');
  }
  return db.transaction(async (tx) => {
    if (scope.apiKeyHash) {
      await tx.execute(sql`select set_config('app.api_key_hash', ${scope.apiKeyHash}, true)`);
    }
    if (scope.calledNumber) {
      await tx.execute(sql`select set_config('app.called_number', ${scope.calledNumber}, true)`);
    }
    if (scope.publicSlug) {
      await tx.execute(sql`select set_config('app.public_slug', ${scope.publicSlug}, true)`);
    }
    if (scope.tenantId) {
      await tx.execute(sql`select set_config('app.tenant_id', ${scope.tenantId}, true)`);
    }
    if (scope.userId) {
      await tx.execute(sql`select set_config('app.user_id', ${scope.userId}, true)`);
    }
    if (scope.platform) {
      await tx.execute(sql`select set_config('app.platform', 'on', true)`);
    }
    if (scope.inviteTokenHash) {
      await tx.execute(
        sql`select set_config('app.invite_token_hash', ${scope.inviteTokenHash}, true)`,
      );
    }
    return fn(tx);
  });
}

/** Runs `fn` in a transaction scoped to one tenant. */
export async function withTenant<T>(
  db: Database,
  tenantId: string,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  if (!isUuid(tenantId)) {
    throw new TenantContextError('A valid tenant id is required');
  }
  return withScope(db, { tenantId }, fn);
}

/** Runs `fn` with platform scope. See `Scope.platform`. */
export async function withPlatform<T>(db: Database, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return withScope(db, { platform: true }, fn);
}

/** Runs `fn` as a signed-in user who has not chosen a tenant yet. */
export async function withUser<T>(
  db: Database,
  userId: string,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  if (!isUuid(userId)) {
    throw new TenantContextError('A valid user id is required');
  }
  return withScope(db, { userId }, fn);
}

/**
 * Runs `fn` in a transaction with no scope at all. Only tables without row-level security (users,
 * sessions, single-use tokens) return rows.
 */
export async function withoutTenant<T>(db: Database, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return db.transaction(fn);
}
