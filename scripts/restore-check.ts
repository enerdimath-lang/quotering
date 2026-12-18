/**
 * Proves a backup can be restored: restores it into a new, empty database next to the original,
 * runs smoke checks there, and removes it again.
 *
 *   npm run db:restore-check -- <backup file>            # compares with DATABASE_ADMIN_URL
 *   npm run db:restore-check -- <backup file> --test     # compares with TEST_DATABASE_ADMIN_URL
 *   npm run db:restore-check -- <backup file> --keep     # leaves the restored database in place
 *   npm run db:restore-check -- <backup file> --compare-live  # also compares row counts with the source
 *
 * Checks: every migration is recorded; row-level security is enabled and forced on every
 * tenant-owned table; and the application role cannot see any tenant row without a tenant. Row
 * counts of the main tables are printed, and compared with the source for the test database or with
 * --compare-live (only meaningful while nothing writes to the source).
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import pg from 'pg';
import { loadRootEnv, requireEnv } from './env';

loadRootEnv();

const args = process.argv.slice(2);
const file = args.find((arg) => !arg.startsWith('--'));
if (!file) {
  console.error('Name the backup file to check.');
  process.exit(1);
}
const useTest = args.includes('--test');
const keep = args.includes('--keep');
const compareLive = useTest || args.includes('--compare-live');
const source = new URL(requireEnv(useTest ? 'TEST_DATABASE_ADMIN_URL' : 'DATABASE_ADMIN_URL'));
const appUrl = new URL(requireEnv(useTest ? 'TEST_DATABASE_URL' : 'DATABASE_URL'));
const targetName = `${source.pathname.slice(1)}_restore_check`;
const at = (url: URL, database: string) => {
  const copy = new URL(url.toString());
  copy.pathname = `/${database}`;
  return copy.toString();
};

const TABLES = [
  'tenants',
  'users',
  'memberships',
  'contacts',
  'leads',
  'messages',
  'appointments',
  'quotes',
  'payments',
  'audit_events',
];

async function withClient<T>(url: string, fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

async function counts(url: string): Promise<Record<string, number>> {
  return withClient(url, async (client) => {
    const result: Record<string, number> = {};
    for (const table of TABLES) {
      const { rows } = await client.query<{ n: number }>(`select count(*)::int as n from ${table}`);
      result[table] = rows[0]?.n ?? 0;
    }
    return result;
  });
}

async function main(): Promise<void> {
  const maintenance = at(source, 'postgres');
  await withClient(maintenance, async (client) => {
    await client.query(`drop database if exists "${targetName}"`);
    await client.query(`create database "${targetName}"`);
  });
  const failures: string[] = [];
  try {
    const restored = spawnSync(
      'pg_restore',
      [
        '--no-password',
        '--exit-on-error',
        `--host=${source.hostname}`,
        `--port=${source.port || '5432'}`,
        `--username=${decodeURIComponent(source.username)}`,
        `--dbname=${targetName}`,
        resolve(file as string),
      ],
      {
        stdio: 'inherit',
        env: { ...process.env, PGPASSWORD: decodeURIComponent(source.password) },
      },
    );
    if (restored.status !== 0) throw new Error('pg_restore failed');

    const target = at(source, targetName);
    const journal = JSON.parse(
      readFileSync(
        resolve(import.meta.dirname, '..', 'packages/db/drizzle/meta/_journal.json'),
        'utf8',
      ),
    ) as { entries: unknown[] };
    await withClient(target, async (client) => {
      const applied = await client.query<{ n: number }>(
        'select count(*)::int as n from drizzle.__drizzle_migrations',
      );
      if (applied.rows[0]?.n !== journal.entries.length) {
        failures.push(
          `migrations: ${applied.rows[0]?.n} recorded, ${journal.entries.length} in the code`,
        );
      }
      const unprotected = await client.query<{ relname: string }>(`
        select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
         where n.nspname = 'public' and c.relkind = 'r'
           and exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'tenant_id')
           and not (c.relrowsecurity and c.relforcerowsecurity)`);
      if (unprotected.rows.length > 0) {
        failures.push(
          `row-level security off: ${unprotected.rows.map((r) => r.relname).join(', ')}`,
        );
      }
    });

    // The application role, with no tenant set, must see no business rows in the restored copy.
    await withClient(at(appUrl, targetName), async (client) => {
      const leaked = await client.query<{ n: number }>('select count(*)::int as n from leads');
      if ((leaked.rows[0]?.n ?? 0) !== 0)
        failures.push('the application role sees leads without a tenant');
    });

    const after = await counts(target);
    // A database still being written to differs from its backup by design. Compare only when it is
    // quiet, as a test database is, or when asked.
    const before = compareLive ? await counts(source.toString()) : after;
    for (const table of TABLES) {
      if (before[table] !== after[table]) {
        failures.push(`${table}: ${before[table]} rows in the source, ${after[table]} restored`);
      }
    }
    console.log('Rows restored:', after);
  } finally {
    if (!keep) {
      await withClient(maintenance, (client) =>
        client.query(`drop database if exists "${targetName}" with (force)`),
      );
    }
  }
  if (failures.length > 0) {
    console.error(`Restore check FAILED:\n- ${failures.join('\n- ')}`);
    process.exit(1);
  }
  console.log(`Restore check passed: ${resolve(file as string)} restores into a working database.`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
