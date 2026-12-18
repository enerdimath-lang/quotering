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
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import type { FeatureOverrides, Plan } from '@quotering/shared';
import { TENANT_ROLES, type TenantRole } from '@quotering/shared';
import {
  appRole,
  currentTenantId,
  currentUserId,
  INVITE_TOKEN_SQL,
  PUBLIC_SLUG_SQL,
  platformScope,
  tenantMatch,
  tenantOrPlatformPolicy,
} from '../rls';

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();
const updatedAt = () => timestamp('updated_at', { withTimezone: true }).notNull().defaultNow();

const roleCheck = (column: string) =>
  sql.raw(`${column} in (${TENANT_ROLES.map((r) => `'${r}'`).join(', ')})`);

/**
 * A person who can sign in. Not tenant-owned: one user may belong to several businesses.
 * No row-level security; reachable only through the identity services.
 */
export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey(),
    /** Stored trimmed and lower-cased. */
    email: text('email').notNull(),
    name: text('name').notNull(),
    passwordHash: text('password_hash').notNull(),
    emailVerifiedAt: timestamp('email_verified_at', { withTimezone: true }),
    isPlatformAdmin: boolean('is_platform_admin').notNull().default(false),
    status: text('status').notNull().default('active'),
    /** The authenticator app's shared secret, encrypted. Set once two-step sign-in is on. */
    totpSecret: text('totp_secret'),
    /** A secret being set up, encrypted, until the first code proves the app has it. */
    totpPendingSecret: text('totp_pending_secret'),
    totpEnabledAt: timestamp('totp_enabled_at', { withTimezone: true }),
    /** The last time step a code was accepted for, so a code works once. */
    totpLastStep: integer('totp_last_step'),
    /** Wrong second-step codes in a row, across all sign-in attempts. */
    mfaFailures: integer('mfa_failures').notNull().default(0),
    /** Until then, no second-step code is accepted at all. */
    mfaLockedUntil: timestamp('mfa_locked_until', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('users_email_unique').on(t.email),
    check('users_email_lowercase', sql`${t.email} = lower(${t.email})`),
    check('users_status_valid', sql`${t.status} in ('active', 'disabled')`),
    check('users_totp_complete', sql`(${t.totpSecret} is null) = (${t.totpEnabledAt} is null)`),
  ],
);

/**
 * The second step of a sign-in with an authenticator app. The password was right; a code is still
 * needed. Only the hash of the value the browser holds is stored, and it works for five minutes.
 */
export const mfaChallenges = pgTable(
  'mfa_challenges',
  {
    id: uuid('id').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull(),
    attempts: integer('attempts').notNull().default(0),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('mfa_challenges_token_unique').on(t.tokenHash)],
);

/** One-time codes for signing in without the authenticator app. Stored as hashes. */
export const mfaRecoveryCodes = pgTable(
  'mfa_recovery_codes',
  {
    id: uuid('id').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    codeHash: text('code_hash').notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('mfa_recovery_codes_unique').on(t.userId, t.codeHash)],
);

/** A signed-in browser. Only the SHA-256 hash of the cookie value is stored. */
export const sessions = pgTable(
  'sessions',
  {
    id: uuid('id').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull(),
    createdAt: createdAt(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }).notNull().defaultNow(),
    /** Idle expiry. Extended while the session is used. */
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    /** Hard limit. Never extended. */
    absoluteExpiresAt: timestamp('absolute_expires_at', { withTimezone: true }).notNull(),
    userAgent: text('user_agent'),
    /** Truncated address (/24 or /48), enough to recognise a device without storing a full IP. */
    ipPrefix: text('ip_prefix'),
  },
  (t) => [
    uniqueIndex('sessions_token_hash_unique').on(t.tokenHash),
    index('sessions_user_id_idx').on(t.userId),
  ],
);

/** Single-use tokens for email verification and password reset. Stored hashed. */
export const authTokens = pgTable(
  'auth_tokens',
  {
    id: uuid('id').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    purpose: text('purpose').notNull(),
    tokenHash: text('token_hash').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('auth_tokens_token_hash_unique').on(t.tokenHash),
    index('auth_tokens_user_purpose_idx').on(t.userId, t.purpose),
    check('auth_tokens_purpose_valid', sql`${t.purpose} in ('verify_email', 'reset_password')`),
  ],
);

/** A business account. */
export const tenants = pgTable(
  'tenants',
  {
    id: uuid('id').primaryKey(),
    name: text('name').notNull(),
    /** Used in public URLs. Lower-case letters, digits and dashes. */
    slug: text('slug').notNull(),
    status: text('status').notNull().default('active'),
    suspendedReason: text('suspended_reason'),
    /** Set by the platform only; a trigger refuses any other change. */
    plan: text('plan').$type<Plan>().notNull().default('trial'),
    featureOverrides: jsonb('feature_overrides').$type<FeatureOverrides>().notNull().default({}),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('tenants_slug_unique').on(t.slug),
    check('tenants_plan_valid', sql`${t.plan} in ('trial', 'starter', 'pro')`),
    check('tenants_slug_format', sql`${t.slug} ~ '^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])$'`),
    check('tenants_status_valid', sql`${t.status} in ('active', 'suspended')`),
    pgPolicy('tenant_self', {
      as: 'permissive',
      for: 'all',
      to: appRole,
      using: sql`${t.id} = ${currentTenantId} or ${platformScope}`,
      withCheck: sql`${t.id} = ${currentTenantId} or ${platformScope}`,
    }),
    // A signed-in user may read the businesses they belong to, to choose one.
    pgPolicy('member_read', {
      as: 'permissive',
      for: 'select',
      to: appRole,
      using: sql`exists (select 1 from memberships m where m.tenant_id = ${t.id} and m.user_id = ${currentUserId})`,
    }),
    // A public page (the request form) names the business by its slug. That reveals one active
    // business to the transaction and nothing else; the slug is public by design.
    pgPolicy('public_by_slug', {
      as: 'permissive',
      for: 'select',
      to: appRole,
      using: sql`${t.slug} = ${sql.raw(PUBLIC_SLUG_SQL)} and ${t.status} = 'active'`,
    }),
  ],
);

/** A user's role in one business. */
export const memberships = pgTable(
  'memberships',
  {
    id: uuid('id').primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text('role').$type<TenantRole>().notNull(),
    status: text('status').notNull().default('active'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('memberships_tenant_user_unique').on(t.tenantId, t.userId),
    unique('memberships_tenant_id_unique').on(t.tenantId, t.id),
    index('memberships_user_id_idx').on(t.userId),
    check('memberships_role_valid', roleCheck('role')),
    check('memberships_status_valid', sql`${t.status} in ('active', 'disabled')`),
    tenantOrPlatformPolicy(),
    pgPolicy('own_memberships', {
      as: 'permissive',
      for: 'select',
      to: appRole,
      using: sql`${t.userId} = ${currentUserId}`,
    }),
  ],
);

/** An invitation to join a business. The emailed token is stored hashed. */
export const invitations = pgTable(
  'invitations',
  {
    id: uuid('id').primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    email: text('email').notNull(),
    role: text('role').$type<TenantRole>().notNull(),
    tokenHash: text('token_hash').notNull(),
    invitedByUserId: uuid('invited_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('invitations_token_hash_unique').on(t.tokenHash),
    // One open invitation per address per business.
    uniqueIndex('invitations_open_unique')
      .on(t.tenantId, t.email)
      .where(sql`${t.acceptedAt} is null and ${t.revokedAt} is null`),
    check('invitations_email_lowercase', sql`${t.email} = lower(${t.email})`),
    check('invitations_role_valid', roleCheck('role')),
    tenantOrPlatformPolicy(),
    // Whoever holds the token may read that one invitation before they have any membership.
    pgPolicy('by_token', {
      as: 'permissive',
      for: 'select',
      to: appRole,
      using: sql`${t.tokenHash} = ${sql.raw(INVITE_TOKEN_SQL)}`,
    }),
  ],
);

/**
 * Append-only record of security-relevant actions. `tenant_id` is null for events that happen
 * outside any business (failed sign-in, platform actions on users).
 */
export const auditEvents = pgTable(
  'audit_events',
  {
    id: uuid('id').primaryKey(),
    tenantId: uuid('tenant_id'),
    actorUserId: uuid('actor_user_id'),
    /** `area.action`, for example `member.role_changed`. */
    action: text('action').notNull(),
    targetType: text('target_type'),
    targetId: text('target_id'),
    /** Structured, non-sensitive context. Never message bodies, tokens or full addresses. */
    metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
    ipPrefix: text('ip_prefix'),
    createdAt: createdAt(),
  },
  (t) => [
    index('audit_events_tenant_created_idx').on(t.tenantId, t.createdAt.desc(), t.id.desc()),
    index('audit_events_actor_idx').on(t.actorUserId, t.createdAt.desc()),
    foreignKey({ columns: [t.tenantId], foreignColumns: [tenants.id] }).onDelete('cascade'),
    pgPolicy('tenant_isolation', {
      as: 'permissive',
      for: 'all',
      to: appRole,
      using: sql`${tenantMatch} or ${platformScope}`,
      // Events without a tenant can be written from any scope, but read only by the platform.
      withCheck: sql`${tenantMatch} or ${platformScope} or ${t.tenantId} is null`,
    }),
  ],
);
