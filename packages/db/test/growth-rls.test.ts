import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDatabase,
  createPool,
  newId,
  schema,
  withScope,
  withTenant,
  type Database,
} from '../src/index';
import { testUrls, withAdmin } from '../src/testing';

const {
  campaignRecipients,
  campaigns,
  paymentConnections,
  paymentEvents,
  payments,
  reviewRequests,
} = schema;

const side = () => ({
  tenant: newId(),
  user: newId(),
  membership: newId(),
  contact: newId(),
  lead: newId(),
  quote: newId(),
  payment: newId(),
  appointment: newId(),
  review: newId(),
  campaign: newId(),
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
        'Growth',
        `grw-${s.tenant.slice(-12)}`,
      ]);
      await admin.query(
        "insert into users (id, email, name, password_hash) values ($1, $2, 'Tech', 'x')",
        [s.user, `grw-${s.user}@example.test`],
      );
      await admin.query(
        "insert into memberships (id, tenant_id, user_id, role) values ($1, $2, $3, 'technician')",
        [s.membership, s.tenant, s.user],
      );
      await admin.query(
        "insert into contacts (id, tenant_id, name, name_key) values ($1, $2, 'Buyer', 'buyer')",
        [s.contact, s.tenant],
      );
      await admin.query(
        "insert into leads (id, tenant_id, contact_id, source, utm) values ($1, $2, $3, 'web_form', '{}')",
        [s.lead, s.tenant, s.contact],
      );
      await admin.query(
        "insert into quotes (id, tenant_id, number, lead_id, contact_id, status, sent_at, valid_until, decided_at) values ($1, $2, 1, $3, $4, 'accepted', now(), now(), now())",
        [s.quote, s.tenant, s.lead, s.contact],
      );
      await admin.query(
        "insert into payment_connections (tenant_id, provider, encrypted_secret_key, encrypted_webhook_secret, key_hint) values ($1, 'stripe', 'v1:a', 'v1:b', 'rk_test_…abcd')",
        [s.tenant],
      );
      await admin.query(
        "insert into payments (id, tenant_id, quote_id, contact_id, provider, amount_cents, currency, expires_at) values ($1, $2, $3, $4, 'stripe', 1000, 'USD', now() + interval '1 day')",
        [s.payment, s.tenant, s.quote, s.contact],
      );
      await admin.query(
        "insert into payment_events (id, tenant_id, provider, external_event_id, type, outcome) values ($1, $2, 'stripe', 'evt_1', 'x', 'ignored')",
        [newId(), s.tenant],
      );
      await admin.query(
        `insert into appointments (id, tenant_id, contact_id, technician_membership_id, status, starts_at, ends_at, time_zone)
         values ($1, $2, $3, $4, 'completed', now() - interval '2 hours', now() - interval '1 hour', 'UTC')`,
        [s.appointment, s.tenant, s.contact, s.membership],
      );
      await admin.query(
        "insert into review_requests (id, tenant_id, contact_id, appointment_id, token_hash, status) values ($1, $2, $3, $4, $5, 'sent')",
        [s.review, s.tenant, s.contact, s.appointment, `hash-${s.review}`],
      );
      await admin.query(
        "insert into campaigns (id, tenant_id, name, kind, audience, message) values ($1, $2, 'Spring', 'seasonal', '{\"kind\":\"seasonal\",\"serviceId\":null}', 'Hello')",
        [s.campaign, s.tenant],
      );
      await admin.query(
        "insert into campaign_recipients (id, tenant_id, campaign_id, contact_id, status) values ($1, $2, $3, $4, 'no_channel')",
        [newId(), s.tenant, s.campaign, s.contact],
      );
    }
  });
});

afterAll(async () => {
  await withAdmin(async (admin) => {
    await admin.query('delete from tenants where id = any($1)', [[a.tenant, b.tenant]]);
    await admin.query('delete from users where id = any($1)', [[a.user, b.user]]);
  });
  await pool.end();
});

const tables = [
  paymentConnections,
  payments,
  paymentEvents,
  reviewRequests,
  campaigns,
  campaignRecipients,
] as const;

describe('growth tables', () => {
  it('show each business only its own rows, and nothing without one', async () => {
    for (const table of tables) {
      const rows = await withTenant(db, a.tenant, (tx) => tx.select().from(table));
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((row) => row.tenantId === a.tenant)).toBe(true);
      expect(await withScope(db, {}, (tx) => tx.select().from(table))).toEqual([]);
    }
  });

  it('refuse rows that point at another business', async () => {
    await expect(
      withTenant(db, a.tenant, (tx) =>
        tx.insert(payments).values({
          id: newId(),
          tenantId: a.tenant,
          quoteId: b.quote,
          contactId: a.contact,
          provider: 'stripe',
          amountCents: 1000,
          currency: 'USD',
          expiresAt: new Date(Date.now() + 3_600_000),
        }),
      ),
    ).rejects.toThrow();
    await expect(
      withTenant(db, a.tenant, (tx) =>
        tx.insert(campaignRecipients).values({
          id: newId(),
          tenantId: a.tenant,
          campaignId: b.campaign,
          contactId: a.contact,
          status: 'no_channel',
        }),
      ),
    ).rejects.toThrow();
    await expect(
      withTenant(db, a.tenant, (tx) =>
        tx.insert(reviewRequests).values({
          id: newId(),
          tenantId: a.tenant,
          contactId: a.contact,
          appointmentId: b.appointment,
          tokenHash: `x-${newId()}`,
          status: 'sent',
        }),
      ),
    ).rejects.toThrow();
  });

  it('keep one open payment per quote, and a paid payment has a time', async () => {
    await expect(
      withTenant(db, a.tenant, (tx) =>
        tx.insert(payments).values({
          id: newId(),
          tenantId: a.tenant,
          quoteId: a.quote,
          contactId: a.contact,
          provider: 'stripe',
          amountCents: 1000,
          currency: 'USD',
          expiresAt: new Date(Date.now() + 3_600_000),
        }),
      ),
    ).rejects.toThrow();
    await expect(
      withAdmin((admin) =>
        admin.query("update payments set status = 'paid' where id = $1", [a.payment]),
      ),
    ).rejects.toThrow();
  });

  it('record each provider notification once per business', async () => {
    await expect(
      withTenant(db, a.tenant, (tx) =>
        tx.insert(paymentEvents).values({
          id: newId(),
          tenantId: a.tenant,
          provider: 'stripe',
          externalEventId: 'evt_1',
          type: 'x',
          outcome: 'ignored',
        }),
      ),
    ).rejects.toThrow();
  });
});
