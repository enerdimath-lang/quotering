import { createHash } from 'node:crypto';
import {
  and,
  desc,
  eq,
  isNull,
  lt,
  newId,
  schema,
  sql,
  withPlatform,
  withTenant,
  type Tx,
} from '@quotering/db';
import {
  checkUpload,
  EVIDENCE_TYPES,
  evidenceSettingsSchema,
  MAX_EVIDENCE_PER_LEAD,
  UPLOAD_REFUSAL_MESSAGES,
  type EvidenceItem,
  type EvidenceSettings,
  type EvidenceSource,
  type ImageAnalysis,
} from '@quotering/shared';
import type { AiProvider } from '../ai/provider';
import { AppError, notFound, ruleViolation } from '../errors';
import { recordAudit } from '../identity/audit';
import { clock } from '../identity/context';
import type { TenantActor } from '../identity/tenants';
import { generateToken, hashToken } from '../identity/tokens';
import { evidenceAnalyseJob } from '../jobRegistry';
import { findPublicTenant, lockKey } from '../leads/intake';
import type { MessagingDeps } from '../messaging/numbers';
import { textCustomer } from '../scheduling/notify';
import { readProfileRow } from '../setup/profile';
import { signFileAccess, StorageError, verifyFileAccess, type FileStorage } from './storage';
import { readImage } from './vision';

const {
  appointments,
  businessProfiles,
  evidenceItems,
  evidenceRequests,
  leads,
  tenants,
  timelineEvents,
  users,
} = schema;

export interface EvidenceDeps extends MessagingDeps {
  storage: FileStorage;
  /** Signs links to files. */
  fileKey: Buffer;
  ai: AiProvider;
  /** Where the web app is served. Customer links point there. */
  webOrigin: string;
  /** Where the API is reached from a browser. Links to files point there. */
  apiUrl: string;
}

const DAY = 24 * 60 * 60 * 1000;
export const UPLOAD_LINK_DAYS = 7;
export const UPLOAD_LINK_FILES = 10;
type ItemRow = typeof evidenceItems.$inferSelect;

/** The address of a file, valid for a few minutes. Null once the file has been removed. */
export function fileUrl(deps: EvidenceDeps, row: ItemRow, now: Date): string | null {
  if (!row.storageKey) return null;
  return `${deps.apiUrl}/api/v1/files/${row.tenantId}/${row.id}?${signFileAccess(deps.fileKey, row.tenantId, row.id, now)}`;
}

function toItem(
  deps: EvidenceDeps,
  row: ItemRow,
  reviewedByName: string | null,
  now: Date,
): EvidenceItem {
  return {
    id: row.id,
    leadId: row.leadId,
    kind: row.kind,
    contentType: row.contentType,
    sizeBytes: row.sizeBytes,
    width: row.width,
    height: row.height,
    originalName: row.originalName,
    source: row.source,
    needsRetake: row.needsRetake,
    analysisStatus: row.analysisStatus,
    analysis: row.analysis,
    reviewStatus: row.reviewStatus,
    reviewed: row.reviewed,
    reviewNote: row.reviewNote,
    reviewedByName,
    reviewedAt: row.reviewedAt?.toISOString() ?? null,
    url: fileUrl(deps, row, now),
    deletedAt: row.deletedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

/** A file name is shown to staff, so it is cut down to something harmless. */
function cleanName(name: string | null | undefined): string | null {
  if (!name) return null;
  const base = name.split(/[\\/]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex
  const cleaned = base.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '').trim();
  return cleaned === '' ? null : cleaned.slice(0, 120);
}

export interface UploadInput {
  bytes: Buffer;
  /** What the uploader says the file is. Checked against the file itself. */
  declaredType: string;
  originalName?: string | null | undefined;
}

interface StoreContext {
  tenantId: string;
  lead: { id: string; contactId: string };
  source: EvidenceSource;
  requestId: string | null;
  userId: string | null;
}

/**
 * Checks, stores and records one file, in the caller's transaction. The same file sent again for
 * the same lead is recognised and not stored twice.
 */
async function store(
  deps: EvidenceDeps,
  tx: Tx,
  context: StoreContext,
  input: UploadInput,
  now: Date,
): Promise<{ row: ItemRow; created: boolean }> {
  const checked = checkUpload(input.bytes, input.declaredType);
  if (!checked.ok) {
    throw new AppError('rule_violation', UPLOAD_REFUSAL_MESSAGES[checked.refusal], [
      { path: 'file', message: checked.refusal },
    ]);
  }
  const { tenantId, lead } = context;
  // One upload at a time per lead, so the count and the duplicate check cannot be raced.
  await lockKey(tx, `evidence:${lead.id}`);
  const sha256 = createHash('sha256').update(input.bytes).digest('hex');
  const [same] = await tx
    .select()
    .from(evidenceItems)
    .where(
      and(
        eq(evidenceItems.tenantId, tenantId),
        eq(evidenceItems.leadId, lead.id),
        eq(evidenceItems.sha256, sha256),
        isNull(evidenceItems.deletedAt),
      ),
    )
    .limit(1);
  if (same) return { row: same, created: false };
  const [held] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(evidenceItems)
    .where(
      and(
        eq(evidenceItems.tenantId, tenantId),
        eq(evidenceItems.leadId, lead.id),
        isNull(evidenceItems.deletedAt),
      ),
    );
  if ((held?.count ?? 0) >= MAX_EVIDENCE_PER_LEAD) {
    throw ruleViolation(`A lead can hold ${MAX_EVIDENCE_PER_LEAD} files. Remove some first.`);
  }

  const id = newId();
  const storageKey = `${tenantId}/${lead.id}/${id}.${EVIDENCE_TYPES[checked.contentType].extension}`;
  await deps.storage.put(storageKey, input.bytes, checked.contentType);
  try {
    const [row] = await tx
      .insert(evidenceItems)
      .values({
        id,
        tenantId,
        leadId: lead.id,
        contactId: lead.contactId,
        requestId: context.requestId,
        source: context.source,
        kind: checked.kind,
        contentType: checked.contentType,
        sizeBytes: input.bytes.length,
        sha256,
        storageKey,
        width: checked.size?.width ?? null,
        height: checked.size?.height ?? null,
        originalName: cleanName(input.originalName),
        needsRetake: checked.lowResolution,
        // A photo too small to make out is not worth a model's time. Videos are not read.
        analysisStatus:
          checked.kind === 'image' && !checked.lowResolution ? 'pending' : 'not_applicable',
        uploadedByUserId: context.userId,
        createdAt: now,
      })
      .returning();
    if (!row) throw new Error('The file was not recorded');
    if (row.analysisStatus === 'pending') {
      await deps.jobs.enqueue(evidenceAnalyseJob, { tenantId, evidenceId: id }, { tx });
    }
    await tx.insert(timelineEvents).values({
      id: newId(),
      tenantId,
      contactId: lead.contactId,
      leadId: lead.id,
      type: 'evidence_added',
      actorUserId: context.userId,
      data: { source: context.source, kind: checked.kind },
      createdAt: now,
    });
    await recordAudit(tx, {
      tenantId,
      actorUserId: context.userId,
      action: 'evidence.added',
      targetType: 'evidence',
      targetId: id,
      metadata: { source: context.source, kind: checked.kind, sizeBytes: input.bytes.length },
    });
    return { row, created: true };
  } catch (error) {
    // The record was not written, so the file must not stay behind.
    await deps.storage.remove(storageKey).catch(() => undefined);
    throw error;
  }
}

async function findLead(tx: Tx, tenantId: string, leadId: string) {
  const [lead] = await tx
    .select({ id: leads.id, contactId: leads.contactId })
    .from(leads)
    .where(and(eq(leads.tenantId, tenantId), eq(leads.id, leadId)))
    .limit(1);
  if (!lead) throw notFound('Lead');
  return lead;
}

/** A member of staff adds a photo or video to a lead: a technician, only where they have a visit. */
export async function uploadEvidence(
  deps: EvidenceDeps,
  actor: TenantActor,
  leadId: string,
  input: UploadInput,
  seesAllLeads: boolean,
): Promise<{ item: EvidenceItem; created: boolean }> {
  const now = clock(deps);
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    const lead = await assertMaySee(tx, actor, leadId, seesAllLeads);
    const stored = await store(
      deps,
      tx,
      { tenantId: actor.tenantId, lead, source: 'staff', requestId: null, userId: actor.userId },
      input,
      now,
    );
    return { item: toItem(deps, stored.row, null, now), created: stored.created };
  });
}

/**
 * Whether this person may see a lead's files. Office roles may see every lead's. A technician may
 * see them only for a lead they have a visit for.
 */
async function assertMaySee(tx: Tx, actor: TenantActor, leadId: string, seesAllLeads: boolean) {
  const lead = await findLead(tx, actor.tenantId, leadId);
  if (seesAllLeads) return lead;
  const [visit] = await tx
    .select({ id: appointments.id })
    .from(appointments)
    .where(
      and(
        eq(appointments.tenantId, actor.tenantId),
        eq(appointments.leadId, leadId),
        eq(appointments.technicianMembershipId, actor.membershipId),
      ),
    )
    .limit(1);
  if (!visit) throw notFound('Lead');
  return lead;
}

export async function listEvidence(
  deps: EvidenceDeps,
  actor: TenantActor,
  leadId: string,
  seesAllLeads: boolean,
): Promise<{ items: EvidenceItem[] }> {
  const now = clock(deps);
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    await assertMaySee(tx, actor, leadId, seesAllLeads);
    const rows = await tx
      .select({ item: evidenceItems, reviewedByName: users.name })
      .from(evidenceItems)
      .leftJoin(users, eq(users.id, evidenceItems.reviewedByUserId))
      .where(and(eq(evidenceItems.tenantId, actor.tenantId), eq(evidenceItems.leadId, leadId)))
      .orderBy(desc(evidenceItems.createdAt));
    return { items: rows.map((row) => toItem(deps, row.item, row.reviewedByName, now)) };
  });
}

async function loadItem(tx: Tx, tenantId: string, itemId: string): Promise<ItemRow> {
  const [row] = await tx
    .select()
    .from(evidenceItems)
    .where(and(eq(evidenceItems.tenantId, tenantId), eq(evidenceItems.id, itemId)))
    .limit(1);
  if (!row) throw notFound('File');
  return row;
}

/**
 * A person records what the photo shows, confirming or correcting what the model reported. The
 * model's own reading is kept beside it.
 */
export async function reviewEvidence(
  deps: EvidenceDeps,
  actor: TenantActor,
  itemId: string,
  input: { reviewed: ImageAnalysis | null; note: string | null },
): Promise<EvidenceItem> {
  const now = clock(deps);
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    const row = await loadItem(tx, actor.tenantId, itemId);
    if (row.deletedAt) throw ruleViolation('This file has been removed');
    const [updated] = await tx
      .update(evidenceItems)
      .set({
        reviewStatus: 'reviewed',
        reviewed: input.reviewed,
        reviewNote: input.note,
        reviewedByUserId: actor.userId,
        reviewedAt: now,
        // The reviewer's judgement of the photo replaces the automatic one.
        needsRetake: input.reviewed ? input.reviewed.quality !== 'good' : row.needsRetake,
      })
      .where(and(eq(evidenceItems.tenantId, actor.tenantId), eq(evidenceItems.id, itemId)))
      .returning();
    if (!updated) throw notFound('File');
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'evidence.reviewed',
      targetType: 'evidence',
      targetId: itemId,
      metadata: { corrected: input.reviewed !== null },
    });
    const [reviewer] = await tx
      .select({ name: users.name })
      .from(users)
      .where(eq(users.id, actor.userId));
    return toItem(deps, updated, reviewer?.name ?? null, now);
  });
}

/** Clears a file's record of its bytes and removes the bytes. The record of having had it stays. */
async function removeFile(deps: EvidenceDeps, tx: Tx, row: ItemRow, now: Date): Promise<void> {
  if (!row.storageKey) return;
  await tx
    .update(evidenceItems)
    .set({ storageKey: null, deletedAt: now })
    .where(and(eq(evidenceItems.tenantId, row.tenantId), eq(evidenceItems.id, row.id)));
  // Last, so a storage failure rolls the record back and the file is not lost track of.
  await deps.storage.remove(row.storageKey);
}

export async function deleteEvidence(
  deps: EvidenceDeps,
  actor: TenantActor,
  itemId: string,
): Promise<void> {
  const now = clock(deps);
  await withTenant(deps.db, actor.tenantId, async (tx) => {
    const row = await loadItem(tx, actor.tenantId, itemId);
    if (row.deletedAt) return;
    await removeFile(deps, tx, row, now);
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'evidence.removed',
      targetType: 'evidence',
      targetId: itemId,
      metadata: { reason: 'by_hand' },
    });
  });
}

// ---- Serving a file ----

/**
 * The bytes of a file, for someone holding a link the API signed. The signature names the
 * business and the file and runs out after a few minutes; anything else is "not found".
 */
export async function readEvidenceFile(
  deps: EvidenceDeps,
  input: { tenantId: string; itemId: string; expires: number; signature: string },
): Promise<{ bytes: Buffer; contentType: string }> {
  if (!verifyFileAccess(deps.fileKey, input, clock(deps))) throw notFound('File');
  const row = await withTenant(deps.db, input.tenantId, (tx) =>
    loadItem(tx, input.tenantId, input.itemId),
  );
  if (!row.storageKey) throw notFound('File');
  try {
    return { bytes: await deps.storage.get(row.storageKey), contentType: row.contentType };
  } catch (error) {
    if (error instanceof StorageError && error.missing) throw notFound('File');
    throw error;
  }
}

// ---- Asking a customer for photos ----

export const uploadLink = (webOrigin: string, slug: string, token: string): string =>
  `${webOrigin}/u/${slug}/${token}`;

/**
 * Makes a link the customer can send photos through, and texts it to them if the sending rules
 * allow. The link is returned once, so staff can pass it on by hand.
 */
export async function createEvidenceRequest(
  deps: EvidenceDeps,
  actor: TenantActor,
  input: { leadId: string; note: string | null },
): Promise<{
  link: string;
  expiresAt: string;
  delivery: 'queued' | 'blocked' | 'no_channel';
  blockedReason: string | null;
}> {
  const now = clock(deps);
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    const lead = await findLead(tx, actor.tenantId, input.leadId);
    const token = generateToken();
    const expiresAt = new Date(now.getTime() + UPLOAD_LINK_DAYS * DAY);
    const id = newId();
    await tx.insert(evidenceRequests).values({
      id,
      tenantId: actor.tenantId,
      leadId: lead.id,
      contactId: lead.contactId,
      tokenHash: hashToken(token),
      expiresAt,
      maxFiles: UPLOAD_LINK_FILES,
      note: input.note,
      createdByUserId: actor.userId,
      createdAt: now,
    });
    const [tenant] = await tx
      .select({ slug: tenants.slug, name: tenants.name })
      .from(tenants)
      .where(eq(tenants.id, actor.tenantId));
    if (!tenant) throw notFound('Business');
    const link = uploadLink(deps.webOrigin, tenant.slug, token);
    const sent = await textCustomer(deps, tx, actor.tenantId, lead.contactId, {
      body: `${tenant.name}: photos help us prepare for your job. You can send them here: ${link}`,
      idempotencyKey: `evidence-request:${id}`,
      purpose: 'evidence_request',
      now,
    });
    await tx.insert(timelineEvents).values({
      id: newId(),
      tenantId: actor.tenantId,
      contactId: lead.contactId,
      leadId: lead.id,
      type: 'evidence_requested',
      actorUserId: actor.userId,
      data: {},
      createdAt: now,
    });
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'evidence.requested',
      targetType: 'lead',
      targetId: lead.id,
      metadata: {},
    });
    return {
      link,
      expiresAt: expiresAt.toISOString(),
      delivery: !sent ? 'no_channel' : sent.status === 'blocked' ? 'blocked' : 'queued',
      blockedReason: sent?.blockedReason ?? null,
    };
  });
}

async function openRequest(tx: Tx, tenantId: string, token: string, now: Date) {
  const [request] = await tx
    .select()
    .from(evidenceRequests)
    .where(
      and(
        eq(evidenceRequests.tenantId, tenantId),
        eq(evidenceRequests.tokenHash, hashToken(token)),
      ),
    )
    .limit(1);
  // An unknown link and one that has run out look the same from outside.
  if (!request || request.expiresAt <= now) throw notFound('Page');
  const [used] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(evidenceItems)
    .where(and(eq(evidenceItems.tenantId, tenantId), eq(evidenceItems.requestId, request.id)));
  return { request, remaining: Math.max(0, request.maxFiles - (used?.count ?? 0)) };
}

const LINK_FULL = 'This link has taken all the files it can. Ask the business for a new one.';

export async function getPublicUpload(deps: EvidenceDeps, slug: string, token: string) {
  const tenant = await findPublicTenant(deps, slug);
  if (!tenant) throw notFound('Page');
  const now = clock(deps);
  return withTenant(deps.db, tenant.id, async (tx) => {
    const { request, remaining } = await openRequest(tx, tenant.id, token, now);
    return {
      businessName: tenant.name,
      note: request.note,
      remaining,
      expiresAt: request.expiresAt.toISOString(),
    };
  });
}

/** Refuses a link that cannot take a file. Asked before the file itself is read. */
export async function assertUploadOpen(
  deps: EvidenceDeps,
  slug: string,
  token: string,
): Promise<void> {
  const { remaining } = await getPublicUpload(deps, slug, token);
  if (remaining === 0) throw ruleViolation(LINK_FULL);
}

/** A customer sends one file through their link. */
export async function publicUpload(
  deps: EvidenceDeps,
  slug: string,
  token: string,
  input: UploadInput,
): Promise<{ received: true; remaining: number; needsRetake: boolean }> {
  const tenant = await findPublicTenant(deps, slug);
  if (!tenant) throw notFound('Page');
  const now = clock(deps);
  return withTenant(deps.db, tenant.id, async (tx) => {
    const first = await openRequest(tx, tenant.id, token, now);
    await lockKey(tx, `evidence-request:${first.request.id}`);
    const { request, remaining } = await openRequest(tx, tenant.id, token, now);
    if (remaining === 0) {
      throw ruleViolation(LINK_FULL);
    }
    const stored = await store(
      deps,
      tx,
      {
        tenantId: tenant.id,
        lead: { id: request.leadId, contactId: request.contactId },
        source: 'customer_link',
        requestId: request.id,
        userId: null,
      },
      input,
      now,
    );
    return {
      received: true as const,
      remaining: stored.created ? remaining - 1 : remaining,
      needsRetake: stored.row.needsRetake,
    };
  });
}

// ---- Reading a photo ----

export type AnalyseOutcome = 'done' | 'failed' | 'unavailable' | 'skipped';

/**
 * Has the image model describe one photo and stores what it reported, marked as not reviewed. A
 * photo the model finds unusable is flagged so another can be asked for. Safe to run again.
 */
export async function analyseEvidence(
  deps: EvidenceDeps,
  job: { tenantId: string; evidenceId: string },
  context: { lastAttempt?: boolean } = {},
): Promise<AnalyseOutcome> {
  const row = await withTenant(deps.db, job.tenantId, async (tx) => {
    const [found] = await tx
      .select()
      .from(evidenceItems)
      .where(and(eq(evidenceItems.tenantId, job.tenantId), eq(evidenceItems.id, job.evidenceId)))
      .limit(1);
    return found ?? null;
  });
  if (!row || row.analysisStatus !== 'pending' || !row.storageKey || row.kind !== 'image') {
    return 'skipped';
  }
  const finish = (values: Partial<typeof evidenceItems.$inferInsert>) =>
    withTenant(deps.db, job.tenantId, (tx) =>
      tx
        .update(evidenceItems)
        .set(values)
        .where(
          and(
            eq(evidenceItems.tenantId, job.tenantId),
            eq(evidenceItems.id, job.evidenceId),
            eq(evidenceItems.analysisStatus, 'pending'),
          ),
        ),
    );

  let outcome;
  try {
    const bytes = await deps.storage.get(row.storageKey);
    outcome = await readImage(deps.ai, {
      bytes,
      contentType: row.contentType as 'image/jpeg' | 'image/png' | 'image/webp',
    });
  } catch (error) {
    if (error instanceof StorageError && error.missing) {
      await finish({ analysisStatus: 'failed' });
      return 'failed';
    }
    if (!context.lastAttempt) throw error;
    await finish({ analysisStatus: 'failed' });
    return 'failed';
  }
  if (outcome.status !== 'done') {
    await finish({ analysisStatus: outcome.status });
    return outcome.status;
  }
  await finish({
    analysisStatus: 'done',
    analysis: outcome.analysis,
    analysisModel: outcome.model,
    needsRetake: row.needsRetake || outcome.analysis.quality !== 'good',
  });
  return 'done';
}

// ---- Retention ----

export const parseEvidenceSettings = (stored: unknown): EvidenceSettings => {
  const parsed = evidenceSettingsSchema.safeParse(stored ?? {});
  return parsed.success ? parsed.data : evidenceSettingsSchema.parse({});
};

export async function getEvidenceSettings(
  deps: Pick<EvidenceDeps, 'db'>,
  actor: TenantActor,
): Promise<EvidenceSettings> {
  return withTenant(deps.db, actor.tenantId, async (tx) =>
    parseEvidenceSettings((await readProfileRow(tx, actor.tenantId))?.evidenceSettings),
  );
}

export async function saveEvidenceSettings(
  deps: Pick<EvidenceDeps, 'db' | 'now'>,
  actor: TenantActor,
  input: EvidenceSettings,
): Promise<EvidenceSettings> {
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    await tx
      .insert(businessProfiles)
      .values({ tenantId: actor.tenantId, evidenceSettings: input })
      .onConflictDoUpdate({
        target: businessProfiles.tenantId,
        set: { evidenceSettings: input, updatedAt: clock(deps) },
      });
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'evidence.settings_changed',
      targetType: 'tenant',
      targetId: actor.tenantId,
      metadata: { retentionDays: input.retentionDays },
    });
    return input;
  });
}

/**
 * Removes files older than each business keeps them. A business that set no period keeps its
 * files. Runs daily; each run handles a bounded number of files per business. `only` limits the
 * run to the named businesses.
 */
export async function purgeExpiredEvidence(
  deps: EvidenceDeps,
  only?: readonly string[],
): Promise<number> {
  const now = clock(deps);
  const active = only
    ? only.map((id) => ({ id }))
    : await withPlatform(deps.db, (tx) => tx.select({ id: tenants.id }).from(tenants));
  let removed = 0;
  for (const tenant of active) {
    removed += await withTenant(deps.db, tenant.id, async (tx) => {
      const settings = parseEvidenceSettings(
        (await readProfileRow(tx, tenant.id))?.evidenceSettings,
      );
      if (settings.retentionDays === null) return 0;
      const before = new Date(now.getTime() - settings.retentionDays * DAY);
      const old = await tx
        .select()
        .from(evidenceItems)
        .where(
          and(
            eq(evidenceItems.tenantId, tenant.id),
            isNull(evidenceItems.deletedAt),
            lt(evidenceItems.createdAt, before),
          ),
        )
        .limit(500);
      for (const row of old) await removeFile(deps, tx, row, now);
      if (old.length > 0) {
        await recordAudit(tx, {
          tenantId: tenant.id,
          actorUserId: null,
          action: 'evidence.removed',
          targetType: 'tenant',
          targetId: tenant.id,
          metadata: { reason: 'retention', count: old.length, days: settings.retentionDays },
        });
      }
      return old.length;
    });
  }
  return removed;
}
