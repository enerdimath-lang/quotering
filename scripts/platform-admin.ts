/**
 * Grants or removes the platform administrator role. There is deliberately no web route for this.
 *
 *   npm run platform:admin -- grant someone@example.com
 *   npm run platform:admin -- revoke someone@example.com
 *   npm run platform:admin -- reset-two-step someone@example.com
 *
 * The last one is for someone who lost their authenticator app and recovery codes: make sure it is
 * really them first. The person must already have an account. The change is written to the audit log.
 */
import { platform } from '@quotering/core';
import { createDatabase, createPool } from '@quotering/db';
import { loadRootEnv, requireEnv } from './env';

loadRootEnv();

async function main(): Promise<void> {
  const [action, email] = process.argv.slice(2);
  if ((action !== 'grant' && action !== 'revoke' && action !== 'reset-two-step') || !email) {
    console.error('Usage: npm run platform:admin -- <grant|revoke|reset-two-step> <email>');
    process.exit(1);
  }
  const pool = createPool(requireEnv('DATABASE_URL'), { max: 1 });
  try {
    const deps = { db: createDatabase(pool) };
    if (action === 'reset-two-step') {
      if (await platform.resetTwoStepByEmail(deps, email)) {
        console.log('Two-step sign-in turned off. The person was signed out everywhere.');
      } else {
        console.error('No account with that email address uses two-step sign-in.');
        process.exitCode = 1;
      }
      return;
    }
    const found = await platform.setPlatformAdmin(deps, email, action === 'grant');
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
