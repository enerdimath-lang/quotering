import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import type {
  Currency,
  EngineResult,
  EstimateRequest,
  PricingRules,
  QuoteTotals,
  StoredQuoteStatus,
} from '@quotering/shared';
import { tenantPolicy } from '../rls';
import { tenants, users } from './identity';
import { contacts, leads } from './leads';

const tenantId = () =>
  uuid('tenant_id')
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' });
const instant = (name: string) => timestamp(name, { withTimezone: true });
const cents = (name: string) => bigint(name, { mode: 'number' });
const author = (name: string) => uuid(name).references(() => users.id, { onDelete: 'set null' });

/**
 * The pricing rules of a business, one row per saved version. Rows are never changed: saving
 * rules adds the next version, and the application role may not update or delete here.
 */
export const pricingRuleVersions = pgTable(
  'pricing_rule_versions',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantId(),
    version: integer('version').notNull(),
    rules: jsonb('rules').$type<PricingRules>().notNull(),
    createdByUserId: author('created_by_user_id'),
    createdAt: instant('created_at').notNull().defaultNow(),
  },
  (t) => [
    unique('pricing_rule_versions_version_unique').on(t.tenantId, t.version),
    check('pricing_rule_versions_version_valid', sql`${t.version} >= 1`),
    tenantPolicy(),
  ],
);

/**
 * One calculation of an indicative price: what was asked, the rule version used and the answer.
 * Never changed afterwards, so an old estimate always shows what it showed.
 */
export const estimates = pgTable(
  'estimates',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantId(),
    leadId: uuid('lead_id').notNull(),
    contactId: uuid('contact_id').notNull(),
    rulesVersion: integer('rules_version').notNull(),
    currency: text('currency').$type<Currency>(),
    input: jsonb('input').$type<EstimateRequest>().notNull(),
    result: jsonb('result').$type<EngineResult>().notNull(),
    outcome: text('outcome').$type<EngineResult['outcome']>().notNull(),
    createdByUserId: author('created_by_user_id'),
    createdAt: instant('created_at').notNull().defaultNow(),
  },
  (t) => [
    unique('estimates_tenant_id_unique').on(t.tenantId, t.id),
    index('estimates_lead_idx').on(t.tenantId, t.leadId, t.createdAt),
    foreignKey({
      name: 'estimates_lead_fk',
      columns: [t.tenantId, t.leadId],
      foreignColumns: [leads.tenantId, leads.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'estimates_contact_fk',
      columns: [t.tenantId, t.contactId],
      foreignColumns: [contacts.tenantId, contacts.id],
    }),
    foreignKey({
      name: 'estimates_rules_fk',
      columns: [t.tenantId, t.rulesVersion],
      foreignColumns: [pricingRuleVersions.tenantId, pricingRuleVersions.version],
    }),
    check('estimates_outcome_valid', sql`${t.outcome} in ('range', 'needs_inspection')`),
    tenantPolicy(),
  ],
);

/**
 * A firm price offered to a customer. The amounts live in `quote_versions`; this row says which
 * version is current and where the quote stands.
 */
export const quotes = pgTable(
  'quotes',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantId(),
    /** Counts up per business. */
    number: integer('number').notNull(),
    leadId: uuid('lead_id').notNull(),
    contactId: uuid('contact_id').notNull(),
    status: text('status').$type<StoredQuoteStatus>().notNull().default('draft'),
    currentVersion: integer('current_version').notNull().default(1),
    /** What the amounts are in. Kept when the business later changes its currency. */
    currency: text('currency').$type<Currency>(),
    /** The version a person approved. An approval does not carry over to a later version. */
    approvedVersion: integer('approved_version'),
    approvedByUserId: author('approved_by_user_id'),
    /** SHA-256 of the token in the customer's link. Present once the quote has gone out. */
    tokenHash: text('token_hash'),
    sentAt: instant('sent_at'),
    validUntil: instant('valid_until'),
    decidedAt: instant('decided_at'),
    declineReason: text('decline_reason'),
    idempotencyKey: text('idempotency_key'),
    createdByUserId: author('created_by_user_id'),
    createdAt: instant('created_at').notNull().defaultNow(),
    updatedAt: instant('updated_at').notNull().defaultNow(),
  },
  (t) => [
    unique('quotes_tenant_id_unique').on(t.tenantId, t.id),
    unique('quotes_number_unique').on(t.tenantId, t.number),
    uniqueIndex('quotes_idempotency_unique')
      .on(t.tenantId, t.idempotencyKey)
      .where(sql`${t.idempotencyKey} is not null`),
    uniqueIndex('quotes_token_unique')
      .on(t.tokenHash)
      .where(sql`${t.tokenHash} is not null`),
    index('quotes_lead_idx').on(t.tenantId, t.leadId),
    index('quotes_contact_idx').on(t.tenantId, t.contactId),
    index('quotes_status_idx').on(t.tenantId, t.status, t.updatedAt),
    foreignKey({
      name: 'quotes_lead_fk',
      columns: [t.tenantId, t.leadId],
      foreignColumns: [leads.tenantId, leads.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'quotes_contact_fk',
      columns: [t.tenantId, t.contactId],
      foreignColumns: [contacts.tenantId, contacts.id],
    }),
    check(
      'quotes_status_valid',
      sql`${t.status} in ('draft', 'pending_approval', 'approved', 'sent', 'accepted', 'rejected')`,
    ),
    // A quote that went out has a date, an end date and a link; one that was decided has a date.
    check(
      'quotes_sent_complete',
      sql`${t.status} not in ('sent', 'accepted', 'rejected')
        or (${t.sentAt} is not null and ${t.validUntil} is not null)`,
    ),
    check(
      'quotes_decided_complete',
      sql`(${t.status} in ('accepted', 'rejected')) = (${t.decidedAt} is not null)`,
    ),
    check(
      'quotes_link_only_when_sent',
      sql`${t.tokenHash} is null or ${t.status} in ('sent', 'accepted', 'rejected')`,
    ),
    tenantPolicy(),
  ],
);

/** The lines and totals of one version of a quote. Never changed: a revision adds a version. */
export const quoteVersions = pgTable(
  'quote_versions',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantId(),
    quoteId: uuid('quote_id').notNull(),
    version: integer('version').notNull(),
    lines: jsonb('lines').$type<QuoteTotals['lines']>().notNull(),
    notes: text('notes'),
    subtotalCents: cents('subtotal_cents').notNull(),
    taxRateBps: integer('tax_rate_bps').notNull(),
    taxCents: cents('tax_cents').notNull(),
    totalCents: cents('total_cents').notNull(),
    rulesVersion: integer('rules_version').notNull(),
    estimateId: uuid('estimate_id'),
    createdByUserId: author('created_by_user_id'),
    createdAt: instant('created_at').notNull().defaultNow(),
  },
  (t) => [
    unique('quote_versions_version_unique').on(t.tenantId, t.quoteId, t.version),
    foreignKey({
      name: 'quote_versions_quote_fk',
      columns: [t.tenantId, t.quoteId],
      foreignColumns: [quotes.tenantId, quotes.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'quote_versions_estimate_fk',
      columns: [t.tenantId, t.estimateId],
      foreignColumns: [estimates.tenantId, estimates.id],
    }),
    foreignKey({
      name: 'quote_versions_rules_fk',
      columns: [t.tenantId, t.rulesVersion],
      foreignColumns: [pricingRuleVersions.tenantId, pricingRuleVersions.version],
    }),
    check('quote_versions_version_valid', sql`${t.version} >= 1`),
    check(
      'quote_versions_amounts_valid',
      sql`${t.subtotalCents} >= 0 and ${t.taxCents} >= 0
        and ${t.totalCents} = ${t.subtotalCents} + ${t.taxCents}
        and ${t.taxRateBps} between 0 and 3000`,
    ),
    tenantPolicy(),
  ],
);
