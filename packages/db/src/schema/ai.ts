import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  real,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import type {
  CustomerType,
  Intent,
  QualificationStatus,
  Sentiment,
  Urgency,
} from '@quotering/shared';
import { tenantPolicy } from '../rls';
import { services } from './business';
import { tenants } from './identity';
import { conversations, messages } from './telephony';

const tenantId = () =>
  uuid('tenant_id')
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' });

/** What is known so far about the job a conversation is about. One row per conversation. */
export const qualificationStates = pgTable(
  'qualification_states',
  {
    conversationId: uuid('conversation_id').primaryKey(),
    tenantId: tenantId(),
    status: text('status').$type<QualificationStatus>().notNull().default('collecting'),
    serviceId: uuid('service_id'),
    intent: text('intent').$type<Intent>(),
    urgency: text('urgency').$type<Urgency>(),
    customerType: text('customer_type').$type<CustomerType>(),
    sentiment: text('sentiment').$type<Sentiment>(),
    language: text('language').notNull().default('en'),
    postalCode: text('postal_code'),
    /** Decided by the service-area lookup, never by the model. */
    inServiceArea: boolean('in_service_area'),
    /** The customer's own words about budget. */
    budget: text('budget'),
    /** Validated answers by intake question key. */
    answers: jsonb('answers').$type<Record<string, string>>().notNull().default({}),
    confidence: real('confidence'),
    /** Low-confidence turns in a row. */
    misunderstandings: integer('misunderstandings').notNull().default(0),
    summary: text('summary'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'qualification_states_conversation_fk',
      columns: [t.tenantId, t.conversationId],
      foreignColumns: [conversations.tenantId, conversations.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'qualification_states_service_fk',
      columns: [t.tenantId, t.serviceId],
      foreignColumns: [services.tenantId, services.id],
    }),
    check(
      'qualification_states_status_valid',
      sql`${t.status} in ('collecting', 'qualified', 'handed_over')`,
    ),
    check(
      'qualification_states_confidence_valid',
      sql`${t.confidence} is null or ${t.confidence} between 0 and 1`,
    ),
    tenantPolicy(),
  ],
);

export type AiRunStatus =
  'applied' | 'safety_stop' | 'invalid_output' | 'provider_error' | 'discarded';

/**
 * One row per turn the assistant took, or declined to take. Holds the structured reading and a
 * one-line reason. It holds no message text, no free-text summary and no chain of thought.
 */
export const aiRuns = pgTable(
  'ai_runs',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantId(),
    conversationId: uuid('conversation_id').notNull(),
    /** The customer message this turn answered. One run per message. */
    messageId: uuid('message_id').notNull(),
    status: text('status').$type<AiRunStatus>().notNull(),
    provider: text('provider').notNull(),
    model: text('model'),
    schemaName: text('schema_name').notNull(),
    /** Calls made to the provider for this turn, including the retry. */
    attempts: integer('attempts').notNull().default(0),
    /** The validated classification: enumerated fields and question keys only. */
    output: jsonb('output').$type<Record<string, unknown>>(),
    reason: text('reason'),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    durationMs: integer('duration_ms'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'ai_runs_conversation_fk',
      columns: [t.tenantId, t.conversationId],
      foreignColumns: [conversations.tenantId, conversations.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'ai_runs_message_fk',
      columns: [t.tenantId, t.messageId],
      foreignColumns: [messages.tenantId, messages.id],
    }).onDelete('cascade'),
    unique('ai_runs_tenant_id_unique').on(t.tenantId, t.id),
    uniqueIndex('ai_runs_message_unique').on(t.tenantId, t.messageId),
    index('ai_runs_conversation_idx').on(t.tenantId, t.conversationId, t.createdAt),
    check(
      'ai_runs_status_valid',
      sql`${t.status} in ('applied', 'safety_stop', 'invalid_output', 'provider_error', 'discarded')`,
    ),
    tenantPolicy(),
  ],
);

/** A tool the model asked for during a run, and whether it was allowed. */
export const aiToolCalls = pgTable(
  'ai_tool_calls',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantId(),
    runId: uuid('run_id').notNull(),
    tool: text('tool').notNull(),
    status: text('status').$type<'ok' | 'refused'>().notNull(),
    /** Why it was refused: `unknown_tool`, `invalid_input` or `not_found`. */
    refusedReason: text('refused_reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'ai_tool_calls_run_fk',
      columns: [t.tenantId, t.runId],
      foreignColumns: [aiRuns.tenantId, aiRuns.id],
    }).onDelete('cascade'),
    index('ai_tool_calls_run_idx').on(t.tenantId, t.runId),
    check('ai_tool_calls_status_valid', sql`${t.status} in ('ok', 'refused')`),
    tenantPolicy(),
  ],
);
