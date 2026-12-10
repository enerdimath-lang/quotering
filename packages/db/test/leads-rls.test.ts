import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDatabase,
  createPool,
  eq,
  newId,
  schema,
  withScope,
  withTenant,
  type Database,
} from '../src/index';
import { testUrls, withAdmin } from '../src/testing';

const { tenants, contacts, contactIdentities, leads, timelineEvents, duplicateCandidates } = schema;

const UTM = { source: null, medium: null, campaign: null, term: null, content: null };
const side = () => ({
  tenant: newId(),
  slug: '',
  contact: newId(),
  second: newId(),
  lead: newId(),
});
const a = side();
const b = side();
const suspended = { tenant: newId(), slug: '' };

let pool: pg.Pool;
let db: Database;

beforeAll(async () => {
  pool = createPool(testUrls().appUrl, { max: 3 });
  db = createDatabase(pool);
  await withAdmin(async (admin) => {
    for (const s of [a, b]) {
      s.slug = `leads-${s.tenant.slice(-12)}`;
      await admin.query('insert into tenants (id, name, slug) values ($1, $2, $3)', [
        s.tenant,
        `Leads ${s.slug}`,
        s.slug,
      ]);
      for (const [id, name] of [
        [s.contact, 'First Person'],
        [s.second, 'Second Person'],
      ]) {
        await admin.query(
          'insert into contacts (id, tenant_id, name, name_key) values ($1, $2, $3, lower($3))',
          [id, s.tenant, name],
        );
      }
      await admin.query(
        `insert into leads (id, tenant_id, contact_id, source, utm) values ($1, $2, $3, 'web_form', $4)`,
        [s.lead, s.tenant, s.contact, JSON.stringify(UTM)],
      );
    }
    suspended.slug = `leads-${suspended.tenant.slice(-12)}`;
    await admin.query(
      "insert into tenants (id, name, slug, status) values ($1, 'Suspended', $2, 'suspended')",
      [suspended.tenant, suspended.slug],
    );
  });
});

afterAll(async () => {
  await pool.end();
});

type TenantTx = Parameters<Parameters<typeof withTenant>[2]>[0];
async function refused(run: (tx: TenantTx) => Promise<unknown>) {
  await expect(withTenant(db, a.tenant, run)).rejects.toThrow();
}

describe('lead tables under row-level security', () => {
  it('show nothing to a connection with no scope', async () => {
    expect(await db.select().from(contacts)).toEqual([]);
    expect(await db.select().from(leads)).toEqual([]);
    expect(await db.select().from(timelineEvents)).toEqual([]);
  });

  it('show a business only its own contacts and leads', async () => {
    await withTenant(db, a.tenant, async (tx) => {
      const people = await tx.select().from(contacts);
      expect(people.map((row) => row.id).sort()).toEqual([a.contact, a.second].sort());
      expect((await tx.select().from(leads)).map((row) => row.id)).toEqual([a.lead]);
    });
  });

  it("cannot change another business's lead", async () => {
    await withTenant(db, a.tenant, async (tx) => {
      const changed = await tx
        .update(leads)
        .set({ status: 'won' })
        .where(eq(leads.id, b.lead))
        .returning({ id: leads.id });
      expect(changed).toEqual([]);
    });
  });

  it("cannot attach its own lead, identity or history to another business's contact", async () => {
    await refused((tx) =>
      tx.insert(leads).values({
        id: newId(),
        tenantId: a.tenant,
        contactId: b.contact,
        source: 'web_form',
        utm: UTM,
      }),
    );
    await refused((tx) =>
      tx.insert(contactIdentities).values({
        id: newId(),
        tenantId: a.tenant,
        contactId: b.contact,
        kind: 'phone',
        value: '+14155550123',
      }),
    );
    await refused((tx) =>
      tx.insert(timelineEvents).values({
        id: newId(),
        tenantId: a.tenant,
        contactId: a.contact,
        leadId: b.lead,
        type: 'note_added',
      }),
    );
    await refused((tx) =>
      tx.update(leads).set({ contactId: b.contact }).where(eq(leads.id, a.lead)),
    );
    await refused((tx) =>
      tx.update(contacts).set({ mergedIntoId: b.contact }).where(eq(contacts.id, a.contact)),
    );
  });

  it('cannot plant a contact in another business', async () => {
    await refused((tx) =>
      tx
        .insert(contacts)
        .values({ id: newId(), tenantId: b.tenant, name: 'Planted', nameKey: 'planted' }),
    );
  });
});

describe('lead constraints', () => {
  it('refuse malformed phone numbers and emails', async () => {
    const identity = (kind: 'phone' | 'email', value: string) => ({
      id: newId(),
      tenantId: a.tenant,
      contactId: a.contact,
      kind,
      value,
    });
    await refused((tx) => tx.insert(contactIdentities).values(identity('phone', '4155550123')));
    await refused((tx) =>
      tx.insert(contactIdentities).values(identity('phone', '+1 415 555 0123')),
    );
    await refused((tx) =>
      tx.insert(contactIdentities).values(identity('email', 'Mixed@Example.test')),
    );
    await refused((tx) => tx.insert(contactIdentities).values(identity('email', 'no-at-sign')));
    await withTenant(db, a.tenant, async (tx) => {
      await tx
        .insert(contactIdentities)
        .values([identity('phone', '+14155550123'), identity('email', 'ok@example.test')]);
    });
  });

  it('refuse an unknown status or source, and a lost reason on a lead that is not lost', async () => {
    const lead = (fields: Partial<typeof leads.$inferInsert>) => ({
      id: newId(),
      tenantId: a.tenant,
      contactId: a.contact,
      source: 'web_form' as const,
      utm: UTM,
      ...fields,
    });
    await refused((tx) => tx.insert(leads).values(lead({ status: 'archived' as never })));
    await refused((tx) => tx.insert(leads).values(lead({ source: 'carrier_pigeon' as never })));
    await refused((tx) => tx.insert(leads).values(lead({ lostReason: 'Too far' })));
  });

  it('allow one lead per request key in a business, and the same key in another', async () => {
    const key = `key_${newId().replace(/-/g, '')}`;
    const lead = (tenantId: string, contactId: string) => ({
      id: newId(),
      tenantId,
      contactId,
      source: 'web_form' as const,
      utm: UTM,
      idempotencyKey: key,
    });
    await withTenant(db, a.tenant, (tx) => tx.insert(leads).values(lead(a.tenant, a.contact)));
    await refused((tx) => tx.insert(leads).values(lead(a.tenant, a.contact)));
    await withTenant(db, b.tenant, (tx) => tx.insert(leads).values(lead(b.tenant, b.contact)));
  });

  it('store a possible duplicate once, in a fixed order, and never a contact with itself', async () => {
    const [low, high] = [a.contact, a.second].sort() as [string, string];
    const pair = (contactAId: string, contactBId: string) => ({
      id: newId(),
      tenantId: a.tenant,
      contactAId,
      contactBId,
      reason: 'same_name_and_postal_code' as const,
    });
    await withTenant(db, a.tenant, (tx) => tx.insert(duplicateCandidates).values(pair(low, high)));
    await refused((tx) => tx.insert(duplicateCandidates).values(pair(low, high)));
    await refused((tx) => tx.insert(duplicateCandidates).values(pair(high, low)));
    await refused((tx) => tx.insert(duplicateCandidates).values(pair(low, low)));
    await refused((tx) => tx.insert(duplicateCandidates).values(pair(low, b.contact)));
  });

  it('refuse a contact merged into itself', async () => {
    await refused((tx) =>
      tx.update(contacts).set({ mergedIntoId: a.contact }).where(eq(contacts.id, a.contact)),
    );
  });
});

describe('finding a business by its public slug', () => {
  it('reveals that one active business and nothing else', async () => {
    await withScope(db, { publicSlug: a.slug }, async (tx) => {
      const rows = await tx.select({ id: tenants.id }).from(tenants);
      expect(rows).toEqual([{ id: a.tenant }]);
      // The slug opens the business's name, not its data.
      expect(await tx.select().from(contacts)).toEqual([]);
      expect(await tx.select().from(leads)).toEqual([]);
    });
  });

  it('cannot be used to change the business', async () => {
    await withScope(db, { publicSlug: a.slug }, async (tx) => {
      const changed = await tx
        .update(tenants)
        .set({ name: 'Taken over' })
        .where(eq(tenants.id, a.tenant))
        .returning({ id: tenants.id });
      expect(changed).toEqual([]);
    });
  });

  it('reveals nothing for a suspended business or an unknown slug', async () => {
    for (const slug of [suspended.slug, 'no-such-business-anywhere']) {
      await withScope(db, { publicSlug: slug }, async (tx) => {
        expect(await tx.select({ id: tenants.id }).from(tenants)).toEqual([]);
      });
    }
  });

  it('refuses a slug that is not shaped like one', async () => {
    for (const slug of ['', 'UPPER', "a' or '1'='1", 'has space']) {
      await expect(
        withScope(db, { publicSlug: slug }, (tx) => tx.select().from(tenants)),
      ).rejects.toThrow('A valid slug is required');
    }
  });
});
