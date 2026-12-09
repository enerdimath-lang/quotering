/**
 * One-time local setup: creates the application role and the development and test databases.
 * Uses the privileged connection from DATABASE_ADMIN_URL. Safe to run again.
 *
 * It only ever creates the role and databases named in `.env`; it does not touch other databases
 * on the server.
 */
import pg from 'pg';
import { loadRootEnv, requireEnv } from './env';

loadRootEnv();

const ident = (name: string) => `"${name.replace(/"/g, '""')}"`;

async function main(): Promise<void> {
  const app = new URL(requireEnv('DATABASE_URL'));
  const admin = new URL(requireEnv('DATABASE_ADMIN_URL'));
  const testApp = process.env.TEST_DATABASE_URL ? new URL(process.env.TEST_DATABASE_URL) : null;

  const appRole = decodeURIComponent(app.username);
  const appPassword = decodeURIComponent(app.password);
  const databases = [app.pathname.slice(1), testApp?.pathname.slice(1)].filter(
    (name): name is string => Boolean(name),
  );

  if (appRole === decodeURIComponent(admin.username)) {
    throw new Error('DATABASE_URL must use a different role than DATABASE_ADMIN_URL');
  }

  const maintenance = new URL(admin.toString());
  maintenance.pathname = '/postgres';
  const client = new pg.Client({ connectionString: maintenance.toString() });
  await client.connect();
  try {
    const role = await client.query(
      'select rolsuper, rolbypassrls from pg_roles where rolname = $1',
      [appRole],
    );
    const passwordLiteral = client.escapeLiteral(appPassword);
    if (role.rowCount === 0) {
      await client.query(
        `create role ${ident(appRole)} login password ${passwordLiteral} nosuperuser nocreatedb nocreaterole nobypassrls`,
      );
      console.log(`Created role ${appRole}`);
    } else {
      await client.query(
        `alter role ${ident(appRole)} login password ${passwordLiteral} nosuperuser nocreatedb nocreaterole nobypassrls`,
      );
      console.log(`Role ${appRole} already exists; password and attributes refreshed`);
    }

    for (const name of databases) {
      const exists = await client.query('select 1 from pg_database where datname = $1', [name]);
      if (exists.rowCount === 0) {
        await client.query(`create database ${ident(name)}`);
        console.log(`Created database ${name}`);
      } else {
        console.log(`Database ${name} already exists`);
      }
      await client.query(`revoke all on database ${ident(name)} from public`);
      await client.query(`grant connect on database ${ident(name)} to ${ident(appRole)}`);
    }
  } finally {
    await client.end();
  }

  // The application role must not be able to create objects in the public schema.
  for (const name of databases) {
    const url = new URL(admin.toString());
    url.pathname = `/${name}`;
    const db = new pg.Client({ connectionString: url.toString() });
    await db.connect();
    try {
      await db.query('revoke create on schema public from public');
      await db.query(`grant usage on schema public to ${ident(appRole)}`);
    } finally {
      await db.end();
    }
  }
  console.log('Database setup complete. Next: npm run db:migrate');
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
