/**
 * Applies schema migrations, installs or upgrades the job queue, and checks row-level security.
 * Uses DATABASE_ADMIN_URL. Pass `--test` to target TEST_DATABASE_ADMIN_URL instead.
 */
import { installJobQueue, JOBS } from '@quotering/core';
import { APP_ROLE_NAME, runMigrations } from '@quotering/db';
import { loadRootEnv, requireEnv } from './env';

loadRootEnv();

async function main(): Promise<void> {
  const useTest = process.argv.includes('--test');
  const adminUrl = requireEnv(useTest ? 'TEST_DATABASE_ADMIN_URL' : 'DATABASE_ADMIN_URL');
  const appUrl = requireEnv(useTest ? 'TEST_DATABASE_URL' : 'DATABASE_URL');
  const appRole = decodeURIComponent(new URL(appUrl).username) || APP_ROLE_NAME;

  const result = await runMigrations({ adminUrl, appRole });
  await installJobQueue({ adminUrl, appRole, jobs: JOBS });

  const target = new URL(adminUrl).pathname.slice(1);
  console.log(
    `Migrated ${target}. Tenant-protected tables: ${result.protectedTables.length}. Queues: ${JOBS.length}.`,
  );
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
