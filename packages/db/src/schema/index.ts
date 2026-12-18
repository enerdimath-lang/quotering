/**
 * Drizzle schema. Tables are added by the phase that first needs them.
 * Every tenant-owned table must carry a row-level security policy from ../rls; the migration guard
 * refuses to finish if a table with a `tenant_id` column has none.
 */
export * from './identity';
export * from './business';
export * from './leads';
export * from './telephony';
export * from './ai';
export * from './scheduling';
export * from './pricing';
export * from './evidence';
export * from './integrations';
export * from './growth';
