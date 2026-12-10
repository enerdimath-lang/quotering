import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  pgPolicy,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import type {
  BlockReason,
  CallStatus,
  Channel,
  MessagePurpose,
  MessageStatus,
} from '@quotering/shared';
import { appRole, CALLED_NUMBER_SQL, tenantPolicy } from '../rls';
import { tenants } from './identity';
import { contacts, leads } from './leads';

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();
const tenantId = () =>
  uuid('tenant_id')
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' });

/**
 * A telephone number customers call or text, and the business it belongs to. A number belongs to
 * exactly one business: this table is how an incoming call or message finds its tenant.
 */
export const phoneNumbers = pgTable(
  'phone_numbers',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantId(),
    /** E.164. Unique across all businesses. */
    number: text('number').notNull(),
    label: text('label').notNull(),
    /** The business's own phone, rung when a customer calls. */
    forwardTo: text('forward_to'),
    smsEnabled: boolean('sms_enabled').notNull().default(true),
    voiceEnabled: boolean('voice_enabled').notNull().default(true),
    whatsappEnabled: boolean('whatsapp_enabled').notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('phone_numbers_number_unique').on(t.number),
    unique('phone_numbers_tenant_id_unique').on(t.tenantId, t.id),
    check('phone_numbers_number_format', sql`${t.number} ~ '^\\+[1-9][0-9]{6,14}$'`),
    check(
      'phone_numbers_forward_format',
      sql`${t.forwardTo} is null or (${t.forwardTo} ~ '^\\+[1-9][0-9]{6,14}$' and ${t.forwardTo} <> ${t.number})`,
    ),
    tenantPolicy(),
    // A provider event names the number that was called. Presenting that number reveals the one
    // row for it, which is how the event's tenant is found. It reveals nothing else.
    pgPolicy('by_called_number', {
      as: 'permissive',
      for: 'select',
      to: appRole,
      using: sql`${t.number} = ${sql.raw(CALLED_NUMBER_SQL)}`,
    }),
  ],
);

/**
 * Every event a provider delivered, once. The unique key makes a repeated delivery a no-op.
 * Payloads are not stored: the rows built from an event are the record of it.
 */
export const webhookEvents = pgTable(
  'webhook_events',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantId(),
    provider: text('provider').notNull(),
    /** The provider's own id for the event, with the kind of event. */
    externalEventId: text('external_event_id').notNull(),
    kind: text('kind').notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('webhook_events_unique').on(t.provider, t.externalEventId),
    index('webhook_events_tenant_idx').on(t.tenantId, t.receivedAt),
    tenantPolicy(),
  ],
);

export const calls = pgTable(
  'calls',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantId(),
    phoneNumberId: uuid('phone_number_id').notNull(),
    provider: text('provider').notNull(),
    providerCallId: text('provider_call_id').notNull(),
    /** Null when the caller withheld their number. */
    fromNumber: text('from_number'),
    toNumber: text('to_number').notNull(),
    status: text('status').$type<CallStatus>().notNull().default('ringing'),
    contactId: uuid('contact_id'),
    leadId: uuid('lead_id'),
    /** Whether the business was closed when the call arrived. Null when hours are not set up. */
    afterHours: boolean('after_hours'),
    durationSeconds: integer('duration_seconds'),
    /** Created while the business was in test mode. */
    isTest: boolean('is_test').notNull().default(false),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    /** Set once the missed call has been turned into a lead and a reply decision. */
    recoveredAt: timestamp('recovered_at', { withTimezone: true }),
  },
  (t) => [
    unique('calls_tenant_id_unique').on(t.tenantId, t.id),
    uniqueIndex('calls_provider_call_unique').on(t.provider, t.providerCallId),
    foreignKey({
      name: 'calls_phone_number_fk',
      columns: [t.tenantId, t.phoneNumberId],
      foreignColumns: [phoneNumbers.tenantId, phoneNumbers.id],
    }),
    foreignKey({
      name: 'calls_contact_fk',
      columns: [t.tenantId, t.contactId],
      foreignColumns: [contacts.tenantId, contacts.id],
    }),
    foreignKey({
      name: 'calls_lead_fk',
      columns: [t.tenantId, t.leadId],
      foreignColumns: [leads.tenantId, leads.id],
    }),
    index('calls_tenant_started_idx').on(t.tenantId, t.startedAt, t.id),
    check('calls_status_valid', sql`${t.status} in ('ringing', 'answered', 'missed', 'failed')`),
    tenantPolicy(),
  ],
);

/** One thread between a business number and a customer address on one channel. */
export const conversations = pgTable(
  'conversations',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantId(),
    phoneNumberId: uuid('phone_number_id').notNull(),
    contactId: uuid('contact_id').notNull(),
    channel: text('channel').$type<Channel>().notNull(),
    /** The customer's address on the channel: an E.164 number. */
    address: text('address').notNull(),
    lastMessageAt: timestamp('last_message_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    unique('conversations_tenant_id_unique').on(t.tenantId, t.id),
    unique('conversations_thread_unique').on(t.tenantId, t.phoneNumberId, t.channel, t.address),
    foreignKey({
      name: 'conversations_phone_number_fk',
      columns: [t.tenantId, t.phoneNumberId],
      foreignColumns: [phoneNumbers.tenantId, phoneNumbers.id],
    }),
    foreignKey({
      name: 'conversations_contact_fk',
      columns: [t.tenantId, t.contactId],
      foreignColumns: [contacts.tenantId, contacts.id],
    }),
    check('conversations_channel_valid', sql`${t.channel} in ('sms', 'whatsapp')`),
    tenantPolicy(),
  ],
);

export const messages = pgTable(
  'messages',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantId(),
    conversationId: uuid('conversation_id').notNull(),
    direction: text('direction').$type<'inbound' | 'outbound'>().notNull(),
    body: text('body').notNull(),
    /** Null for inbound messages. */
    purpose: text('purpose').$type<MessagePurpose>(),
    status: text('status').$type<MessageStatus>().notNull(),
    blockedReason: text('blocked_reason').$type<BlockReason>(),
    provider: text('provider'),
    providerMessageId: text('provider_message_id'),
    /** The call this message answers, if any. */
    callId: uuid('call_id'),
    /** Makes creating the message idempotent: one message per trigger. */
    idempotencyKey: text('idempotency_key'),
    /** The moment of the event that caused the message, for measuring how fast it went out. */
    triggeredAt: timestamp('triggered_at', { withTimezone: true }),
    sendLatencyMs: integer('send_latency_ms'),
    errorCode: text('error_code'),
    createdAt: createdAt(),
    sentAt: timestamp('sent_at', { withTimezone: true }),
  },
  (t) => [
    unique('messages_tenant_id_unique').on(t.tenantId, t.id),
    foreignKey({
      name: 'messages_conversation_fk',
      columns: [t.tenantId, t.conversationId],
      foreignColumns: [conversations.tenantId, conversations.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'messages_call_fk',
      columns: [t.tenantId, t.callId],
      foreignColumns: [calls.tenantId, calls.id],
    }),
    uniqueIndex('messages_idempotency_unique')
      .on(t.tenantId, t.idempotencyKey)
      .where(sql`${t.idempotencyKey} is not null`),
    uniqueIndex('messages_provider_id_unique')
      .on(t.provider, t.providerMessageId)
      .where(sql`${t.providerMessageId} is not null`),
    index('messages_conversation_idx').on(t.tenantId, t.conversationId, t.createdAt),
    index('messages_call_idx').on(t.tenantId, t.callId),
    check('messages_direction_valid', sql`${t.direction} in ('inbound', 'outbound')`),
    check(
      'messages_status_valid',
      sql`${t.status} in ('received', 'queued', 'sending', 'sent', 'delivered', 'failed', 'blocked', 'unconfirmed')`,
    ),
    check(
      'messages_blocked_has_reason',
      sql`(${t.status} = 'blocked') = (${t.blockedReason} is not null)`,
    ),
    tenantPolicy(),
  ],
);

/** What the provider reported about a sent message, one row per report. The message is not edited. */
export const messageDeliveries = pgTable(
  'message_deliveries',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantId(),
    messageId: uuid('message_id').notNull(),
    /** The provider's own word for the state, for example `delivered` or `undelivered`. */
    providerStatus: text('provider_status').notNull(),
    errorCode: text('error_code'),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'message_deliveries_message_fk',
      columns: [t.tenantId, t.messageId],
      foreignColumns: [messages.tenantId, messages.id],
    }).onDelete('cascade'),
    unique('message_deliveries_unique').on(t.messageId, t.providerStatus),
    tenantPolicy(),
  ],
);

/** An address that must not receive non-essential messages from this business. */
export const suppressions = pgTable(
  'suppressions',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantId(),
    channel: text('channel').$type<Channel>().notNull(),
    address: text('address').notNull(),
    reason: text('reason').$type<'stop_keyword' | 'manual'>().notNull(),
    createdAt: createdAt(),
    /** Set when the customer opted back in. Kept as history. */
    liftedAt: timestamp('lifted_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('suppressions_active_unique')
      .on(t.tenantId, t.channel, t.address)
      .where(sql`${t.liftedAt} is null`),
    check('suppressions_reason_valid', sql`${t.reason} in ('stop_keyword', 'manual')`),
    tenantPolicy(),
  ],
);
