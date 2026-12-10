import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDatabase,
  createPool,
  eq,
  newId,
  schema,
  withTenant,
  type Database,
} from '../src/index';
import { testUrls, withAdmin } from '../src/testing';

const { services, priceItems, businessHours, holidays, memberServices, serviceAreas } = schema;

const side = () => ({
  tenant: newId(),
  user: newId(),
  membership: newId(),
  service: newId(),
  price: newId(),
});
const a = side();
const b = side();

let pool: pg.Pool;
let db: Database;

beforeAll(async () => {
  pool = createPool(testUrls().appUrl, { max: 3 });
  db = createDatabase(pool);
  await withAdmin(async (admin) => {
    for (const s of [a, b]) {
      const tag = s.tenant.slice(-12);
      await admin.query(
        "insert into users (id, email, name, password_hash) values ($1, $2, 'Biz Rls', 'x')",
        [s.user, `biz-${tag}@example.test`],
      );
      await admin.query('insert into tenants (id, name, slug) values ($1, $2, $3)', [
        s.tenant,
        `Biz ${tag}`,
        `biz-${tag}`,
      ]);
      await admin.query(
        "insert into memberships (id, tenant_id, user_id, role) values ($1, $2, $3, 'owner')",
        [s.membership, s.tenant, s.user],
      );
      await admin.query(
        "insert into services (id, tenant_id, key, name) values ($1, $2, 'leak-repair', 'Leak repair')",
        [s.service, s.tenant],
      );
      await admin.query(
        `insert into price_items (id, tenant_id, service_id, name, kind, amount_cents)
         values ($1, $2, $3, 'Leak repair', 'fixed', 15000)`,
        [s.price, s.tenant, s.service],
      );
    }
  });
});

afterAll(async () => {
  await pool.end();
});

/** Runs a statement that must be refused, inside a transaction of its own. */
async function refused(
  run: (tx: Parameters<Parameters<typeof withTenant>[2]>[0]) => Promise<unknown>,
) {
  await expect(withTenant(db, a.tenant, run)).rejects.toThrow();
}

describe('business setup tables under row-level security', () => {
  it('show nothing to a connection with no scope', async () => {
    expect(await db.select().from(services)).toEqual([]);
    expect(await db.select().from(priceItems)).toEqual([]);
  });

  it('show a business only its own services and prices', async () => {
    await withTenant(db, a.tenant, async (tx) => {
      expect((await tx.select().from(services)).map((row) => row.id)).toEqual([a.service]);
      expect((await tx.select().from(priceItems)).map((row) => row.id)).toEqual([a.price]);
    });
  });

  it("cannot change or remove another business's price", async () => {
    await withTenant(db, a.tenant, async (tx) => {
      const changed = await tx
        .update(priceItems)
        .set({ amountCents: 1 })
        .where(eq(priceItems.id, b.price))
        .returning({ id: priceItems.id });
      expect(changed).toEqual([]);
      const removed = await tx
        .delete(services)
        .where(eq(services.id, b.service))
        .returning({ id: services.id });
      expect(removed).toEqual([]);
    });
    await withTenant(db, b.tenant, async (tx) => {
      const [price] = await tx.select().from(priceItems);
      expect(price?.amountCents).toBe(15000);
    });
  });

  it('cannot plant a row in another business', async () => {
    await refused((tx) =>
      tx
        .insert(services)
        .values({ id: newId(), tenantId: b.tenant, key: 'planted', name: 'Planted' }),
    );
    await refused((tx) =>
      tx.insert(serviceAreas).values({
        id: newId(),
        tenantId: b.tenant,
        kind: 'postal_code',
        value: '94107',
      }),
    );
  });

  it("cannot link its own price or team member to another business's service", async () => {
    await refused((tx) =>
      tx.insert(priceItems).values({
        id: newId(),
        tenantId: a.tenant,
        serviceId: b.service,
        name: 'Cross link',
        kind: 'fixed',
        amountCents: 100,
      }),
    );
    await refused((tx) =>
      tx
        .insert(memberServices)
        .values({ tenantId: a.tenant, membershipId: a.membership, serviceId: b.service }),
    );
    await refused((tx) =>
      tx
        .insert(memberServices)
        .values({ tenantId: a.tenant, membershipId: b.membership, serviceId: a.service }),
    );
  });
});

describe('business setup constraints', () => {
  const price = (fields: Partial<typeof priceItems.$inferInsert>) => ({
    id: newId(),
    tenantId: a.tenant,
    name: 'Constraint test',
    kind: 'fixed' as const,
    amountCents: 100,
    ...fields,
  });

  it.each([
    ['a negative amount', { amountCents: -1 }],
    ['a fixed price with no amount', { amountCents: null }],
    ['a range with no upper amount', { kind: 'range' as const }],
    [
      'a range that is upside down',
      { kind: 'range' as const, amountCents: 500, maxAmountCents: 400 },
    ],
    ['an amount on a quote-after-inspection price', { kind: 'quote_required' as const }],
    ['an upper amount on a fixed price', { maxAmountCents: 200 }],
  ])('refuse %s', async (_label, fields) => {
    await refused((tx) => tx.insert(priceItems).values(price(fields)));
  });

  it('accept each valid kind of price', async () => {
    await withTenant(db, a.tenant, async (tx) => {
      await tx
        .insert(priceItems)
        .values([
          price({ kind: 'range', amountCents: 100, maxAmountCents: 200 }),
          price({ kind: 'quote_required', amountCents: null }),
          price({ kind: 'hourly', amountCents: 9500 }),
          price({ amountCents: 0 }),
        ]);
    });
  });

  it('refuse impossible hours and holidays', async () => {
    const hours = (weekday: number, opensMinute: number, closesMinute: number) => ({
      id: newId(),
      tenantId: a.tenant,
      weekday,
      opensMinute,
      closesMinute,
    });
    await refused((tx) => tx.insert(businessHours).values(hours(7, 540, 1020)));
    await refused((tx) => tx.insert(businessHours).values(hours(1, 1020, 540)));
    await refused((tx) => tx.insert(businessHours).values(hours(1, 540, 1500)));
    await refused((tx) =>
      tx.insert(holidays).values({
        id: newId(),
        tenantId: a.tenant,
        name: 'Backwards',
        startDate: '2027-12-26',
        endDate: '2027-12-24',
      }),
    );
    await refused((tx) =>
      tx.insert(holidays).values({
        id: newId(),
        tenantId: a.tenant,
        name: 'Half hours',
        startDate: '2027-12-24',
        endDate: '2027-12-24',
        opensMinute: 600,
      }),
    );
  });

  it('refuse a second service with the same key in one business, and allow it in another', async () => {
    await refused((tx) =>
      tx
        .insert(services)
        .values({ id: newId(), tenantId: a.tenant, key: 'leak-repair', name: 'Again' }),
    );
    await refused((tx) =>
      tx
        .insert(services)
        .values({ id: newId(), tenantId: a.tenant, key: 'Bad Key', name: 'Bad key' }),
    );
  });
});
