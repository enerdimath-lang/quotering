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

const { pricingRuleVersions, estimates, quotes, quoteVersions, evidenceRequests, evidenceItems } =
  schema;

const side = () => ({
  tenant: newId(),
  contact: newId(),
  lead: newId(),
  rules: newId(),
  estimate: newId(),
  quote: newId(),
  quoteVersion: newId(),
  request: newId(),
  item: newId(),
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
        'Quotes',
        `prc-${s.tenant.slice(-12)}`,
      ]);
      await admin.query(
        "insert into contacts (id, tenant_id, name, name_key) values ($1, $2, 'Buyer', 'buyer')",
        [s.contact, s.tenant],
      );
      await admin.query(
        "insert into leads (id, tenant_id, contact_id, source, utm) values ($1, $2, $3, 'web_form', '{}')",
        [s.lead, s.tenant, s.contact],
      );
      await admin.query(
        "insert into pricing_rule_versions (id, tenant_id, version, rules) values ($1, $2, 1, '{}')",
        [s.rules, s.tenant],
      );
      await admin.query(
        `insert into estimates (id, tenant_id, lead_id, contact_id, rules_version, input, result, outcome)
         values ($1, $2, $3, $4, 1, '{}', '{}', 'needs_inspection')`,
        [s.estimate, s.tenant, s.lead, s.contact],
      );
      await admin.query(
        'insert into quotes (id, tenant_id, number, lead_id, contact_id) values ($1, $2, 1, $3, $4)',
        [s.quote, s.tenant, s.lead, s.contact],
      );
      await admin.query(
        `insert into quote_versions (id, tenant_id, quote_id, version, lines, subtotal_cents,
           tax_rate_bps, tax_cents, total_cents, rules_version)
         values ($1, $2, $3, 1, '[]', 1000, 0, 0, 1000, 1)`,
        [s.quoteVersion, s.tenant, s.quote],
      );
      await admin.query(
        `insert into evidence_requests (id, tenant_id, lead_id, contact_id, token_hash, expires_at, max_files)
         values ($1, $2, $3, $4, $5, now() + interval '7 days', 10)`,
        [s.request, s.tenant, s.lead, s.contact, `hash-${s.request}`],
      );
      await admin.query(
        `insert into evidence_items (id, tenant_id, lead_id, contact_id, source, kind, content_type,
           size_bytes, sha256, storage_key, analysis_status)
         values ($1, $2, $3, $4, 'staff', 'image', 'image/png', 10, $5, $6, 'pending')`,
        [
          s.item,
          s.tenant,
          s.lead,
          s.contact,
          `sha-${s.item}`,
          `${s.tenant}/${s.lead}/${s.item}.png`,
        ],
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
  ['pricing rule versions', pricingRuleVersions, 'rules'],
  ['estimates', estimates, 'estimate'],
  ['quotes', quotes, 'quote'],
  ['quote versions', quoteVersions, 'quoteVersion'],
  ['evidence requests', evidenceRequests, 'request'],
  ['evidence items', evidenceItems, 'item'],
] as const;

describe('pricing and evidence tables', () => {
  it.each(TABLES)('%s are visible only inside their own business', async (_name, table, key) => {
    const seen = await withTenant(db, a.tenant, (tx) => tx.select({ id: table.id }).from(table));
    expect(seen).toEqual([{ id: a[key] }]);
    const crossed = await withTenant(db, a.tenant, (tx) =>
      tx.select({ id: table.id }).from(table).where(eq(table.id, b[key])),
    );
    expect(crossed).toEqual([]);
  });

  it('cannot be changed or removed from another business', async () => {
    const result = await withTenant(db, a.tenant, async (tx) => ({
      quote: await tx
        .update(quotes)
        .set({ declineReason: 'tampered' })
        .where(eq(quotes.id, b.quote))
        .returning({ id: quotes.id }),
      quoteGone: await tx.delete(quotes).where(eq(quotes.id, b.quote)).returning({ id: quotes.id }),
      item: await tx
        .update(evidenceItems)
        .set({ reviewNote: 'tampered' })
        .where(eq(evidenceItems.id, b.item))
        .returning({ id: evidenceItems.id }),
      request: await tx
        .delete(evidenceRequests)
        .where(eq(evidenceRequests.id, b.request))
        .returning({ id: evidenceRequests.id }),
    }));
    expect(result).toEqual({ quote: [], quoteGone: [], item: [], request: [] });
  });

  it('cannot be planted in another business, or point at another business’s lead', async () => {
    const quote = (tenantId: string, leadId: string, contactId: string) =>
      withTenant(db, a.tenant, (tx) =>
        tx.insert(quotes).values({ id: newId(), tenantId, number: 99, leadId, contactId }),
      );
    await expect(quote(b.tenant, b.lead, b.contact)).rejects.toThrow();
    // Its own business, someone else's lead: the tenant-bound foreign key refuses it.
    await expect(quote(a.tenant, b.lead, b.contact)).rejects.toThrow();
    await expect(
      withTenant(db, a.tenant, (tx) =>
        tx.insert(evidenceItems).values({
          id: newId(),
          tenantId: a.tenant,
          leadId: b.lead,
          contactId: b.contact,
          source: 'staff',
          kind: 'image',
          contentType: 'image/png',
          sizeBytes: 10,
          sha256: 'x',
          storageKey: 'k',
          analysisStatus: 'pending',
        }),
      ),
    ).rejects.toThrow();
    await expect(
      withTenant(db, a.tenant, (tx) =>
        tx.insert(quoteVersions).values({
          id: newId(),
          tenantId: a.tenant,
          quoteId: b.quote,
          version: 2,
          lines: [],
          subtotalCents: 0,
          taxRateBps: 0,
          taxCents: 0,
          totalCents: 0,
          rulesVersion: 1,
        }),
      ),
    ).rejects.toThrow();
  });

  it('keep rule versions, estimates and quote versions as written: no change, no removal', async () => {
    // The query layer wraps the database's error; the refusal itself is its cause.
    const denied = { cause: { message: expect.stringMatching(/permission denied/) as unknown } };
    await expect(
      withTenant(db, a.tenant, (tx) =>
        tx
          .update(pricingRuleVersions)
          .set({ version: 5 })
          .where(eq(pricingRuleVersions.id, a.rules)),
      ),
    ).rejects.toMatchObject(denied);
    await expect(
      withTenant(db, a.tenant, (tx) =>
        tx.delete(pricingRuleVersions).where(eq(pricingRuleVersions.id, a.rules)),
      ),
    ).rejects.toMatchObject(denied);
    await expect(
      withTenant(db, a.tenant, (tx) =>
        tx.update(estimates).set({ outcome: 'range' }).where(eq(estimates.id, a.estimate)),
      ),
    ).rejects.toMatchObject(denied);
    await expect(
      withTenant(db, a.tenant, (tx) => tx.delete(estimates).where(eq(estimates.id, a.estimate))),
    ).rejects.toMatchObject(denied);
    await expect(
      withTenant(db, a.tenant, (tx) =>
        tx.update(quoteVersions).set({ totalCents: 1 }).where(eq(quoteVersions.id, a.quoteVersion)),
      ),
    ).rejects.toMatchObject(denied);
    await expect(
      withTenant(db, a.tenant, (tx) =>
        tx.delete(quoteVersions).where(eq(quoteVersions.id, a.quoteVersion)),
      ),
    ).rejects.toMatchObject(denied);
  });

  it('are held to their rules by the database itself', async () => {
    const admin = (text: string, values: unknown[]) => withAdmin((c) => c.query(text, values));
    // A link exists only for a quote that was sent.
    await expect(
      admin("update quotes set token_hash = 'h' where id = $1", [a.quote]),
    ).rejects.toThrow(/quotes_link_only_when_sent/);
    await expect(
      admin("update quotes set status = 'sent' where id = $1", [a.quote]),
    ).rejects.toThrow(/quotes_sent_complete/);
    await expect(
      admin(
        "update quotes set status = 'accepted', sent_at = now(), valid_until = now() where id = $1",
        [a.quote],
      ),
    ).rejects.toThrow(/quotes_decided_complete/);
    // A version's total is its subtotal plus its tax.
    await expect(
      admin(
        `insert into quote_versions (id, tenant_id, quote_id, version, lines, subtotal_cents,
           tax_rate_bps, tax_cents, total_cents, rules_version)
         values ($1, $2, $3, 2, '[]', 1000, 0, 100, 1000, 1)`,
        [newId(), a.tenant, a.quote],
      ),
    ).rejects.toThrow(/quote_versions_amounts_valid/);
    // A file is in storage or marked removed, never both and never neither.
    await expect(
      admin('update evidence_items set storage_key = null where id = $1', [a.item]),
    ).rejects.toThrow(/evidence_items_stored_or_removed/);
    await expect(
      admin('update evidence_items set deleted_at = now() where id = $1', [a.item]),
    ).rejects.toThrow(/evidence_items_stored_or_removed/);
    // One number per business.
    await expect(
      admin(
        'insert into quotes (id, tenant_id, number, lead_id, contact_id) values ($1, $2, 1, $3, $4)',
        [newId(), a.tenant, a.lead, a.contact],
      ),
    ).rejects.toThrow(/unique|duplicate/);
  });
});
