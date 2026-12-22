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

const {
  phoneNumbers,
  calls,
  conversations,
  emergencyAlerts,
  messages,
  messageDeliveries,
  suppressions,
  webhookEvents,
  contacts,
} = schema;

let seed = Math.floor(Math.random() * 800000);
const phone = () => `+1737${String(2000000 + (seed += 1)).padStart(7, '0')}`;

const side = () => ({
  tenant: newId(),
  number: phone(),
  numberId: newId(),
  contact: newId(),
  call: newId(),
  conversation: newId(),
  message: newId(),
  customer: phone(),
  eventId: `CA${newId()}`,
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
      await admin.query('insert into tenants (id, name, slug) values ($1, $2, $3)', [
        s.tenant,
        'Telephony',
        `tel-${s.tenant.slice(-12)}`,
      ]);
      await admin.query(
        "insert into phone_numbers (id, tenant_id, number, label) values ($1, $2, $3, 'Main')",
        [s.numberId, s.tenant, s.number],
      );
      await admin.query(
        "insert into contacts (id, tenant_id, name, name_key) values ($1, $2, 'Caller', 'caller')",
        [s.contact, s.tenant],
      );
      await admin.query(
        `insert into calls (id, tenant_id, phone_number_id, provider, provider_call_id, from_number, to_number, status)
         values ($1, $2, $3, 'twilio', $4, $5, $6, 'missed')`,
        [s.call, s.tenant, s.numberId, s.eventId, s.customer, s.number],
      );
      await admin.query(
        `insert into conversations (id, tenant_id, phone_number_id, contact_id, channel, address)
         values ($1, $2, $3, $4, 'sms', $5)`,
        [s.conversation, s.tenant, s.numberId, s.contact, s.customer],
      );
      await admin.query(
        'insert into emergency_alerts (id, tenant_id, conversation_id) values ($1, $2, $3)',
        [newId(), s.tenant, s.conversation],
      );
      await admin.query(
        `insert into messages (id, tenant_id, conversation_id, direction, author, body, purpose, status, call_id)
         values ($1, $2, $3, 'outbound', 'system', 'Sorry we missed you', 'missed_call_reply', 'sent', $4)`,
        [s.message, s.tenant, s.conversation, s.call],
      );
      await admin.query(
        "insert into message_deliveries (id, tenant_id, message_id, provider_status) values ($1, $2, $3, 'delivered')",
        [newId(), s.tenant, s.message],
      );
      await admin.query(
        "insert into suppressions (id, tenant_id, channel, address, reason) values ($1, $2, 'sms', $3, 'manual')",
        [newId(), s.tenant, s.customer],
      );
      await admin.query(
        "insert into webhook_events (id, tenant_id, provider, external_event_id, kind) values ($1, $2, 'twilio', $3, 'call.incoming')",
        [newId(), s.tenant, `${s.eventId}:incoming`],
      );
    }
  });
});

afterAll(async () => {
  await withAdmin((admin) =>
    admin.query('delete from tenants where id = any($1::uuid[])', [[a.tenant, b.tenant]]),
  );
  await pool.end();
});

const TABLES = [
  ['phone_numbers', phoneNumbers],
  ['calls', calls],
  ['conversations', conversations],
  ['emergency_alerts', emergencyAlerts],
  ['messages', messages],
  ['message_deliveries', messageDeliveries],
  ['suppressions', suppressions],
  ['webhook_events', webhookEvents],
] as const;

describe('telephony tables', () => {
  it.each(TABLES)('%s shows a business only its own rows', async (_name, table) => {
    const rows = await withTenant(db, a.tenant, (tx) => tx.select().from(table));
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => row.tenantId === a.tenant)).toBe(true);
  });

  it.each(TABLES)('%s shows nothing without a tenant', async (_name, table) => {
    const rows = await withScope(db, {}, (tx) => tx.select().from(table));
    expect(rows).toHaveLength(0);
  });

  it('refuses a row written for another business', async () => {
    await expect(
      withTenant(db, a.tenant, (tx) =>
        tx.insert(suppressions).values({
          id: newId(),
          tenantId: b.tenant,
          channel: 'sms',
          address: phone(),
          reason: 'manual',
        }),
      ),
    ).rejects.toThrow();
    await expect(
      withTenant(db, a.tenant, (tx) =>
        tx.insert(webhookEvents).values({
          id: newId(),
          tenantId: b.tenant,
          provider: 'twilio',
          externalEventId: `CA${newId()}`,
          kind: 'call.incoming',
        }),
      ),
    ).rejects.toThrow();
  });

  it("cannot change or delete another business's rows", async () => {
    const updated = await withTenant(db, a.tenant, (tx) =>
      tx.update(messages).set({ body: 'changed' }).where(eq(messages.id, b.message)).returning(),
    );
    expect(updated).toHaveLength(0);
    const removed = await withTenant(db, a.tenant, (tx) =>
      tx.delete(phoneNumbers).where(eq(phoneNumbers.id, b.numberId)).returning(),
    );
    expect(removed).toHaveLength(0);
  });

  it('cannot attach a call to a number or contact of another business', async () => {
    await expect(
      withTenant(db, a.tenant, (tx) =>
        tx.insert(calls).values({
          id: newId(),
          tenantId: a.tenant,
          phoneNumberId: b.numberId,
          provider: 'twilio',
          providerCallId: `CA${newId()}`,
          toNumber: b.number,
        }),
      ),
    ).rejects.toThrow();
    await expect(
      withTenant(db, a.tenant, (tx) =>
        tx.update(calls).set({ contactId: b.contact }).where(eq(calls.id, a.call)),
      ),
    ).rejects.toThrow();
  });
});

describe('finding a business from the called number', () => {
  it('reveals exactly the one number row, and no other table', async () => {
    const found = await withScope(db, { calledNumber: a.number }, async (tx) => ({
      numbers: await tx.select().from(phoneNumbers),
      calls: await tx.select().from(calls),
      messages: await tx.select().from(messages),
      contacts: await tx.select().from(contacts),
      suppressions: await tx.select().from(suppressions),
    }));
    expect(found.numbers).toHaveLength(1);
    expect(found.numbers[0]).toMatchObject({ tenantId: a.tenant, number: a.number });
    expect(found.calls).toHaveLength(0);
    expect(found.messages).toHaveLength(0);
    expect(found.contacts).toHaveLength(0);
    expect(found.suppressions).toHaveLength(0);
  });

  it('reveals nothing for a number nobody owns, and allows no writing', async () => {
    const none = await withScope(db, { calledNumber: phone() }, (tx) =>
      tx.select().from(phoneNumbers),
    );
    expect(none).toHaveLength(0);
    const changed = await withScope(db, { calledNumber: a.number }, (tx) =>
      tx.update(phoneNumbers).set({ label: 'Taken over' }).returning(),
    );
    expect(changed).toHaveLength(0);
  });

  it('refuses anything that is not a phone number', async () => {
    await expect(
      withScope(db, { calledNumber: "' or true --" }, (tx) => tx.select().from(phoneNumbers)),
    ).rejects.toThrow('A valid phone number is required');
  });

  it('does not leak into the next transaction on the same connection', async () => {
    const single = createPool(testUrls().appUrl, { max: 1 });
    try {
      const one = createDatabase(single);
      await withScope(one, { calledNumber: a.number }, (tx) => tx.select().from(phoneNumbers));
      const after = await withScope(one, {}, (tx) => tx.select().from(phoneNumbers));
      expect(after).toHaveLength(0);
    } finally {
      await single.end();
    }
  });
});

describe('telephony constraints', () => {
  it('stores a provider event once, whichever business it is recorded for', async () => {
    const again = await withTenant(db, b.tenant, (tx) =>
      tx
        .insert(webhookEvents)
        .values({
          id: newId(),
          tenantId: b.tenant,
          provider: 'twilio',
          externalEventId: `${b.eventId}:incoming`,
          kind: 'call.incoming',
        })
        .onConflictDoNothing()
        .returning(),
    );
    expect(again).toHaveLength(0);
  });

  it('keeps a number unique across businesses', async () => {
    await expect(
      withTenant(db, a.tenant, (tx) =>
        tx
          .insert(phoneNumbers)
          .values({ id: newId(), tenantId: a.tenant, number: b.number, label: 'Copy' }),
      ),
    ).rejects.toThrow();
  });

  it('requires a reason exactly when a message is blocked', async () => {
    const insert = (status: 'blocked' | 'queued', blockedReason: 'suppressed' | null) =>
      withTenant(db, a.tenant, (tx) =>
        tx.insert(messages).values({
          id: newId(),
          tenantId: a.tenant,
          conversationId: a.conversation,
          direction: 'outbound',
          author: 'system',
          body: 'Hello',
          purpose: 'missed_call_reply',
          status,
          blockedReason,
        }),
      );
    await expect(insert('blocked', null)).rejects.toThrow();
    await expect(insert('queued', 'suppressed')).rejects.toThrow();
    await expect(insert('blocked', 'suppressed')).resolves.toBeDefined();
  });

  it('allows one active opt-out per address, and a new one after it was lifted', async () => {
    const add = () =>
      withTenant(db, a.tenant, (tx) =>
        tx.insert(suppressions).values({
          id: newId(),
          tenantId: a.tenant,
          channel: 'sms',
          address: a.customer,
          reason: 'manual',
        }),
      );
    await expect(add()).rejects.toThrow();
    await withTenant(db, a.tenant, (tx) =>
      tx
        .update(suppressions)
        .set({ liftedAt: new Date() })
        .where(eq(suppressions.address, a.customer)),
    );
    await expect(add()).resolves.toBeDefined();
  });
});
