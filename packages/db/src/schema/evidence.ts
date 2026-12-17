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
  AnalysisStatus,
  EvidenceKind,
  EvidenceSource,
  ImageAnalysis,
  ReviewStatus,
} from '@quotering/shared';
import { tenantPolicy } from '../rls';
import { tenants, users } from './identity';
import { contacts, leads } from './leads';

const tenantId = () =>
  uuid('tenant_id')
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' });
const instant = (name: string) => timestamp(name, { withTimezone: true });

/**
 * A link a customer can use to send photos for one lead. The token in the link is stored as a
 * hash; the link stops working when it expires or has taken its number of files.
 */
export const evidenceRequests = pgTable(
  'evidence_requests',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantId(),
    leadId: uuid('lead_id').notNull(),
    contactId: uuid('contact_id').notNull(),
    tokenHash: text('token_hash').notNull(),
    expiresAt: instant('expires_at').notNull(),
    maxFiles: integer('max_files').notNull(),
    /** What the customer is asked to photograph. */
    note: text('note'),
    createdByUserId: uuid('created_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    createdAt: instant('created_at').notNull().defaultNow(),
  },
  (t) => [
    unique('evidence_requests_tenant_id_unique').on(t.tenantId, t.id),
    uniqueIndex('evidence_requests_token_unique').on(t.tokenHash),
    index('evidence_requests_lead_idx').on(t.tenantId, t.leadId),
    foreignKey({
      name: 'evidence_requests_lead_fk',
      columns: [t.tenantId, t.leadId],
      foreignColumns: [leads.tenantId, leads.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'evidence_requests_contact_fk',
      columns: [t.tenantId, t.contactId],
      foreignColumns: [contacts.tenantId, contacts.id],
    }),
    check('evidence_requests_max_files_valid', sql`${t.maxFiles} between 1 and 20`),
    tenantPolicy(),
  ],
);

/**
 * One photo or video of a job. The bytes live in file storage under `storage_key`; this row is
 * what is known about them. Removing a file clears the key and keeps the row, so the history of
 * what was received stays.
 */
export const evidenceItems = pgTable(
  'evidence_items',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantId(),
    leadId: uuid('lead_id').notNull(),
    contactId: uuid('contact_id').notNull(),
    requestId: uuid('request_id'),
    source: text('source').$type<EvidenceSource>().notNull(),
    kind: text('kind').$type<EvidenceKind>().notNull(),
    /** Read from the file's own bytes, never taken from the uploader. */
    contentType: text('content_type').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    sha256: text('sha256').notNull(),
    storageKey: text('storage_key'),
    width: integer('width'),
    height: integer('height'),
    originalName: text('original_name'),
    needsRetake: boolean('needs_retake').notNull().default(false),
    analysisStatus: text('analysis_status').$type<AnalysisStatus>().notNull(),
    analysis: jsonb('analysis').$type<ImageAnalysis>(),
    analysisModel: text('analysis_model'),
    reviewStatus: text('review_status').$type<ReviewStatus>().notNull().default('not_reviewed'),
    reviewed: jsonb('reviewed').$type<ImageAnalysis>(),
    reviewNote: text('review_note'),
    reviewedByUserId: uuid('reviewed_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    reviewedAt: instant('reviewed_at'),
    uploadedByUserId: uuid('uploaded_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    deletedAt: instant('deleted_at'),
    createdAt: instant('created_at').notNull().defaultNow(),
  },
  (t) => [
    unique('evidence_items_tenant_id_unique').on(t.tenantId, t.id),
    index('evidence_items_lead_idx').on(t.tenantId, t.leadId, t.createdAt),
    // The same file sent twice for one lead is kept once.
    uniqueIndex('evidence_items_file_unique')
      .on(t.tenantId, t.leadId, t.sha256)
      .where(sql`${t.deletedAt} is null`),
    index('evidence_items_retention_idx')
      .on(t.createdAt)
      .where(sql`${t.deletedAt} is null`),
    foreignKey({
      name: 'evidence_items_lead_fk',
      columns: [t.tenantId, t.leadId],
      foreignColumns: [leads.tenantId, leads.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'evidence_items_contact_fk',
      columns: [t.tenantId, t.contactId],
      foreignColumns: [contacts.tenantId, contacts.id],
    }),
    foreignKey({
      name: 'evidence_items_request_fk',
      columns: [t.tenantId, t.requestId],
      foreignColumns: [evidenceRequests.tenantId, evidenceRequests.id],
    }),
    check('evidence_items_source_valid', sql`${t.source} in ('staff', 'customer_link')`),
    check('evidence_items_kind_valid', sql`${t.kind} in ('image', 'video')`),
    check(
      'evidence_items_analysis_valid',
      sql`${t.analysisStatus} in ('pending', 'done', 'failed', 'unavailable', 'not_applicable')`,
    ),
    check('evidence_items_review_valid', sql`${t.reviewStatus} in ('not_reviewed', 'reviewed')`),
    check('evidence_items_size_valid', sql`${t.sizeBytes} > 0`),
    // A file is either in storage or marked removed, never both and never neither.
    check(
      'evidence_items_stored_or_removed',
      sql`(${t.storageKey} is null) = (${t.deletedAt} is not null)`,
    ),
    tenantPolicy(),
  ],
);
