import { sql } from 'drizzle-orm';
import type { Database, Tx } from './client';
import { isUuid } from './ids';

export class TenantContextError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TenantContextError';
  }
}

/**
 * Runs `fn` in a transaction scoped to one tenant.
 *
 * `set_config(..., true)` is transaction-local: it is cleared at commit or rollback, so the setting
 * cannot leak to the next request that borrows the same pooled connection. Row-level security
 * policies compare each row's `tenant_id` with this setting.
 */
export async function withTenant<T>(
  db: Database,
  tenantId: string,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  if (!isUuid(tenantId)) {
    throw new TenantContextError('A valid tenant id is required');
  }
  return db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.tenant_id', ${tenantId}, true)`);
    return fn(tx);
  });
}

/**
 * Runs `fn` with platform scope: policies that allow platform access apply, tenant policies do not
 * match any row unless they explicitly allow the platform. Callers must have verified the platform
 * role on the session and must write an audit event.
 */
export async function withPlatform<T>(db: Database, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.platform', 'on', true)`);
    return fn(tx);
  });
}

/**
 * Runs `fn` in a transaction with no tenant and no platform scope. Only tables without row-level
 * security (users, sessions, lookup tables) return rows. Used before a tenant is known.
 */
export async function withoutTenant<T>(db: Database, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return db.transaction(fn);
}
