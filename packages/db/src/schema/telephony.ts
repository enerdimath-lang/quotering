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
  AiMode,
  BlockReason,
  CallStatus,
  Channel,
  ConversationChannel,
  ConversationStatus,
  MessageAuthor,
  ReviewReason,
  MessagePurpose,
  MessageStatus,
} from '@quotering/shared';
import { appRole, CALLED_NUMBER_SQL, tenantOrPlatformPolicy, tenantPolicy } from '../rls';
import { memberships, tenants } from './identity';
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
    /** Null until the platform confirms the business owns the number. Nothing is routed before. */
    approvedAt: timestamp('approved_at', { withTimezone: true }),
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
    tenantOrPlatformPolicy(),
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
    // A lead's and a customer's calls, for their pages and for copying a lead to another system.
    index('calls_lead_idx').on(t.tenantId, t.leadId),
    index('calls_contact_idx').on(t.tenantId, t.contactId),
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
    /** The business number the thread runs on. Null for website chat. */
    phoneNumberId: uuid('phone_number_id'),
    contactId: uuid('contact_id').notNull(),
    channel: text('channel').$type<ConversationChannel>().notNull(),
    /** The customer's address on the channel: an E.164 number, or the hash of a chat token. */
    address: text('address').notNull(),
    status: text('status').$type<ConversationStatus>().notNull().default('open'),
    /** Who answers the customer. The assistant sends nothing unless this is `active`. */
    aiMode: text('ai_mode').$type<AiMode>().notNull().default('active'),
    needsReview: boolean('needs_review').notNull().default(false),
    reviewReason: text('review_reason').$type<ReviewReason>(),
    assignedMembershipId: uuid('assigned_membership_id'),
    leadId: uuid('lead_id'),
    /** Customer messages no team member has seen yet. */
    unreadCount: integer('unread_count').notNull().default(0),
    lastMessageAt: timestamp('last_message_at', { withTimezone: true }),
    lastMessagePreview: text('last_message_preview'),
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
    foreignKey({
      name: 'conversations_assignee_fk',
      columns: [t.tenantId, t.assignedMembershipId],
      foreignColumns: [memberships.tenantId, memberships.id],
    }),
    foreignKey({
      name: 'conversations_lead_fk',
      columns: [t.tenantId, t.leadId],
      foreignColumns: [leads.tenantId, leads.id],
    }),
    index('conversations_inbox_idx').on(t.tenantId, t.status, t.lastMessageAt, t.id),
    index('conversations_contact_idx').on(t.tenantId, t.contactId),
    index('conversations_lead_idx').on(t.tenantId, t.leadId),
    check('conversations_channel_valid', sql`${t.channel} in ('sms', 'whatsapp', 'web_chat')`),
    // A phone thread needs its business number. Website chat has none.
    check(
      'conversations_number_matches_channel',
      sql`(${t.channel} = 'web_chat') = (${t.phoneNumberId} is null)`,
    ),
    check('conversations_status_valid', sql`${t.status} in ('open', 'closed')`),
    check('conversations_ai_mode_valid', sql`${t.aiMode} in ('active', 'paused', 'human')`),
    check(
      'conversations_review_has_reason',
      sql`${t.needsReview} = (${t.reviewReason} is not null)`,
    ),
    check('conversations_unread_valid', sql`${t.unreadCount} >= 0`),
    tenantPolicy(),
  ],
);

/**
 * A customer's report of danger that somebody on the business's emergency list must take. The
 * list is worked through in order until one of them, or anyone in the inbox, responds.
 */
export const emergencyAlerts = pgTable(
  'emergency_alerts',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantId(),
    conversationId: uuid('conversation_id').notNull(),
    /** The next call-out to make, counted from 0. */
    nextStep: integer('next_step').notNull().default(0),
    acknowledgedAt: timestamp('acknowledged_at', { withTimezone: true }),
    /** The contact's name, or null when it was handled in the inbox. */
    acknowledgedBy: text('acknowledged_by'),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: 'emergency_alerts_conversation_fk',
      columns: [t.tenantId, t.conversationId],
      foreignColumns: [conversations.tenantId, conversations.id],
    }).onDelete('cascade'),
    // One open alert per conversation at a time.
    uniqueIndex('emergency_alerts_one_open')
      .on(t.tenantId, t.conversationId)
      .where(sql`${t.acknowledgedAt} is null`),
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
    /** Who wrote it. */
    author: text('author').$type<MessageAuthor>().notNull(),
    /** The team member, when a person wrote it. */
    authorMembershipId: uuid('author_membership_id'),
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
    // The month's message count, read by the send gate for every message on a limited plan.
    index('messages_tenant_created_idx').on(t.tenantId, t.createdAt),
    foreignKey({
      name: 'messages_author_fk',
      columns: [t.tenantId, t.authorMembershipId],
      foreignColumns: [memberships.tenantId, memberships.id],
    }),
    check('messages_direction_valid', sql`${t.direction} in ('inbound', 'outbound')`),
    check(
      'messages_author_valid',
      sql`${t.author} in ('customer', 'assistant', 'staff', 'system') and (${t.author} = 'customer') = (${t.direction} = 'inbound')`,
    ),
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
