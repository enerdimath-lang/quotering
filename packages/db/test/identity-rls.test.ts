import { createHash } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDatabase,
  createPool,
  eq,
  newId,
  schema,
  withPlatform,
  withScope,
  withTenant,
  withUser,
  type Database,
} from '../src/index';
import { testUrls, withAdmin } from '../src/testing';

const { tenants, memberships, invitations, auditEvents } = schema;

// Two businesses, one person in each, one pending invitation and one audit event in each.
const a = { tenant: newId(), user: newId(), membership: newId(), invitation: newId() };
const b = { tenant: newId(), user: newId(), membership: newId(), invitation: newId() };
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const tokenA = hash(`token-${a.invitation}`);
const tokenB = hash(`token-${b.invitation}`);

let pool: pg.Pool;
let db: Database;

beforeAll(async () => {
  pool = createPool(testUrls().appUrl, { max: 3 });
  db = createDatabase(pool);
  await withAdmin(async (admin) => {
    for (const [side, token] of [
      [a, tokenA],
      [b, tokenB],
    ] as const) {
      const tag = side.tenant.slice(-12);
      await admin.query(
        "insert into users (id, email, name, password_hash) values ($1, $2, 'Rls Test', 'x')",
        [side.user, `rls-${tag}@example.test`],
      );
      await admin.query('insert into tenants (id, name, slug) values ($1, $2, $3)', [
        side.tenant,
        `Rls ${tag}`,
        `rls-${tag}`,
      ]);
      await admin.query(
        "insert into memberships (id, tenant_id, user_id, role) values ($1, $2, $3, 'owner')",
        [side.membership, side.tenant, side.user],
      );
      await admin.query(
        `insert into invitations (id, tenant_id, email, role, token_hash, expires_at)
         values ($1, $2, $3, 'analyst', $4, now() + interval '1 day')`,
        [side.invitation, side.tenant, `invitee-${tag}@example.test`, token],
      );
      await admin.query(
        "insert into audit_events (id, tenant_id, actor_user_id, action) values ($1, $2, $3, 'test.seed')",
        [newId(), side.tenant, side.user],
      );
    }
  });
});

afterAll(async () => {
  await pool.end();
});

const ids = (rows: Array<{ id: string }>) => rows.map((row) => row.id);
const ours = [a.tenant, b.tenant];

describe('identity tables under row-level security', () => {
  it('show nothing to a connection with no scope', async () => {
    expect(await db.select().from(tenants)).toEqual([]);
    expect(await db.select().from(memberships)).toEqual([]);
    expect(await db.select().from(invitations)).toEqual([]);
    expect(await db.select().from(auditEvents)).toEqual([]);
  });

  it('show a tenant scope only its own business, members, invitations and audit events', async () => {
    await withTenant(db, a.tenant, async (tx) => {
      expect(ids(await tx.select().from(tenants))).toEqual([a.tenant]);
      expect(ids(await tx.select().from(memberships))).toEqual([a.membership]);
      expect(ids(await tx.select().from(invitations))).toEqual([a.invitation]);
      const events = await tx.select().from(auditEvents);
      expect(events.length).toBeGreaterThan(0);
      expect(events.every((event) => event.tenantId === a.tenant)).toBe(true);
    });
  });

  it('refuse writes that reach into another business', async () => {
    await withTenant(db, a.tenant, async (tx) => {
      const renamed = await tx
        .update(tenants)
        .set({ name: 'Taken over' })
        .where(eq(tenants.id, b.tenant))
        .returning({ id: tenants.id });
      expect(renamed).toEqual([]);
      const promoted = await tx
        .update(memberships)
        .set({ role: 'owner' })
        .where(eq(memberships.id, b.membership))
        .returning({ id: memberships.id });
      expect(promoted).toEqual([]);
      const removed = await tx
        .delete(invitations)
        .where(eq(invitations.id, b.invitation))
        .returning({ id: invitations.id });
      expect(removed).toEqual([]);
    });
    await expect(
      withTenant(db, a.tenant, (tx) =>
        tx
          .insert(memberships)
          .values({ id: newId(), tenantId: b.tenant, userId: a.user, role: 'owner' }),
      ),
    ).rejects.toThrow();
    await expect(
      withTenant(db, a.tenant, (tx) =>
        tx.insert(auditEvents).values({ id: newId(), tenantId: b.tenant, action: 'forged' }),
      ),
    ).rejects.toThrow();
  });

  it('let a signed-in user read only their own memberships and businesses, and change neither', async () => {
    await withUser(db, a.user, async (tx) => {
      expect(ids(await tx.select().from(memberships))).toEqual([a.membership]);
      expect(ids(await tx.select().from(tenants))).toEqual([a.tenant]);
      expect(await tx.select().from(invitations)).toEqual([]);
      expect(await tx.select().from(auditEvents)).toEqual([]);

      const promoted = await tx
        .update(memberships)
        .set({ role: 'admin' })
        .where(eq(memberships.id, a.membership))
        .returning({ id: memberships.id });
      expect(promoted).toEqual([]);
      const renamed = await tx
        .update(tenants)
        .set({ name: 'Renamed without a tenant scope' })
        .where(eq(tenants.id, a.tenant))
        .returning({ id: tenants.id });
      expect(renamed).toEqual([]);
    });
    await expect(
      withUser(db, a.user, (tx) =>
        tx
          .insert(memberships)
          .values({ id: newId(), tenantId: b.tenant, userId: a.user, role: 'owner' }),
      ),
    ).rejects.toThrow();
  });

  it('let an invitation token read exactly one invitation and nothing else', async () => {
    await withScope(db, { inviteTokenHash: tokenA }, async (tx) => {
      expect(ids(await tx.select().from(invitations))).toEqual([a.invitation]);
      expect(await tx.select().from(tenants)).toEqual([]);
      expect(await tx.select().from(memberships)).toEqual([]);
      const claimed = await tx
        .update(invitations)
        .set({ acceptedAt: new Date() })
        .where(eq(invitations.id, a.invitation))
        .returning({ id: invitations.id });
      expect(claimed).toEqual([]);
    });
    await withScope(db, { inviteTokenHash: hash('a guess') }, async (tx) => {
      expect(await tx.select().from(invitations)).toEqual([]);
    });
  });

  it('show the platform scope every business', async () => {
    await withPlatform(db, async (tx) => {
      const seen = ids(await tx.select().from(tenants));
      expect(seen).toEqual(expect.arrayContaining(ours));
      const members = ids(await tx.select().from(memberships));
      expect(members).toEqual(expect.arrayContaining([a.membership, b.membership]));
    });
  });

  it('do not carry a scope over to the next use of the connection', async () => {
    const single = createPool(testUrls().appUrl, { max: 1 });
    try {
      const one = createDatabase(single);
      await withPlatform(one, (tx) => tx.select().from(tenants));
      await withTenant(one, a.tenant, (tx) => tx.select().from(tenants));
      expect(await one.select().from(tenants)).toEqual([]);
      expect(await one.select().from(memberships)).toEqual([]);
    } finally {
      await single.end();
    }
  });
});
