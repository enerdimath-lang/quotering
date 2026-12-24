import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgPolicy,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import type {
  ApiKeyScope,
  IntegrationProviderName,
  SyncEntity,
  WebhookEvent,
} from '@quotering/shared';
import { API_KEY_HASH_SQL, appRole, tenantOrPlatformPolicy, tenantPolicy } from '../rls';
import { tenants, users } from './identity';

const tenantId = () =>
  uuid('tenant_id')
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' });
const instant = (name: string) => timestamp(name, { withTimezone: true });
const author = (name: string) => uuid(name).references(() => users.id, { onDelete: 'set null' });

/**
 * A business's link to a customer system. Tokens are stored encrypted with a key the database
 * never sees; `state_hash` is the one-time value of a connection that is being set up.
 */
export const integrationConnections = pgTable(
  'integration_connections',
  {
    tenantId: tenantId(),
    provider: text('provider').$type<IntegrationProviderName>().notNull(),
    status: text('status').$type<'connecting' | 'connected' | 'broken'>().notNull(),
    account: text('account'),
    /** The access and refresh tokens, as one encrypted value. */
    encryptedTokens: text('encrypted_tokens'),
    stateHash: text('state_hash'),
    stateExpiresAt: instant('state_expires_at'),
    /** Why the connection stopped working, in our own words. */
    problem: text('problem'),
    lastSyncedAt: instant('last_synced_at'),
    connectedByUserId: author('connected_by_user_id'),
    connectedAt: instant('connected_at'),
    createdAt: instant('created_at').notNull().defaultNow(),
    updatedAt: instant('updated_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'integration_connections_pk', columns: [t.tenantId, t.provider] }),
    uniqueIndex('integration_connections_state_unique')
      .on(t.stateHash)
      .where(sql`${t.stateHash} is not null`),
    check('integration_connections_provider_valid', sql`${t.provider} in ('jobber')`),
    check(
      'integration_connections_status_valid',
      sql`${t.status} in ('connecting', 'connected', 'broken')`,
    ),
    check(
      'integration_connections_connected_has_tokens',
      sql`${t.status} <> 'connected' or ${t.encryptedTokens} is not null`,
    ),
    tenantPolicy(),
  ],
);

/**
 * One record of QuoteRing and its copy in a customer system. The row is what makes sending again
 * safe: once `external_id` is set, the record is changed there, never created a second time.
 */
export const syncRecords = pgTable(
  'sync_records',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantId(),
    provider: text('provider').$type<IntegrationProviderName>().notNull(),
    entity: text('entity').$type<SyncEntity>().notNull(),
    entityId: uuid('entity_id').notNull(),
    externalId: text('external_id'),
    status: text('status').$type<'pending' | 'synced' | 'failed'>().notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    /** Our own description of what went wrong. Never a provider response. */
    lastError: text('last_error'),
    createdAt: instant('created_at').notNull().defaultNow(),
    updatedAt: instant('updated_at').notNull().defaultNow(),
  },
  (t) => [
    unique('sync_records_tenant_id_unique').on(t.tenantId, t.id),
    unique('sync_records_entity_unique').on(t.tenantId, t.provider, t.entity, t.entityId),
    index('sync_records_status_idx').on(t.tenantId, t.status, t.updatedAt),
    check('sync_records_provider_valid', sql`${t.provider} in ('jobber')`),
    check('sync_records_entity_valid', sql`${t.entity} in ('contact', 'lead')`),
    check('sync_records_status_valid', sql`${t.status} in ('pending', 'synced', 'failed')`),
    check(
      'sync_records_synced_has_external',
      sql`${t.status} <> 'synced' or ${t.externalId} is not null`,
    ),
    tenantPolicy(),
  ],
);

/**
 * Something that happened and that other systems may want to hear about. Written in the same
 * transaction as the thing itself, and handed on by a job, so nothing is announced that did not
 * happen and nothing that happened goes unannounced.
 */
export const outboundEvents = pgTable(
  'outbound_events',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantId(),
    type: text('type').$type<WebhookEvent>().notNull(),
    /** The lead, quote or visit the event is about. */
    entityId: uuid('entity_id').notNull(),
    /** Ids and enumerated values only. No names, numbers or message text. */
    data: jsonb('data').$type<Record<string, string | number | boolean | null>>().notNull(),
    createdAt: instant('created_at').notNull().defaultNow(),
    /** Set once the event has been turned into deliveries and sync work. */
    dispatchedAt: instant('dispatched_at'),
  },
  (t) => [
    unique('outbound_events_tenant_id_unique').on(t.tenantId, t.id),
    index('outbound_events_pending_idx')
      .on(t.createdAt)
      .where(sql`${t.dispatchedAt} is null`),
    // The job that hands events on finds them across businesses, then works inside each one.
    tenantOrPlatformPolicy(),
  ],
);

/** An address of the business's own that is told about events. */
export const webhookEndpoints = pgTable(
  'webhook_endpoints',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantId(),
    url: text('url').notNull(),
    events: jsonb('events').$type<WebhookEvent[]>().notNull(),
    /** The signing secret, encrypted. It has to be readable to sign with. */
    encryptedSecret: text('encrypted_secret').notNull(),
    active: boolean('active').notNull().default(true),
    lastDeliveryAt: instant('last_delivery_at'),
    lastStatus: text('last_status').$type<'delivered' | 'failed'>(),
    createdByUserId: author('created_by_user_id'),
    createdAt: instant('created_at').notNull().defaultNow(),
  },
  (t) => [
    unique('webhook_endpoints_tenant_id_unique').on(t.tenantId, t.id),
    unique('webhook_endpoints_url_unique').on(t.tenantId, t.url),
    check('webhook_endpoints_url_https', sql`${t.url} like 'https://%'`),
    check(
      'webhook_endpoints_status_valid',
      sql`${t.lastStatus} is null or ${t.lastStatus} in ('delivered', 'failed')`,
    ),
    tenantPolicy(),
  ],
);

/** One event for one address: what was sent and what came of it. */
export const webhookDeliveries = pgTable(
  'webhook_deliveries',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantId(),
    endpointId: uuid('endpoint_id').notNull(),
    eventId: uuid('event_id').notNull(),
    event: text('event').$type<WebhookEvent>().notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    status: text('status').$type<'pending' | 'delivered' | 'failed'>().notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    responseStatus: integer('response_status'),
    lastError: text('last_error'),
    createdAt: instant('created_at').notNull().defaultNow(),
    deliveredAt: instant('delivered_at'),
  },
  (t) => [
    unique('webhook_deliveries_tenant_id_unique').on(t.tenantId, t.id),
    // One delivery per event and address, however often the event is handed on.
    unique('webhook_deliveries_once').on(t.endpointId, t.eventId),
    index('webhook_deliveries_endpoint_idx').on(t.tenantId, t.endpointId, t.createdAt),
    // Removing an old event removes its deliveries; without this each removal reads them all.
    index('webhook_deliveries_event_idx').on(t.tenantId, t.eventId),
    foreignKey({
      name: 'webhook_deliveries_endpoint_fk',
      columns: [t.tenantId, t.endpointId],
      foreignColumns: [webhookEndpoints.tenantId, webhookEndpoints.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'webhook_deliveries_event_fk',
      columns: [t.tenantId, t.eventId],
      foreignColumns: [outboundEvents.tenantId, outboundEvents.id],
    }).onDelete('cascade'),
    check(
      'webhook_deliveries_status_valid',
      sql`${t.status} in ('pending', 'delivered', 'failed')`,
    ),
    tenantPolicy(),
  ],
);

/** A key for the public API. Only its SHA-256 hash is stored. */
export const apiKeys = pgTable(
  'api_keys',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantId(),
    name: text('name').notNull(),
    /** The first characters, to tell keys apart on screen. */
    prefix: text('prefix').notNull(),
    keyHash: text('key_hash').notNull(),
    scopes: jsonb('scopes').$type<ApiKeyScope[]>().notNull(),
    createdByUserId: author('created_by_user_id'),
    createdAt: instant('created_at').notNull().defaultNow(),
    lastUsedAt: instant('last_used_at'),
    revokedAt: instant('revoked_at'),
  },
  (t) => [
    unique('api_keys_tenant_id_unique').on(t.tenantId, t.id),
    uniqueIndex('api_keys_hash_unique').on(t.keyHash),
    check('api_keys_hash_format', sql`${t.keyHash} ~ '^[0-9a-f]{64}$'`),
    tenantPolicy(),
    // A request presents a key. Presenting its hash reveals the one row for it, which is how the
    // request's business is found. It reveals nothing else and allows no writing.
    pgPolicy('by_key_hash', {
      as: 'permissive',
      for: 'select',
      to: appRole,
      using: sql`${t.keyHash} = ${sql.raw(API_KEY_HASH_SQL)}`,
    }),
  ],
);
