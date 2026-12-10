import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { APPEND_ONLY_TABLES, APP_ROLE_NAME, enforceRlsGuard, quoteIdent } from './rls';

export const MIGRATIONS_FOLDER = join(dirname(fileURLToPath(import.meta.url)), '..', 'drizzle');

export interface MigrateOptions {
  /** Connection string of a role allowed to change schema. Never the application role. */
  adminUrl: string;
  migrationsFolder?: string;
  appRole?: string;
}

export interface MigrateResult {
  applied: boolean;
  protectedTables: string[];
}

/**
 * Applies pending migrations, grants the application role data access (never schema access), and
 * runs the row-level security guard. Safe to run repeatedly.
 */
export async function runMigrations(options: MigrateOptions): Promise<MigrateResult> {
  const folder = options.migrationsFolder ?? MIGRATIONS_FOLDER;
  const role = quoteIdent(options.appRole ?? APP_ROLE_NAME);
  const client = new pg.Client({ connectionString: options.adminUrl });
  await client.connect();
  try {
    const hasMigrations = existsSync(join(folder, 'meta', '_journal.json'));
    if (hasMigrations) {
      await migrate(drizzle(client), { migrationsFolder: folder });
    }

    await client.query(`grant usage on schema public to ${role}`);
    await client.query(
      `grant select, insert, update, delete on all tables in schema public to ${role}`,
    );
    await client.query(`grant usage, select on all sequences in schema public to ${role}`);
    for (const table of APPEND_ONLY_TABLES) {
      const exists = await client.query('select to_regclass($1) as oid', [`public.${table}`]);
      if ((exists.rows[0] as { oid: string | null }).oid) {
        await client.query(
          `revoke update, delete, truncate on public.${quoteIdent(table)} from ${role}`,
        );
      }
    }

    const guard = await enforceRlsGuard(client);
    return { applied: hasMigrations, protectedTables: guard.tables };
  } finally {
    await client.end();
  }
}
