import { sql, type SQL } from 'drizzle-orm';
import { pgPolicy, pgRole } from 'drizzle-orm/pg-core';
import type pg from 'pg';

/** The role the application connects as. It is created by `npm run db:setup`, not by a migration. */
export const APP_ROLE_NAME = 'quotering_app';
export const appRole = pgRole(APP_ROLE_NAME).existing();

const setting = (name: string) => `nullif(current_setting('${name}', true), '')`;

/**
 * True when the row belongs to the tenant of the current transaction. With no tenant set,
 * `current_setting` returns null or '', the comparison is null, and the row is neither visible nor
 * writable.
 */
export const TENANT_MATCH_SQL = `tenant_id = ${setting('app.tenant_id')}::uuid`;
export const tenantMatch: SQL = sql.raw(TENANT_MATCH_SQL);

/** True inside `withPlatform`. */
export const PLATFORM_SCOPE_SQL = `current_setting('app.platform', true) = 'on'`;
export const platformScope: SQL = sql.raw(PLATFORM_SCOPE_SQL);

/** The signed-in user of the current transaction, or null. */
export const CURRENT_USER_SQL = `${setting('app.user_id')}::uuid`;
export const currentUserId: SQL = sql.raw(CURRENT_USER_SQL);

/** The tenant of the current transaction, or null. */
export const CURRENT_TENANT_SQL = `${setting('app.tenant_id')}::uuid`;
export const currentTenantId: SQL = sql.raw(CURRENT_TENANT_SQL);

/** Hash of the invitation token presented in the current transaction, or null. */
export const INVITE_TOKEN_SQL = setting('app.invite_token_hash');

/** The slug of the business a public page is being shown for, or null. */
export const PUBLIC_SLUG_SQL = setting('app.public_slug');

/** The number a provider event says was called or texted, or null. */
export const CALLED_NUMBER_SQL = setting('app.called_number');

/** SHA-256 hash of the API key a request presented, or null. */
export const API_KEY_HASH_SQL = setting('app.api_key_hash');

/** Policy for a table only its tenant may touch. */
export function tenantPolicy() {
  return pgPolicy('tenant_isolation', {
    as: 'permissive',
    for: 'all',
    to: appRole,
    using: tenantMatch,
    withCheck: tenantMatch,
  });
}

/** Policy for a tenant-owned table the platform console may also read and write. */
export function tenantOrPlatformPolicy() {
  return pgPolicy('tenant_isolation', {
    as: 'permissive',
    for: 'all',
    to: appRole,
    using: sql`${tenantMatch} or ${platformScope}`,
    withCheck: sql`${tenantMatch} or ${platformScope}`,
  });
}

/**
 * Tables the application may insert into and read but never change or delete. Enforced with
 * grants, so even a bug in application code cannot rewrite history.
 */
export const APPEND_ONLY_TABLES = [
  'audit_events',
  'pricing_rule_versions',
  'estimates',
  'quote_versions',
] as const;

export interface RlsGuardResult {
  tables: string[];
}

/**
 * Run after migrations. For every table in `public` that has a `tenant_id` column it requires
 * row-level security to be enabled with at least one policy, then forces it so it also applies to
 * the table owner. A missing policy stops the migration: a forgotten policy must never reach a
 * deployed database.
 */
export async function enforceRlsGuard(client: pg.ClientBase): Promise<RlsGuardResult> {
  const { rows } = await client.query<{
    table_name: string;
    rls_enabled: boolean;
    policy_count: string;
  }>(`
    select c.relname as table_name,
           c.relrowsecurity as rls_enabled,
           (select count(*) from pg_policy p where p.polrelid = c.oid) as policy_count
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public'
       and c.relkind in ('r', 'p')
       and exists (
             select 1 from pg_attribute a
              where a.attrelid = c.oid and a.attname = 'tenant_id' and not a.attisdropped)
     order by c.relname
  `);

  const unprotected = rows.filter((r) => !r.rls_enabled || Number(r.policy_count) === 0);
  if (unprotected.length > 0) {
    throw new Error(
      `Row-level security is missing on tenant-owned tables: ${unprotected
        .map((r) => r.table_name)
        .join(', ')}`,
    );
  }
  for (const row of rows) {
    await client.query(`alter table public.${quoteIdent(row.table_name)} force row level security`);
  }
  return { tables: rows.map((r) => r.table_name) };
}

export function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}
