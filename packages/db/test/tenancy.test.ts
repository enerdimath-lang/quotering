import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  APP_ROLE_NAME,
  createDatabase,
  createPool,
  enforceRlsGuard,
  newId,
  sql,
  TENANT_MATCH_SQL,
  withPlatform,
  withTenant,
  type Database,
} from '../src/index';
import { testUrls, withAdmin } from '../src/testing';

// A throwaway tenant-owned table protected exactly as real tables are.
const table = `rls_probe_${randomBytes(4).toString('hex')}`;
const tenantA = newId();
const tenantB = newId();

let pool: pg.Pool;
let db: Database;

const rows = async <T>(tx: { execute: Database['execute'] }, query: ReturnType<typeof sql>) =>
  (await tx.execute(query)).rows as T[];

beforeAll(async () => {
  await withAdmin(async (admin) => {
    await admin.query(
      `create table public.${table} (id uuid primary key, tenant_id uuid not null, note text not null)`,
    );
    await admin.query(`alter table public.${table} enable row level security`);
    await admin.query(
      `create policy tenant_isolation on public.${table} for all to ${APP_ROLE_NAME}
         using (${TENANT_MATCH_SQL}) with check (${TENANT_MATCH_SQL})`,
    );
    await admin.query(
      `grant select, insert, update, delete on public.${table} to ${APP_ROLE_NAME}`,
    );
    await admin.query(`insert into public.${table} values ($1, $2, 'a-1'), ($3, $4, 'b-1')`, [
      newId(),
      tenantA,
      newId(),
      tenantB,
    ]);
  });
  // One connection, so a leaked setting would be visible to the next query.
  pool = createPool(testUrls().appUrl, { max: 1 });
  db = createDatabase(pool);
});

afterAll(async () => {
  await pool.end();
  await withAdmin((admin) => admin.query(`drop table if exists public.${table}`));
});

describe('application role', () => {
  it('is not a superuser and cannot bypass row-level security', async () => {
    const result = await pool.query(
      'select rolsuper, rolbypassrls, rolcreatedb, rolcreaterole from pg_roles where rolname = current_user',
    );
    expect(result.rows[0]).toEqual({
      rolsuper: false,
      rolbypassrls: false,
      rolcreatedb: false,
      rolcreaterole: false,
    });
  });

  it('cannot change schema or policies', async () => {
    await expect(pool.query('create table public.should_not_exist (id int)')).rejects.toThrow(
      /permission denied/,
    );
    await expect(
      pool.query(`alter table public.${table} disable row level security`),
    ).rejects.toThrow(/must be owner/);
    await expect(pool.query(`drop policy tenant_isolation on public.${table}`)).rejects.toThrow(
      /must be owner/,
    );
  });
});

describe('tenant isolation', () => {
  it('shows no rows when no tenant is set', async () => {
    const result = await pool.query(`select * from public.${table}`);
    expect(result.rows).toHaveLength(0);
  });

  it('refuses writes when no tenant is set', async () => {
    await expect(
      pool.query(`insert into public.${table} values ($1, $2, 'x')`, [newId(), tenantA]),
    ).rejects.toThrow(/row-level security/);
  });

  it('shows a tenant only its own rows', async () => {
    const seenByA = await withTenant(db, tenantA, (tx) =>
      rows<{ note: string }>(tx, sql.raw(`select note from public.${table}`)),
    );
    const seenByB = await withTenant(db, tenantB, (tx) =>
      rows<{ note: string }>(tx, sql.raw(`select note from public.${table}`)),
    );
    expect(seenByA.map((r) => r.note)).toEqual(['a-1']);
    expect(seenByB.map((r) => r.note)).toEqual(['b-1']);
  });

  it('refuses to write a row for another tenant', async () => {
    await expect(
      withTenant(db, tenantA, (tx) =>
        tx.execute(
          sql`insert into ${sql.identifier(table)} values (${newId()}, ${tenantB}, 'forged')`,
        ),
      ),
    ).rejects.toThrow();
    const seenByB = await withTenant(db, tenantB, (tx) =>
      rows<{ note: string }>(tx, sql.raw(`select note from public.${table}`)),
    );
    expect(seenByB.map((r) => r.note)).toEqual(['b-1']);
  });

  it("cannot update, re-assign or delete another tenant's rows", async () => {
    const updated = await withTenant(db, tenantA, (tx) =>
      tx.execute(sql.raw(`update public.${table} set note = 'hacked' where note = 'b-1'`)),
    );
    expect(updated.rowCount).toBe(0);

    const deleted = await withTenant(db, tenantA, (tx) =>
      tx.execute(sql.raw(`delete from public.${table} where note = 'b-1'`)),
    );
    expect(deleted.rowCount).toBe(0);

    // Moving your own row into another tenant is also refused.
    await expect(
      withTenant(db, tenantA, (tx) =>
        tx.execute(sql`update ${sql.identifier(table)} set tenant_id = ${tenantB}`),
      ),
    ).rejects.toThrow();

    const stillThere = await withAdmin((admin) =>
      admin.query(`select note from public.${table} where tenant_id = $1`, [tenantB]),
    );
    expect(stillThere.rows).toEqual([{ note: 'b-1' }]);
  });

  it('clears the tenant when the transaction ends, on success and on failure', async () => {
    await withTenant(db, tenantA, async () => undefined);
    const afterCommit = await pool.query("select current_setting('app.tenant_id', true) as t");
    expect(afterCommit.rows[0].t ?? '').toBe('');

    await expect(
      withTenant(db, tenantA, async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    const afterRollback = await pool.query("select current_setting('app.tenant_id', true) as t");
    expect(afterRollback.rows[0].t ?? '').toBe('');
    expect((await pool.query(`select * from public.${table}`)).rows).toHaveLength(0);
  });

  it('rolls back everything when the callback throws', async () => {
    await expect(
      withTenant(db, tenantA, async (tx) => {
        await tx.execute(
          sql`insert into ${sql.identifier(table)} values (${newId()}, ${tenantA}, 'temp')`,
        );
        throw new Error('abort');
      }),
    ).rejects.toThrow('abort');
    const seen = await withTenant(db, tenantA, (tx) =>
      rows<{ note: string }>(tx, sql.raw(`select note from public.${table}`)),
    );
    expect(seen.map((r) => r.note)).toEqual(['a-1']);
  });

  it('rejects a tenant id that is not a UUID', async () => {
    await expect(withTenant(db, "x'; drop table users; --", async () => 1)).rejects.toThrow(
      /valid tenant id/,
    );
    await expect(withTenant(db, '', async () => 1)).rejects.toThrow(/valid tenant id/);
  });

  it('does not let platform scope read a table whose policy is tenant-only', async () => {
    const seen = await withPlatform(db, (tx) => rows(tx, sql.raw(`select * from public.${table}`)));
    expect(seen).toHaveLength(0);
  });
});

describe('row-level security guard', () => {
  it('accepts protected tables and forces the policy on the owner too', async () => {
    const forced = await withAdmin(async (admin) => {
      const result = await enforceRlsGuard(admin);
      expect(result.tables).toContain(table);
      const check = await admin.query(
        'select relforcerowsecurity from pg_class where relname = $1',
        [table],
      );
      return check.rows[0].relforcerowsecurity as boolean;
    });
    expect(forced).toBe(true);
  });

  it('fails when a table with tenant_id has no policy', async () => {
    const bare = `rls_bare_${randomBytes(4).toString('hex')}`;
    await withAdmin(async (admin) => {
      // In a transaction that is rolled back, so the unprotected table never exists for anyone else.
      await admin.query('begin');
      try {
        await admin.query(`create table public.${bare} (id uuid primary key, tenant_id uuid)`);
        await expect(enforceRlsGuard(admin)).rejects.toThrow(new RegExp(bare));
      } finally {
        await admin.query('rollback');
      }
    });
  });
});
