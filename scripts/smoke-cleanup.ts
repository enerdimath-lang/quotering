/**
 * Removes the throwaway accounts and businesses a manual smoke test leaves in the development
 * database. Only rows whose email matches `smoke-%@example.test` are touched.
 *
 *   npx tsx scripts/smoke-cleanup.ts
 */
import pg from 'pg';
import { loadRootEnv, requireEnv } from './env';

loadRootEnv();

async function main(): Promise<void> {
  const client = new pg.Client({ connectionString: requireEnv('DATABASE_ADMIN_URL') });
  await client.connect();
  try {
    await client.query('begin');
    const users = await client.query<{ id: string }>(
      "select id from users where email like 'smoke-%@example.test'",
    );
    const userIds = users.rows.map((row) => row.id);
    // A smoke business is one whose every member is a smoke account.
    const tenants = await client.query<{ id: string }>(
      `select t.id from tenants t
       where exists (select 1 from memberships m where m.tenant_id = t.id)
         and not exists (
           select 1 from memberships m where m.tenant_id = t.id and m.user_id <> all($1::uuid[])
         )`,
      [userIds],
    );
    const tenantIds = tenants.rows.map((row) => row.id);
    await client.query('delete from tenants where id = any($1::uuid[])', [tenantIds]);
    await client.query('delete from audit_events where actor_user_id = any($1::uuid[])', [userIds]);
    await client.query('delete from users where id = any($1::uuid[])', [userIds]);
    await client.query('commit');
    console.log(`Removed ${userIds.length} smoke accounts and ${tenantIds.length} businesses.`);
  } catch (error) {
    await client.query('rollback');
    throw error;
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
