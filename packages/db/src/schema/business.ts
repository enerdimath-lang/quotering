import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import type {
  AiSettings,
  AnswerType,
  Currency,
  EmergencySettings,
  Industry,
  NotificationSettings,
  PriceKind,
  RecoverySettings,
  ReviewSettings,
  EvidenceSettings,
  SchedulingSettings,
  ServiceAreaKind,
} from '@quotering/shared';
import { tenantPolicy } from '../rls';
import { memberships, tenants, users } from './identity';

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();
const updatedAt = () => timestamp('updated_at', { withTimezone: true }).notNull().defaultNow();
const tenantId = () =>
  uuid('tenant_id')
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' });

/**
 * One row per business: its contact details, locale and settings. Created the first time the
 * business saves its profile; until then readers fall back to defaults.
 */
export const businessProfiles = pgTable(
  'business_profiles',
  {
    tenantId: uuid('tenant_id')
      .primaryKey()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    legalName: text('legal_name'),
    /** E.164. */
    phone: text('phone'),
    email: text('email'),
    website: text('website'),
    industry: text('industry').$type<Industry>(),
    /** ISO 3166-1 alpha-2. */
    country: text('country'),
    /** IANA name, for example America/Chicago. */
    timeZone: text('time_zone'),
    currency: text('currency').$type<Currency>(),
    /** `test` sends nothing to real customers. Every business starts here. */
    mode: text('mode').$type<'test' | 'live'>().notNull().default('test'),
    activatedAt: timestamp('activated_at', { withTimezone: true }),
    /** Validated against the shared schemas on every write and read. */
    aiSettings: jsonb('ai_settings').$type<Partial<AiSettings>>().notNull().default({}),
    emergencySettings: jsonb('emergency_settings')
      .$type<Partial<EmergencySettings>>()
      .notNull()
      .default({}),
    notificationSettings: jsonb('notification_settings')
      .$type<Partial<NotificationSettings>>()
      .notNull()
      .default({}),
    /** Missed-call reply settings. Validated by `recoverySettingsSchema` on every read and write. */
    recoverySettings: jsonb('recovery_settings')
      .$type<Partial<RecoverySettings>>()
      .notNull()
      .default({}),
    /** Booking rules. Validated by `schedulingSettingsSchema` on every read and write. */
    schedulingSettings: jsonb('scheduling_settings')
      .$type<Partial<SchedulingSettings>>()
      .notNull()
      .default({}),
    /** Review requests. Validated by `reviewSettingsSchema` on every read and write. */
    reviewSettings: jsonb('review_settings').$type<Partial<ReviewSettings>>().notNull().default({}),
    /** How long photos and videos are kept. Validated by `evidenceSettingsSchema`. */
    evidenceSettings: jsonb('evidence_settings')
      .$type<Partial<EvidenceSettings>>()
      .notNull()
      .default({}),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check('business_profiles_mode_valid', sql`${t.mode} in ('test', 'live')`),
    check(
      'business_profiles_country_format',
      sql`${t.country} is null or ${t.country} ~ '^[A-Z]{2}$'`,
    ),
    check(
      'business_profiles_phone_format',
      sql`${t.phone} is null or ${t.phone} ~ '^\\+[1-9][0-9]{6,14}$'`,
    ),
    tenantPolicy(),
  ],
);

/** A place the business operates from. */
export const locations = pgTable(
  'locations',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantId(),
    name: text('name').notNull(),
    line1: text('line1').notNull(),
    line2: text('line2'),
    city: text('city').notNull(),
    region: text('region'),
    postalCode: text('postal_code').notNull(),
    country: text('country').notNull(),
    isPrimary: boolean('is_primary').notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('locations_tenant_idx').on(t.tenantId),
    // At most one primary location per business.
    uniqueIndex('locations_one_primary')
      .on(t.tenantId)
      .where(sql`${t.isPrimary}`),
    check('locations_country_format', sql`${t.country} ~ '^[A-Z]{2}$'`),
    tenantPolicy(),
  ],
);

/** Which version of an industry template a business has applied. */
export const tenantTemplates = pgTable(
  'tenant_templates',
  {
    tenantId: tenantId(),
    templateKey: text('template_key').notNull(),
    version: integer('version').notNull(),
    appliedByUserId: uuid('applied_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    appliedAt: timestamp('applied_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.templateKey] }), tenantPolicy()],
);

/** Something the business sells. */
export const services = pgTable(
  'services',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantId(),
    /** Stable identifier within the business. Template services keep the template's key. */
    key: text('key').notNull(),
    name: text('name').notNull(),
    description: text('description'),
    category: text('category'),
    durationMinutes: integer('duration_minutes'),
    emergencyEligible: boolean('emergency_eligible').notNull().default(false),
    active: boolean('active').notNull().default(true),
    templateKey: text('template_key'),
    templateVersion: integer('template_version'),
    sortOrder: integer('sort_order').notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('services_tenant_key_unique').on(t.tenantId, t.key),
    // Target for composite foreign keys, so a child row can never point at another tenant's service.
    unique('services_tenant_id_unique').on(t.tenantId, t.id),
    check(
      'services_duration_valid',
      sql`${t.durationMinutes} is null or ${t.durationMinutes} between 15 and 1440`,
    ),
    check('services_key_format', sql`${t.key} ~ '^[a-z0-9][a-z0-9-]{0,62}$'`),
    tenantPolicy(),
  ],
);

/** A question asked when a customer requests a service. */
export const serviceQuestions = pgTable(
  'service_questions',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantId(),
    serviceId: uuid('service_id').notNull(),
    key: text('key').notNull(),
    prompt: text('prompt').notNull(),
    answerType: text('answer_type').$type<AnswerType>().notNull(),
    options: jsonb('options').$type<string[]>().notNull().default([]),
    required: boolean('required').notNull().default(false),
    sortOrder: integer('sort_order').notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: 'service_questions_service_fk',
      columns: [t.tenantId, t.serviceId],
      foreignColumns: [services.tenantId, services.id],
    }).onDelete('cascade'),
    unique('service_questions_service_key_unique').on(t.serviceId, t.key),
    check(
      'service_questions_answer_type_valid',
      sql`${t.answerType} in ('text', 'number', 'yes_no', 'single_choice', 'multi_choice', 'photo')`,
    ),
    tenantPolicy(),
  ],
);

/**
 * A line in the pricebook. Amounts are whole cents in the business's currency. Kept apart from
 * `services` because fewer people may read prices than may read the service list.
 */
export const priceItems = pgTable(
  'price_items',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantId(),
    serviceId: uuid('service_id'),
    name: text('name').notNull(),
    kind: text('kind').$type<PriceKind>().notNull(),
    amountCents: bigint('amount_cents', { mode: 'number' }),
    maxAmountCents: bigint('max_amount_cents', { mode: 'number' }),
    unitLabel: text('unit_label'),
    taxable: boolean('taxable').notNull().default(true),
    active: boolean('active').notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: 'price_items_service_fk',
      columns: [t.tenantId, t.serviceId],
      foreignColumns: [services.tenantId, services.id],
    }).onDelete('cascade'),
    index('price_items_tenant_idx').on(t.tenantId),
    check(
      'price_items_kind_valid',
      sql`${t.kind} in ('fixed', 'starting_at', 'range', 'hourly', 'per_unit', 'quote_required')`,
    ),
    // The same rules the API validates, so no code path can store an impossible price.
    check(
      'price_items_amounts_valid',
      sql`(${t.amountCents} is null or ${t.amountCents} >= 0)
        and (${t.maxAmountCents} is null or ${t.maxAmountCents} > ${t.amountCents})
        and ((${t.kind} = 'quote_required') = (${t.amountCents} is null))
        and ((${t.kind} = 'range') = (${t.maxAmountCents} is not null))`,
    ),
    tenantPolicy(),
  ],
);

/** A postal code, postal district or city the business serves. */
export const serviceAreas = pgTable(
  'service_areas',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantId(),
    kind: text('kind').$type<ServiceAreaKind>().notNull(),
    /** Normalised: postal codes as stored by the shared rules, cities lower-cased. */
    value: text('value').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('service_areas_unique').on(t.tenantId, t.kind, t.value),
    check('service_areas_kind_valid', sql`${t.kind} in ('postal_code', 'postal_prefix', 'city')`),
    tenantPolicy(),
  ],
);

/** One span of the weekly opening hours, in minutes from local midnight. */
export const businessHours = pgTable(
  'business_hours',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantId(),
    /** 0 is Sunday. */
    weekday: smallint('weekday').notNull(),
    opensMinute: smallint('opens_minute').notNull(),
    closesMinute: smallint('closes_minute').notNull(),
  },
  (t) => [
    index('business_hours_tenant_idx').on(t.tenantId),
    check('business_hours_weekday_valid', sql`${t.weekday} between 0 and 6`),
    check(
      'business_hours_span_valid',
      sql`${t.opensMinute} >= 0 and ${t.closesMinute} <= 1440 and ${t.opensMinute} < ${t.closesMinute}`,
    ),
    tenantPolicy(),
  ],
);

/** A dated exception to the weekly hours: closed, or open for reduced hours. */
export const holidays = pgTable(
  'holidays',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantId(),
    name: text('name').notNull(),
    startDate: date('start_date').notNull(),
    endDate: date('end_date').notNull(),
    /** Both null when closed all day. */
    opensMinute: smallint('opens_minute'),
    closesMinute: smallint('closes_minute'),
    createdAt: createdAt(),
  },
  (t) => [
    index('holidays_tenant_start_idx').on(t.tenantId, t.startDate),
    check('holidays_range_valid', sql`${t.endDate} >= ${t.startDate}`),
    check(
      // A comparison with a missing time is unknown, which a check accepts: require both explicitly.
      'holidays_hours_valid',
      sql`(${t.opensMinute} is null and ${t.closesMinute} is null)
        or (${t.opensMinute} is not null and ${t.closesMinute} is not null
          and ${t.opensMinute} >= 0 and ${t.closesMinute} <= 1440 and ${t.opensMinute} < ${t.closesMinute})`,
    ),
    tenantPolicy(),
  ],
);

/** Which services a team member can carry out. Used later to assign work. */
export const memberServices = pgTable(
  'member_services',
  {
    tenantId: tenantId(),
    membershipId: uuid('membership_id').notNull(),
    serviceId: uuid('service_id').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.membershipId, t.serviceId] }),
    foreignKey({
      name: 'member_services_membership_fk',
      columns: [t.tenantId, t.membershipId],
      foreignColumns: [memberships.tenantId, memberships.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'member_services_service_fk',
      columns: [t.tenantId, t.serviceId],
      foreignColumns: [services.tenantId, services.id],
    }).onDelete('cascade'),
    tenantPolicy(),
  ],
);
