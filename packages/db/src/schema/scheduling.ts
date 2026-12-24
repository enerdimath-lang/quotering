import { sql } from 'drizzle-orm';
import {
  boolean,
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
  AppointmentStatus,
  CalendarProviderName,
  PolicyReason,
  SyncStatus,
} from '@quotering/shared';
import { tenantPolicy } from '../rls';
import { services } from './business';
import { memberships, tenants, users } from './identity';
import { contacts, leads } from './leads';

const tenantId = () =>
  uuid('tenant_id')
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' });
const instant = (name: string) => timestamp(name, { withTimezone: true });

/**
 * A visit by one technician to one customer.
 *
 * The database itself refuses two scheduled visits of one technician that overlap (an exclusion
 * constraint added in the migration), so the rule holds whatever the application does.
 */
export const appointments = pgTable(
  'appointments',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantId(),
    contactId: uuid('contact_id').notNull(),
    leadId: uuid('lead_id'),
    serviceId: uuid('service_id'),
    /** Null only while the request waits for approval without a technician. */
    technicianMembershipId: uuid('technician_membership_id'),
    status: text('status').$type<AppointmentStatus>().notNull(),
    startsAt: instant('starts_at').notNull(),
    endsAt: instant('ends_at').notNull(),
    /** The business's time zone when the appointment was made. */
    timeZone: text('time_zone').notNull(),
    address: text('address'),
    postalCode: text('postal_code'),
    notes: text('notes'),
    isEmergency: boolean('is_emergency').notNull().default(false),
    /** Why the request was outside the rules. Empty for an ordinary booking. */
    policyReasons: jsonb('policy_reasons').$type<PolicyReason[]>().notNull().default([]),
    /** The customer agreed to texts about this appointment. */
    remindersConsent: boolean('reminders_consent').notNull().default(false),
    /** The start time the customer was last told. Null when they were never told one. */
    announcedStartsAt: instant('announced_starts_at'),
    /** Counts what the customer was told, so each change is its own message. */
    announcements: integer('announcements').notNull().default(0),
    syncStatus: text('sync_status').$type<SyncStatus>().notNull().default('not_needed'),
    /** The id of the entry in the connected calendar, once written. */
    externalEventId: text('external_event_id'),
    syncAttempts: integer('sync_attempts').notNull().default(0),
    cancelReason: text('cancel_reason'),
    /** One appointment per key: creating it again returns the first. */
    idempotencyKey: text('idempotency_key'),
    createdByUserId: uuid('created_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    createdAt: instant('created_at').notNull().defaultNow(),
    updatedAt: instant('updated_at').notNull().defaultNow(),
  },
  (t) => [
    unique('appointments_tenant_id_unique').on(t.tenantId, t.id),
    uniqueIndex('appointments_idempotency_unique')
      .on(t.tenantId, t.idempotencyKey)
      .where(sql`${t.idempotencyKey} is not null`),
    index('appointments_calendar_idx').on(t.tenantId, t.startsAt),
    index('appointments_contact_idx').on(t.tenantId, t.contactId),
    index('appointments_lead_idx').on(t.tenantId, t.leadId),
    index('appointments_technician_idx').on(t.tenantId, t.technicianMembershipId, t.startsAt),
    index('appointments_sync_idx')
      .on(t.syncStatus)
      .where(sql`${t.syncStatus} = 'pending'`),
    foreignKey({
      name: 'appointments_contact_fk',
      columns: [t.tenantId, t.contactId],
      foreignColumns: [contacts.tenantId, contacts.id],
    }),
    foreignKey({
      name: 'appointments_lead_fk',
      columns: [t.tenantId, t.leadId],
      foreignColumns: [leads.tenantId, leads.id],
    }),
    foreignKey({
      name: 'appointments_service_fk',
      columns: [t.tenantId, t.serviceId],
      foreignColumns: [services.tenantId, services.id],
    }),
    foreignKey({
      name: 'appointments_technician_fk',
      columns: [t.tenantId, t.technicianMembershipId],
      foreignColumns: [memberships.tenantId, memberships.id],
    }),
    check(
      'appointments_status_valid',
      sql`${t.status} in ('pending_approval', 'scheduled', 'completed', 'cancelled', 'no_show')`,
    ),
    check(
      'appointments_sync_valid',
      sql`${t.syncStatus} in ('not_needed', 'pending', 'synced', 'failed')`,
    ),
    check('appointments_span_valid', sql`${t.endsAt} > ${t.startsAt}`),
    // Anything that holds or held a technician's time names the technician.
    check(
      'appointments_technician_present',
      sql`${t.status} in ('pending_approval', 'cancelled') or ${t.technicianMembershipId} is not null`,
    ),
    check(
      'appointments_cancel_has_reason',
      sql`${t.status} <> 'cancelled' or ${t.cancelReason} is not null`,
    ),
    tenantPolicy(),
  ],
);

/**
 * A business's link to an external calendar. Tokens are stored encrypted with a key the database
 * never sees; `state_hash` is the one-time value of a connection that is being set up.
 */
export const calendarConnections = pgTable(
  'calendar_connections',
  {
    tenantId: uuid('tenant_id')
      .primaryKey()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    provider: text('provider').$type<CalendarProviderName>().notNull(),
    status: text('status').$type<'connecting' | 'connected'>().notNull(),
    account: text('account'),
    calendarId: text('calendar_id'),
    encryptedRefreshToken: text('encrypted_refresh_token'),
    stateHash: text('state_hash'),
    stateExpiresAt: instant('state_expires_at'),
    connectedByUserId: uuid('connected_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    connectedAt: instant('connected_at'),
    createdAt: instant('created_at').notNull().defaultNow(),
    updatedAt: instant('updated_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('calendar_connections_state_unique')
      .on(t.stateHash)
      .where(sql`${t.stateHash} is not null`),
    check('calendar_connections_provider_valid', sql`${t.provider} in ('google')`),
    check('calendar_connections_status_valid', sql`${t.status} in ('connecting', 'connected')`),
    check(
      'calendar_connections_connected_has_token',
      sql`${t.status} <> 'connected' or ${t.encryptedRefreshToken} is not null`,
    ),
    tenantPolicy(),
  ],
);
