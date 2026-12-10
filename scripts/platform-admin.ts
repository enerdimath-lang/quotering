/**
 * Grants or removes the platform administrator role. There is deliberately no web route for this.
 *
 *   npm run platform:admin -- grant someone@example.com
 *   npm run platform:admin -- revoke someone@example.com
 *
 * The person must already have an account. The change is written to the audit log.
 */
import { createLogger, MemoryMailer, platform } from '@quotering/core';
import { createDatabase, createPool } from '@quotering/db';
import { loadRootEnv, requireEnv } from './env';

loadRootEnv();

async function main(): Promise<void> {
  const [action, email] = process.argv.slice(2);
  if ((action !== 'grant' && action !== 'revoke') || !email) {
    console.error('Usage: npm run platform:admin -- <grant|revoke> <email>');
    process.exit(1);
  }
  const pool = createPool(requireEnv('DATABASE_URL'), { max: 1 });
  try {
    const found = await platform.setPlatformAdmin(
      {
        db: createDatabase(pool),
        mailer: new MemoryMailer(),
        logger: createLogger({ name: 'platform-admin', level: 'silent' }),
        webOrigin: process.env.WEB_ORIGIN ?? 'http://localhost:5173',
      },
      email,
      action === 'grant',
    );
    if (!found) {
      console.error('No account exists for that email address.');
      process.exitCode = 1;
      return;
    }
    console.log(action === 'grant' ? 'Platform role granted.' : 'Platform role removed.');
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
