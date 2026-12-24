import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  foreignKey,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import type {
  ConsentPurpose,
  DuplicateReason,
  IdentityKind,
  LeadSource,
  LeadStatus,
  TimelineEventType,
  Utm,
} from '@quotering/shared';
import { tenantPolicy } from '../rls';
import { services } from './business';
import { memberships, tenants, users } from './identity';

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();
const updatedAt = () => timestamp('updated_at', { withTimezone: true }).notNull().defaultNow();
const tenantId = () =>
  uuid('tenant_id')
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' });

/**
 * A customer or prospective customer of one business. The same person contacting two businesses
 * is two unrelated contacts: nothing about a contact is shared between tenants.
 */
export const contacts = pgTable(
  'contacts',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantId(),
    name: text('name').notNull(),
    /** The name with case, accents and punctuation removed, for comparing two contacts. */
    nameKey: text('name_key').notNull(),
    /** Set when this contact was merged into another. A merged contact owns nothing any more. */
    mergedIntoId: uuid('merged_into_id'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('contacts_tenant_id_unique').on(t.tenantId, t.id),
    foreignKey({
      name: 'contacts_merged_into_fk',
      columns: [t.tenantId, t.mergedIntoId],
      foreignColumns: [t.tenantId, t.id],
    }),
    index('contacts_tenant_name_key_idx').on(t.tenantId, t.nameKey),
    check(
      'contacts_not_merged_into_self',
      sql`${t.mergedIntoId} is null or ${t.mergedIntoId} <> ${t.id}`,
    ),
    tenantPolicy(),
  ],
);

/**
 * A phone number or email address of a contact, in normalised form (E.164, lower-case email).
 * Two contacts may share a value while a possible duplicate awaits review, so the value is not
 * unique on its own.
 */
export const contactIdentities = pgTable(
  'contact_identities',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantId(),
    contactId: uuid('contact_id').notNull(),
    kind: text('kind').$type<IdentityKind>().notNull(),
    value: text('value').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: 'contact_identities_contact_fk',
      columns: [t.tenantId, t.contactId],
      foreignColumns: [contacts.tenantId, contacts.id],
    }).onDelete('cascade'),
    unique('contact_identities_unique').on(t.contactId, t.kind, t.value),
    index('contact_identities_lookup_idx').on(t.tenantId, t.kind, t.value),
    check('contact_identities_kind_valid', sql`${t.kind} in ('phone', 'email')`),
    check(
      'contact_identities_value_format',
      sql`(${t.kind} = 'phone' and ${t.value} ~ '^\\+[1-9][0-9]{6,14}$')
        or (${t.kind} = 'email' and ${t.value} = lower(${t.value}) and ${t.value} like '%_@_%')`,
    ),
    tenantPolicy(),
  ],
);

/**
 * What a contact agreed to, when, and the exact words they were shown. Rows are only added: a
 * later answer is a new row, and the latest row per purpose is the current answer.
 */
export const consentRecords = pgTable(
  'consent_records',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantId(),
    contactId: uuid('contact_id').notNull(),
    purpose: text('purpose').$type<ConsentPurpose>().notNull(),
    granted: boolean('granted').notNull(),
    /** Where the answer was given, for example `web_form` or `staff`. */
    source: text('source').notNull(),
    /** The sentence the person agreed to, as shown to them. */
    wording: text('wording'),
    recordedByUserId: uuid('recorded_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: 'consent_records_contact_fk',
      columns: [t.tenantId, t.contactId],
      foreignColumns: [contacts.tenantId, contacts.id],
    }).onDelete('cascade'),
    index('consent_records_contact_idx').on(t.tenantId, t.contactId, t.createdAt),
    check('consent_records_purpose_valid', sql`${t.purpose} in ('contact', 'marketing')`),
    tenantPolicy(),
  ],
);

/** One request for work from a contact. */
export const leads = pgTable(
  'leads',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantId(),
    contactId: uuid('contact_id').notNull(),
    serviceId: uuid('service_id'),
    status: text('status').$type<LeadStatus>().notNull().default('new'),
    source: text('source').$type<LeadSource>().notNull(),
    message: text('message'),
    postalCode: text('postal_code'),
    /** Whether the postal code was inside the service area when the lead arrived. Null if unknown. */
    inServiceArea: boolean('in_service_area'),
    assignedMembershipId: uuid('assigned_membership_id'),
    lostReason: text('lost_reason'),
    referredBy: text('referred_by'),
    utm: jsonb('utm').$type<Utm>().notNull(),
    referrer: text('referrer'),
    landingPage: text('landing_page'),
    /** Created while the business was in test mode. Excluded from reports. */
    isTest: boolean('is_test').notNull().default(false),
    /** Supplied by the sender so a repeated submission creates one lead. */
    idempotencyKey: text('idempotency_key'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('leads_tenant_id_unique').on(t.tenantId, t.id),
    foreignKey({
      name: 'leads_contact_fk',
      columns: [t.tenantId, t.contactId],
      foreignColumns: [contacts.tenantId, contacts.id],
    }),
    foreignKey({
      name: 'leads_service_fk',
      columns: [t.tenantId, t.serviceId],
      foreignColumns: [services.tenantId, services.id],
    }),
    foreignKey({
      name: 'leads_assignee_fk',
      columns: [t.tenantId, t.assignedMembershipId],
      foreignColumns: [memberships.tenantId, memberships.id],
    }),
    uniqueIndex('leads_idempotency_unique')
      .on(t.tenantId, t.idempotencyKey)
      .where(sql`${t.idempotencyKey} is not null`),
    index('leads_tenant_created_idx').on(t.tenantId, t.createdAt, t.id),
    index('leads_tenant_status_idx').on(t.tenantId, t.status, t.createdAt),
    index('leads_contact_idx').on(t.tenantId, t.contactId),
    check(
      'leads_status_valid',
      sql`${t.status} in ('new', 'contacted', 'qualified', 'booked', 'won', 'lost')`,
    ),
    check(
      'leads_source_valid',
      sql`${t.source} in ('web_form', 'phone', 'sms', 'whatsapp', 'email', 'chat', 'referral', 'walk_in', 'facebook', 'google', 'other')`,
    ),
    check('leads_lost_reason_only_when_lost', sql`${t.lostReason} is null or ${t.status} = 'lost'`),
    tenantPolicy(),
  ],
);

/**
 * The history of a contact: what happened, when, and who did it. Events belong to the contact
 * and usually to one of its leads, so a merged contact keeps the history of both.
 */
export const timelineEvents = pgTable(
  'timeline_events',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantId(),
    contactId: uuid('contact_id').notNull(),
    leadId: uuid('lead_id'),
    type: text('type').$type<TimelineEventType>().notNull(),
    actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
    data: jsonb('data').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: 'timeline_events_contact_fk',
      columns: [t.tenantId, t.contactId],
      foreignColumns: [contacts.tenantId, contacts.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'timeline_events_lead_fk',
      columns: [t.tenantId, t.leadId],
      foreignColumns: [leads.tenantId, leads.id],
    }).onDelete('cascade'),
    index('timeline_events_contact_idx').on(t.tenantId, t.contactId, t.createdAt),
    index('timeline_events_lead_idx').on(t.tenantId, t.leadId),
    tenantPolicy(),
  ],
);

/**
 * Two contacts that may be the same person. Nothing is merged automatically: a team member
 * reviews each pair and either merges or dismisses it.
 */
export const duplicateCandidates = pgTable(
  'duplicate_candidates',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantId(),
    /** The pair is stored in a fixed order so the same two contacts are recorded once. */
    contactAId: uuid('contact_a_id').notNull(),
    contactBId: uuid('contact_b_id').notNull(),
    reason: text('reason').$type<DuplicateReason>().notNull(),
    status: text('status').$type<'pending' | 'merged' | 'dismissed'>().notNull().default('pending'),
    resolvedByUserId: uuid('resolved_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: 'duplicate_candidates_a_fk',
      columns: [t.tenantId, t.contactAId],
      foreignColumns: [contacts.tenantId, contacts.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'duplicate_candidates_b_fk',
      columns: [t.tenantId, t.contactBId],
      foreignColumns: [contacts.tenantId, contacts.id],
    }).onDelete('cascade'),
    unique('duplicate_candidates_pair_unique').on(t.tenantId, t.contactAId, t.contactBId),
    index('duplicate_candidates_status_idx').on(t.tenantId, t.status),
    check('duplicate_candidates_ordered', sql`${t.contactAId} < ${t.contactBId}`),
    check(
      'duplicate_candidates_status_valid',
      sql`${t.status} in ('pending', 'merged', 'dismissed')`,
    ),
    tenantPolicy(),
  ],
);
