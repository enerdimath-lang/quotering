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
import type { CampaignAudience, CampaignKind, Currency, PaymentStatus } from '@quotering/shared';
import { tenantPolicy } from '../rls';
import { tenants, users } from './identity';
import { contacts } from './leads';
import { quotes } from './pricing';
import { appointments } from './scheduling';
import { messages } from './telephony';

const tenantId = () =>
  uuid('tenant_id')
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' });
const instant = (name: string) => timestamp(name, { withTimezone: true });
const author = (name: string) => uuid(name).references(() => users.id, { onDelete: 'set null' });

/**
 * A business's own Stripe account: its key and the secret Stripe signs notifications with, both
 * encrypted with a key the database never sees.
 */
export const paymentConnections = pgTable(
  'payment_connections',
  {
    tenantId: uuid('tenant_id')
      .primaryKey()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    provider: text('provider').$type<'stripe'>().notNull(),
    encryptedSecretKey: text('encrypted_secret_key').notNull(),
    encryptedWebhookSecret: text('encrypted_webhook_secret').notNull(),
    /** The key's kind and last four characters, to show which key is in use. */
    keyHint: text('key_hint').notNull(),
    liveMode: integer('live_mode').notNull().default(0),
    connectedByUserId: author('connected_by_user_id'),
    connectedAt: instant('connected_at').notNull().defaultNow(),
  },
  (t) => [
    check('payment_connections_provider_valid', sql`${t.provider} in ('stripe')`),
    check('payment_connections_live_valid', sql`${t.liveMode} in (0, 1)`),
    tenantPolicy(),
  ],
);

/** A request for payment of an accepted quote. Paid only from a verified provider notification. */
export const payments = pgTable(
  'payments',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantId(),
    quoteId: uuid('quote_id').notNull(),
    contactId: uuid('contact_id').notNull(),
    provider: text('provider').$type<'stripe'>().notNull(),
    amountCents: bigint('amount_cents', { mode: 'number' }).notNull(),
    currency: text('currency').$type<Currency>().notNull(),
    status: text('status').$type<PaymentStatus>().notNull().default('pending'),
    providerSessionId: text('provider_session_id'),
    url: text('url'),
    expiresAt: instant('expires_at').notNull(),
    paidAt: instant('paid_at'),
    createdByUserId: author('created_by_user_id'),
    createdAt: instant('created_at').notNull().defaultNow(),
    updatedAt: instant('updated_at').notNull().defaultNow(),
  },
  (t) => [
    unique('payments_tenant_id_unique').on(t.tenantId, t.id),
    uniqueIndex('payments_session_unique')
      .on(t.tenantId, t.providerSessionId)
      .where(sql`${t.providerSessionId} is not null`),
    // One open request per quote at a time.
    uniqueIndex('payments_one_pending')
      .on(t.tenantId, t.quoteId)
      .where(sql`${t.status} = 'pending'`),
    index('payments_paid_idx').on(t.tenantId, t.paidAt),
    foreignKey({
      name: 'payments_quote_fk',
      columns: [t.tenantId, t.quoteId],
      foreignColumns: [quotes.tenantId, quotes.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'payments_contact_fk',
      columns: [t.tenantId, t.contactId],
      foreignColumns: [contacts.tenantId, contacts.id],
    }),
    check('payments_status_valid', sql`${t.status} in ('pending', 'paid', 'expired', 'cancelled')`),
    check('payments_amount_valid', sql`${t.amountCents} > 0`),
    check('payments_paid_has_time', sql`(${t.status} = 'paid') = (${t.paidAt} is not null)`),
    tenantPolicy(),
  ],
);

/** Every provider notification, once. A repeat changes nothing. Bodies are not stored. */
export const paymentEvents = pgTable(
  'payment_events',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantId(),
    provider: text('provider').notNull(),
    externalEventId: text('external_event_id').notNull(),
    type: text('type').notNull(),
    /** What QuoteRing did with it, for example `paid`, `ignored` or `amount_mismatch`. */
    outcome: text('outcome').notNull(),
    receivedAt: instant('received_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('payment_events_unique').on(t.tenantId, t.provider, t.externalEventId),
    tenantPolicy(),
  ],
);

/** One request for a review after one completed visit. The token opens the feedback page. */
export const reviewRequests = pgTable(
  'review_requests',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantId(),
    contactId: uuid('contact_id').notNull(),
    appointmentId: uuid('appointment_id').notNull(),
    tokenHash: text('token_hash').notNull(),
    status: text('status').$type<'sent' | 'blocked' | 'no_channel'>().notNull(),
    blockedReason: text('blocked_reason'),
    rating: integer('rating'),
    comment: text('comment'),
    answeredAt: instant('answered_at'),
    createdAt: instant('created_at').notNull().defaultNow(),
  },
  (t) => [
    unique('review_requests_appointment_unique').on(t.tenantId, t.appointmentId),
    uniqueIndex('review_requests_token_unique').on(t.tokenHash),
    index('review_requests_contact_idx').on(t.tenantId, t.contactId, t.createdAt),
    foreignKey({
      name: 'review_requests_contact_fk',
      columns: [t.tenantId, t.contactId],
      foreignColumns: [contacts.tenantId, contacts.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'review_requests_appointment_fk',
      columns: [t.tenantId, t.appointmentId],
      foreignColumns: [appointments.tenantId, appointments.id],
    }).onDelete('cascade'),
    check('review_requests_status_valid', sql`${t.status} in ('sent', 'blocked', 'no_channel')`),
    check('review_requests_rating_valid', sql`${t.rating} is null or ${t.rating} between 1 and 5`),
    check(
      'review_requests_answer_complete',
      sql`(${t.rating} is null) = (${t.answeredAt} is null)`,
    ),
    tenantPolicy(),
  ],
);

/** A message to a chosen group of past customers. */
export const campaigns = pgTable(
  'campaigns',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantId(),
    name: text('name').notNull(),
    kind: text('kind').$type<CampaignKind>().notNull(),
    audience: jsonb('audience').$type<CampaignAudience>().notNull(),
    message: text('message').notNull(),
    costCents: bigint('cost_cents', { mode: 'number' }),
    status: text('status').$type<'draft' | 'sent'>().notNull().default('draft'),
    sentAt: instant('sent_at'),
    createdByUserId: author('created_by_user_id'),
    createdAt: instant('created_at').notNull().defaultNow(),
  },
  (t) => [
    unique('campaigns_tenant_id_unique').on(t.tenantId, t.id),
    index('campaigns_tenant_idx').on(t.tenantId, t.createdAt),
    check(
      'campaigns_kind_valid',
      sql`${t.kind} in ('reactivation', 'seasonal', 'estimate_follow_up')`,
    ),
    check('campaigns_status_valid', sql`${t.status} in ('draft', 'sent')`),
    check('campaigns_sent_has_time', sql`(${t.status} = 'sent') = (${t.sentAt} is not null)`),
    check('campaigns_cost_valid', sql`${t.costCents} is null or ${t.costCents} >= 0`),
    tenantPolicy(),
  ],
);

/** One customer of one campaign, and what became of their message. */
export const campaignRecipients = pgTable(
  'campaign_recipients',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantId(),
    campaignId: uuid('campaign_id').notNull(),
    contactId: uuid('contact_id').notNull(),
    messageId: uuid('message_id'),
    status: text('status').$type<'sent' | 'blocked' | 'no_channel'>().notNull(),
    blockedReason: text('blocked_reason'),
    createdAt: instant('created_at').notNull().defaultNow(),
  },
  (t) => [
    unique('campaign_recipients_once').on(t.tenantId, t.campaignId, t.contactId),
    index('campaign_recipients_contact_idx').on(t.tenantId, t.contactId, t.createdAt),
    foreignKey({
      name: 'campaign_recipients_campaign_fk',
      columns: [t.tenantId, t.campaignId],
      foreignColumns: [campaigns.tenantId, campaigns.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'campaign_recipients_contact_fk',
      columns: [t.tenantId, t.contactId],
      foreignColumns: [contacts.tenantId, contacts.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'campaign_recipients_message_fk',
      columns: [t.tenantId, t.messageId],
      foreignColumns: [messages.tenantId, messages.id],
    }),
    check(
      'campaign_recipients_status_valid',
      sql`${t.status} in ('sent', 'blocked', 'no_channel')`,
    ),
    tenantPolicy(),
  ],
);
