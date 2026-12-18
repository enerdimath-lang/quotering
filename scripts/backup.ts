/**
 * Takes a full backup of the database with pg_dump, in its compressed custom format.
 *
 *   npm run db:backup                 # DATABASE_ADMIN_URL
 *   npm run db:backup -- --test       # TEST_DATABASE_ADMIN_URL
 *   npm run db:backup -- --out <file>
 *
 * The file holds every business's data, including customer details: store it encrypted, with the
 * same care as the database itself. See docs/OPERATIONS.md.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { loadRootEnv, requireEnv } from './env';

loadRootEnv();

const args = process.argv.slice(2);
const useTest = args.includes('--test');
const url = new URL(requireEnv(useTest ? 'TEST_DATABASE_ADMIN_URL' : 'DATABASE_ADMIN_URL'));
const outIndex = args.indexOf('--out');
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const out = resolve(
  outIndex >= 0 && args[outIndex + 1]
    ? (args[outIndex + 1] as string)
    : `backups/${url.pathname.slice(1)}-${stamp}.dump`,
);
mkdirSync(dirname(out), { recursive: true });

// The password goes in the environment, never on the command line where other users can see it.
const result = spawnSync(
  'pg_dump',
  [
    '--format=custom',
    '--compress=6',
    '--no-password',
    `--host=${url.hostname}`,
    `--port=${url.port || '5432'}`,
    `--username=${decodeURIComponent(url.username)}`,
    `--dbname=${url.pathname.slice(1)}`,
    `--file=${out}`,
  ],
  { stdio: 'inherit', env: { ...process.env, PGPASSWORD: decodeURIComponent(url.password) } },
);
if (result.status !== 0) {
  console.error('The backup failed.');
  process.exit(1);
}
console.log(`Backup written: ${out} (${Math.round(statSync(out).size / 1024)} KiB)`);
