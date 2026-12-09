/**
 * Drizzle schema. Tables are added by the phase that first needs them.
 * Every tenant-owned table must use `tenantPolicy()` from ../rls; the migration guard refuses to
 * finish if a table with a `tenant_id` column has no row-level security policy.
 */
export {};
