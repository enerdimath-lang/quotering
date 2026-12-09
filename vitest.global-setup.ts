import { installJobQueue, JOBS } from '@quotering/core';
import { APP_ROLE_NAME, runMigrations } from '@quotering/db';
import { testEnv } from './vitest.shared.ts';

/** Brings the test database up to date once before any test file runs. */
export default async function setup(): Promise<void> {
  const env = testEnv();
  const adminUrl = env.DATABASE_ADMIN_URL;
  const appUrl = env.DATABASE_URL;
  if (!adminUrl || !appUrl) {
    throw new Error(
      'TEST_DATABASE_URL and TEST_DATABASE_ADMIN_URL are required to run tests. See README.md.',
    );
  }
  if (!/test/i.test(new URL(adminUrl).pathname)) {
    throw new Error('Refusing to run tests against a database not named *test*');
  }
  const appRole = decodeURIComponent(new URL(appUrl).username) || APP_ROLE_NAME;
  await runMigrations({ adminUrl, appRole });
  await installJobQueue({ adminUrl, appRole, jobs: JOBS });
}
