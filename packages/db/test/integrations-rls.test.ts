import { createHash } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDatabase,
  createPool,
  newId,
  schema,
  withPlatform,
  withScope,
  withTenant,
  type Database,
} from '../src/index';
import { testUrls, withAdmin } from '../src/testing';

const {
  apiKeys,
  integrationConnections,
  outboundEvents,
  syncRecords,
  webhookDeliveries,
  webhookEndpoints,
} = schema;

const side = () => {
  const tenant = newId();
  return {
    tenant,
    key: newId(),
    keyHash: createHash('sha256').update(`key-${tenant}`).digest('hex'),
    endpoint: newId(),
    event: newId(),
    delivery: newId(),
    record: newId(),
  };
};
const a = side();
const b = side();

let pool: pg.Pool;
let db: Database;

beforeAll(async () => {
  pool = createPool(testUrls().appUrl, { max: 3 });
  db = createDatabase(pool);
  await withAdmin(async (admin) => {
    for (const s of [a, b]) {
      await admin.query('insert into tenants (id, name, slug) values ($1, $2, $3)', [
        s.tenant,
        'Links',
        `int-${s.tenant.slice(-12)}`,
      ]);
      await admin.query(
        "insert into integration_connections (tenant_id, provider, status, encrypted_tokens) values ($1, 'jobber', 'connected', 'v1:x:y:z')",
        [s.tenant],
      );
      await admin.query(
        "insert into sync_records (id, tenant_id, provider, entity, entity_id) values ($1, $2, 'jobber', 'lead', $3)",
        [s.record, s.tenant, newId()],
      );
      await admin.query(
        `insert into outbound_events (id, tenant_id, type, entity_id, data)
         values ($1, $2, 'lead.created', $3, '{}')`,
        [s.event, s.tenant, newId()],
      );
      await admin.query(
        `insert into webhook_endpoints (id, tenant_id, url, events, encrypted_secret)
         values ($1, $2, 'https://hooks.example.com/in', '["lead.created"]', 'v1:x:y:z')`,
        [s.endpoint, s.tenant],
      );
      await admin.query(
        `insert into webhook_deliveries (id, tenant_id, endpoint_id, event_id, event, payload)
         values ($1, $2, $3, $4, 'lead.created', '{}')`,
        [s.delivery, s.tenant, s.endpoint, s.event],
      );
      await admin.query(
        `insert into api_keys (id, tenant_id, name, prefix, key_hash, scopes)
         values ($1, $2, 'Server', 'qr_live_abcd', $3, '["leads:read"]')`,
        [s.key, s.tenant, s.keyHash],
      );
    }
  });
});

afterAll(async () => {
  await withAdmin(async (admin) => {
    await admin.query('delete from tenants where id = any($1)', [[a.tenant, b.tenant]]);
  });
  await pool.end();
});

const tables = [
  integrationConnections,
  syncRecords,
  outboundEvents,
  webhookEndpoints,
  webhookDeliveries,
  apiKeys,
] as const;

describe('integration tables', () => {
  it('show each business only its own rows', async () => {
    for (const table of tables) {
      const rows = await withTenant(db, a.tenant, (tx) => tx.select().from(table));
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((row) => row.tenantId === a.tenant)).toBe(true);
    }
  });

  it('show nothing without a business', async () => {
    for (const table of tables) {
      expect(await withScope(db, {}, (tx) => tx.select().from(table))).toEqual([]);
    }
  });

  it('refuse a row written for another business', async () => {
    await expect(
      withTenant(db, a.tenant, (tx) =>
        tx.insert(syncRecords).values({
          id: newId(),
          tenantId: b.tenant,
          provider: 'jobber',
          entity: 'lead',
          entityId: newId(),
        }),
      ),
    ).rejects.toThrow();
  });

  it('refuse a delivery that points at another business’s address or event', async () => {
    await expect(
      withTenant(db, a.tenant, (tx) =>
        tx.insert(webhookDeliveries).values({
          id: newId(),
          tenantId: a.tenant,
          endpointId: b.endpoint,
          eventId: a.event,
          event: 'lead.created',
          payload: {},
        }),
      ),
    ).rejects.toThrow();
    await expect(
      withTenant(db, a.tenant, (tx) =>
        tx.insert(webhookDeliveries).values({
          id: newId(),
          tenantId: a.tenant,
          endpointId: a.endpoint,
          eventId: b.event,
          event: 'lead.created',
          payload: {},
        }),
      ),
    ).rejects.toThrow();
  });

  it('let the dispatcher see waiting events across businesses, and nothing else', async () => {
    const events = await withPlatform(db, (tx) => tx.select().from(outboundEvents));
    const mine = events.filter((event) => [a.tenant, b.tenant].includes(event.tenantId));
    expect(mine).toHaveLength(2);
    expect(await withPlatform(db, (tx) => tx.select().from(syncRecords))).toEqual([]);
    expect(await withPlatform(db, (tx) => tx.select().from(apiKeys))).toEqual([]);
  });

  it('let a presented key hash find its one key, read-only', async () => {
    const found = await withScope(db, { apiKeyHash: a.keyHash }, (tx) => tx.select().from(apiKeys));
    expect(found.map((row) => row.id)).toEqual([a.key]);
    const changed = await withScope(db, { apiKeyHash: a.keyHash }, (tx) =>
      tx.update(apiKeys).set({ name: 'Taken' }).returning({ id: apiKeys.id }),
    );
    expect(changed).toEqual([]);
    expect(
      await withScope(db, { apiKeyHash: a.keyHash }, (tx) => tx.select().from(webhookEndpoints)),
    ).toEqual([]);
    await expect(withScope(db, { apiKeyHash: 'not-a-hash' }, async () => null)).rejects.toThrow(
      /valid key hash/,
    );
  });

  it('do not carry a key hash into the next transaction', async () => {
    await withScope(db, { apiKeyHash: a.keyHash }, async () => null);
    expect(await withScope(db, {}, (tx) => tx.select().from(apiKeys))).toEqual([]);
  });
});
