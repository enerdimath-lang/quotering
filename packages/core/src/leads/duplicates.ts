import { and, eq, inArray, ne, newId, not, or, schema, withTenant } from '@quotering/db';
import type { Duplicate } from '@quotering/shared';
import { badRequest, conflict, notFound } from '../errors';
import { recordAudit } from '../identity/audit';
import { clock } from '../identity/context';
import type { TenantActor } from '../identity/tenants';
import { lockKey, type LeadDeps } from './intake';
import { loadDuplicates } from './leads';

const {
  appointments,
  calls,
  campaignRecipients,
  contacts,
  contactIdentities,
  consentRecords,
  conversations,
  duplicateCandidates,
  evidenceItems,
  evidenceRequests,
  leads,
  payments,
  quotes,
  reviewRequests,
  timelineEvents,
} = schema;

/**
 * Everything else that belongs to a customer. Estimates are missing on purpose: they can never be
 * changed, and are always read through their lead. Campaign entries need care, see below.
 */
const OWNED = [
  appointments,
  calls,
  conversations,
  evidenceItems,
  evidenceRequests,
  payments,
  quotes,
  reviewRequests,
] as const;

export async function listDuplicates(deps: LeadDeps, actor: TenantActor): Promise<Duplicate[]> {
  return withTenant(deps.db, actor.tenantId, (tx) => loadDuplicates(tx, actor.tenantId));
}

export interface MergeResult {
  keptContactId: string;
  mergedContactId: string;
  leadsMoved: number;
}

/**
 * Merges the two contacts of a pending pair into the one the reviewer chose to keep.
 *
 * Nothing is deleted: the other contact's requests, visits, quotes, conversations, payments, phone
 * numbers, emails, consent answers and history move to the kept contact, and the emptied contact
 * is marked as merged into it.
 */
export async function mergeDuplicate(
  deps: LeadDeps,
  actor: TenantActor,
  duplicateId: string,
  keepContactId: string,
): Promise<MergeResult> {
  const now = clock(deps);
  const tenantId = actor.tenantId;
  return withTenant(deps.db, tenantId, async (tx) => {
    // One merge at a time per business, so two reviewers cannot merge A into B and B into A.
    await lockKey(tx, `contact-merge:${tenantId}`);

    const [pair] = await tx
      .select()
      .from(duplicateCandidates)
      .where(
        and(eq(duplicateCandidates.tenantId, tenantId), eq(duplicateCandidates.id, duplicateId)),
      )
      .limit(1);
    if (!pair) throw notFound('Duplicate');
    if (pair.status !== 'pending') throw conflict('This pair has already been reviewed');
    if (keepContactId !== pair.contactAId && keepContactId !== pair.contactBId) {
      throw badRequest('Choose one of the two contacts to keep', [
        { path: 'body/keepContactId', message: 'Not one of the two contacts' },
      ]);
    }
    const mergedId = keepContactId === pair.contactAId ? pair.contactBId : pair.contactAId;

    const people = await tx
      .select()
      .from(contacts)
      .where(
        and(
          eq(contacts.tenantId, tenantId),
          or(eq(contacts.id, keepContactId), eq(contacts.id, mergedId)),
        ),
      );
    const kept = people.find((person) => person.id === keepContactId);
    const merged = people.find((person) => person.id === mergedId);
    if (!kept || !merged) throw notFound('Contact');
    if (kept.mergedIntoId || merged.mergedIntoId) {
      throw conflict('One of these contacts has already been merged');
    }

    // Phone numbers and emails: copy those the kept contact lacks, then remove the originals.
    const identities = await tx
      .select()
      .from(contactIdentities)
      .where(
        and(eq(contactIdentities.tenantId, tenantId), eq(contactIdentities.contactId, mergedId)),
      );
    if (identities.length > 0) {
      await tx
        .insert(contactIdentities)
        .values(
          identities.map((identity) => ({
            id: newId(),
            tenantId,
            contactId: keepContactId,
            kind: identity.kind,
            value: identity.value,
            createdAt: identity.createdAt,
          })),
        )
        .onConflictDoNothing();
      await tx
        .delete(contactIdentities)
        .where(
          and(eq(contactIdentities.tenantId, tenantId), eq(contactIdentities.contactId, mergedId)),
        );
    }

    const moved = await tx
      .update(leads)
      .set({ contactId: keepContactId, updatedAt: now })
      .where(and(eq(leads.tenantId, tenantId), eq(leads.contactId, mergedId)))
      .returning({ id: leads.id });
    await tx
      .update(timelineEvents)
      .set({ contactId: keepContactId })
      .where(and(eq(timelineEvents.tenantId, tenantId), eq(timelineEvents.contactId, mergedId)));
    await tx
      .update(consentRecords)
      .set({ contactId: keepContactId })
      .where(and(eq(consentRecords.tenantId, tenantId), eq(consentRecords.contactId, mergedId)));

    for (const table of OWNED) {
      await tx
        .update(table)
        .set({ contactId: keepContactId })
        .where(and(eq(table.tenantId, tenantId), eq(table.contactId, mergedId)));
    }
    // A campaign names each customer once. Where it reached both, the merged entry stays behind.
    const reached = tx
      .select({ id: campaignRecipients.campaignId })
      .from(campaignRecipients)
      .where(
        and(
          eq(campaignRecipients.tenantId, tenantId),
          eq(campaignRecipients.contactId, keepContactId),
        ),
      );
    await tx
      .update(campaignRecipients)
      .set({ contactId: keepContactId })
      .where(
        and(
          eq(campaignRecipients.tenantId, tenantId),
          eq(campaignRecipients.contactId, mergedId),
          not(inArray(campaignRecipients.campaignId, reached)),
        ),
      );

    // Other pending pairs that involved the merged contact now concern the kept one.
    const related = await tx
      .select()
      .from(duplicateCandidates)
      .where(
        and(
          eq(duplicateCandidates.tenantId, tenantId),
          ne(duplicateCandidates.id, duplicateId),
          or(
            eq(duplicateCandidates.contactAId, mergedId),
            eq(duplicateCandidates.contactBId, mergedId),
          ),
        ),
      );
    for (const other of related) {
      const third = other.contactAId === mergedId ? other.contactBId : other.contactAId;
      await tx
        .delete(duplicateCandidates)
        .where(
          and(eq(duplicateCandidates.tenantId, tenantId), eq(duplicateCandidates.id, other.id)),
        );
      if (third === keepContactId || other.status !== 'pending') continue;
      const [a, b] = [keepContactId, third].sort() as [string, string];
      await tx
        .insert(duplicateCandidates)
        .values({
          id: newId(),
          tenantId,
          contactAId: a,
          contactBId: b,
          reason: other.reason,
          createdAt: other.createdAt,
        })
        .onConflictDoNothing();
    }

    await tx
      .update(contacts)
      .set({ mergedIntoId: keepContactId, updatedAt: now })
      .where(and(eq(contacts.tenantId, tenantId), eq(contacts.id, mergedId)));
    await tx
      .update(duplicateCandidates)
      .set({ status: 'merged', resolvedByUserId: actor.userId, resolvedAt: now })
      .where(
        and(eq(duplicateCandidates.tenantId, tenantId), eq(duplicateCandidates.id, duplicateId)),
      );

    await tx.insert(timelineEvents).values({
      id: newId(),
      tenantId,
      contactId: keepContactId,
      leadId: null,
      type: 'contacts_merged',
      actorUserId: actor.userId,
      data: { mergedName: merged.name, leadsMoved: moved.length, reason: pair.reason },
      createdAt: now,
    });
    await recordAudit(tx, {
      tenantId,
      actorUserId: actor.userId,
      action: 'contact.merged',
      targetType: 'contact',
      targetId: keepContactId,
      metadata: {
        mergedContactId: mergedId,
        duplicateId,
        reason: pair.reason,
        leadsMoved: moved.length,
        identitiesMoved: identities.length,
      },
    });
    return { keptContactId: keepContactId, mergedContactId: mergedId, leadsMoved: moved.length };
  });
}

/** Records that two contacts are different people. The pair is not raised again. */
export async function dismissDuplicate(
  deps: LeadDeps,
  actor: TenantActor,
  duplicateId: string,
): Promise<void> {
  const now = clock(deps);
  await withTenant(deps.db, actor.tenantId, async (tx) => {
    const changed = await tx
      .update(duplicateCandidates)
      .set({ status: 'dismissed', resolvedByUserId: actor.userId, resolvedAt: now })
      .where(
        and(
          eq(duplicateCandidates.tenantId, actor.tenantId),
          eq(duplicateCandidates.id, duplicateId),
          eq(duplicateCandidates.status, 'pending'),
        ),
      )
      .returning({ id: duplicateCandidates.id });
    if (changed.length === 0) {
      const [existing] = await tx
        .select({ id: duplicateCandidates.id })
        .from(duplicateCandidates)
        .where(
          and(
            eq(duplicateCandidates.tenantId, actor.tenantId),
            eq(duplicateCandidates.id, duplicateId),
          ),
        )
        .limit(1);
      if (!existing) throw notFound('Duplicate');
      throw conflict('This pair has already been reviewed');
    }
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'duplicate.dismissed',
      targetType: 'duplicate',
      targetId: duplicateId,
    });
  });
}
