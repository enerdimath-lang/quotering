import pg from 'pg';

/** Connection strings for integration tests. Set by the shared Vitest configuration. */
export function testUrls(): { appUrl: string; adminUrl: string } {
  const appUrl = process.env.DATABASE_URL;
  const adminUrl = process.env.DATABASE_ADMIN_URL;
  if (!appUrl || !adminUrl) {
    throw new Error(
      'Integration tests need TEST_DATABASE_URL and TEST_DATABASE_ADMIN_URL. See README.md.',
    );
  }
  if (!/test/i.test(new URL(appUrl).pathname) || !/test/i.test(new URL(adminUrl).pathname)) {
    throw new Error('Refusing to run integration tests against a database not named *test*');
  }
  return { appUrl, adminUrl };
}

/** Runs `fn` with a privileged connection. For arranging fixtures the application role cannot create. */
export async function withAdmin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: testUrls().adminUrl });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}
