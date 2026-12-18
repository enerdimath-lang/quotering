import {
  and,
  eq,
  inArray,
  isNotNull,
  lt,
  or,
  schema,
  sql,
  withPlatform,
  withTenant,
} from '@quotering/db';
import { notFound } from '../errors';
import type { EvidenceDeps } from '../evidence/evidence';
import { recordAudit } from '../identity/audit';
import { clock } from '../identity/context';
import type { TenantActor } from '../identity/tenants';
import { calendarSyncJob } from '../jobRegistry';
import { lockKey } from '../leads/intake';

const {
  appointments,
  calls,
  consentRecords,
  contactIdentities,
  contacts,
  conversations,
  duplicateCandidates,
  evidenceItems,
  evidenceRequests,
  leads,
  messages,
  outboundEvents,
  paymentEvents,
  qualificationStates,
  quotes,
  reviewRequests,
  tenants,
  timelineEvents,
  webhookEvents,
} = schema;

export type PrivacyDeps = Pick<EvidenceDeps, 'db' | 'now' | 'storage' | 'jobs'>;

export const DELETED_NAME = 'Deleted customer';
export const REMOVED_TEXT = '[removed]';

export interface DeletionSummary {
  contacts: number;
  identities: number;
  messages: number;
  files: number;
}

/**
 * Removes a customer's personal data, at their request or the business's. Their name, phone
 * numbers, email addresses, consent answers, messages, notes, addresses, answers, photos and videos
 * are removed or replaced, in one transaction; files are removed from storage last, so a storage
 * failure undoes everything and nothing is left half done.
 *
 * Kept, without personal details: that a lead, a visit, a quote or a payment existed and its
 * amounts, which a business must keep for its accounts; and an opt-out, because honouring it
 * needs the number. Contacts merged into this one are removed with it.
 */
export async function deleteContactData(
  deps: PrivacyDeps,
  actor: TenantActor,
  contactId: string,
): Promise<DeletionSummary> {
  const now = clock(deps);
  const tenantId = actor.tenantId;
  return withTenant(deps.db, tenantId, async (tx) => {
    await lockKey(tx, `contact:${contactId}`);
    const [contact] = await tx
      .select({ id: contacts.id, mergedIntoId: contacts.mergedIntoId })
      .from(contacts)
      .where(and(eq(contacts.tenantId, tenantId), eq(contacts.id, contactId)));
    if (!contact || contact.mergedIntoId) throw notFound('Customer');
    const merged = await tx
      .select({ id: contacts.id })
      .from(contacts)
      .where(and(eq(contacts.tenantId, tenantId), eq(contacts.mergedIntoId, contactId)));
    const ids = [contactId, ...merged.map((row) => row.id)];
    const mine = <T extends { tenantId: unknown; contactId: unknown }>(table: T) =>
      and(eq(table.tenantId as never, tenantId), inArray(table.contactId as never, ids));

    await tx
      .update(contacts)
      .set({ name: DELETED_NAME, nameKey: 'deleted customer', updatedAt: now })
      .where(and(eq(contacts.tenantId, tenantId), inArray(contacts.id, ids)));
    const identities = await tx
      .delete(contactIdentities)
      .where(mine(contactIdentities))
      .returning({ id: contactIdentities.id });
    await tx.delete(consentRecords).where(mine(consentRecords));
    await tx
      .delete(duplicateCandidates)
      .where(
        and(
          eq(duplicateCandidates.tenantId, tenantId),
          or(
            inArray(duplicateCandidates.contactAId, ids),
            inArray(duplicateCandidates.contactBId, ids),
          ),
        ),
      );

    await tx
      .update(leads)
      .set({
        message: null,
        postalCode: null,
        referredBy: null,
        lostReason: null,
        utm: sql`jsonb_build_object('source', null, 'medium', null, 'campaign', ${leads.utm}->'campaign', 'term', null, 'content', null)`,
        referrer: null,
        landingPage: null,
        updatedAt: now,
      })
      .where(mine(leads));
    await tx.update(timelineEvents).set({ data: {} }).where(mine(timelineEvents));
    await tx.update(calls).set({ fromNumber: null }).where(mine(calls));
    await tx
      .update(appointments)
      .set({ address: null, postalCode: null, notes: null, cancelReason: null, updatedAt: now })
      .where(mine(appointments));
    // Links the customer holds stop working: their quote page and any photo upload page.
    await tx.update(quotes).set({ declineReason: null, tokenHash: null }).where(mine(quotes));
    await tx.update(reviewRequests).set({ comment: null }).where(mine(reviewRequests));
    await tx
      .update(evidenceRequests)
      .set({ note: null, expiresAt: now })
      .where(mine(evidenceRequests));
    // A calendar copy of a visit carries the name and address: write it again without them.
    const synced = await tx
      .update(appointments)
      .set({ syncStatus: 'pending' })
      .where(and(mine(appointments), isNotNull(appointments.externalEventId)))
      .returning({ id: appointments.id });
    for (const visit of synced) {
      await deps.jobs.enqueue(calendarSyncJob, { tenantId, appointmentId: visit.id }, { tx });
    }

    const threads = await tx
      .select({ id: conversations.id })
      .from(conversations)
      .where(mine(conversations));
    const threadIds = threads.map((row) => row.id);
    let removedMessages = 0;
    if (threadIds.length > 0) {
      const changed = await tx
        .update(messages)
        .set({ body: REMOVED_TEXT })
        .where(and(eq(messages.tenantId, tenantId), inArray(messages.conversationId, threadIds)))
        .returning({ id: messages.id });
      removedMessages = changed.length;
      // Texts still waiting to go out are not sent.
      await tx
        .update(messages)
        .set({ status: 'blocked', blockedReason: 'contact_deleted' })
        .where(
          and(
            eq(messages.tenantId, tenantId),
            inArray(messages.conversationId, threadIds),
            eq(messages.status, 'queued'),
          ),
        );
      await tx
        .update(qualificationStates)
        .set({ postalCode: null, budget: null, answers: {}, summary: null })
        .where(
          and(
            eq(qualificationStates.tenantId, tenantId),
            inArray(qualificationStates.conversationId, threadIds),
          ),
        );
      // The address of a thread is the customer's number. Each thread keeps a unique stand-in.
      await tx
        .update(conversations)
        .set({ address: sql`'deleted:' || ${conversations.id}::text`, lastMessagePreview: null })
        .where(and(eq(conversations.tenantId, tenantId), inArray(conversations.id, threadIds)));
    }

    const files = await tx
      .select({ id: evidenceItems.id, storageKey: evidenceItems.storageKey })
      .from(evidenceItems)
      .where(mine(evidenceItems));
    await tx
      .update(evidenceItems)
      .set({
        storageKey: null,
        deletedAt: now,
        originalName: null,
        analysis: null,
        reviewed: null,
        reviewNote: null,
      })
      .where(mine(evidenceItems));

    await recordAudit(tx, {
      tenantId,
      actorUserId: actor.userId,
      action: 'contact.deleted',
      targetType: 'contact',
      targetId: contactId,
      metadata: {
        merged: merged.length,
        identities: identities.length,
        messages: removedMessages,
        files: files.length,
      },
    });
    // Last: a storage failure rolls the whole removal back, and it can be asked for again.
    for (const file of files) if (file.storageKey) await deps.storage.remove(file.storageKey);
    return {
      contacts: ids.length,
      identities: identities.length,
      messages: removedMessages,
      files: files.filter((file) => file.storageKey).length,
    };
  });
}

/** How long records that exist only to make provider events harmless to repeat are kept. */
export const RETENTION_DAYS = { webhookEvents: 90, outboundEvents: 30, paymentEvents: 400 };
const DAY = 24 * 3_600_000;

/**
 * Removes records that have done their job: provider event ids, events already handed on (with
 * their deliveries), and payment notification ids, once older than their keeping period.
 */
export async function runRetention(
  deps: Pick<PrivacyDeps, 'db' | 'now'>,
  only?: readonly string[],
): Promise<{ webhookEvents: number; outboundEvents: number; paymentEvents: number }> {
  const now = clock(deps).getTime();
  const before = (days: number) => new Date(now - days * DAY);
  const all = only
    ? only.map((id) => ({ id }))
    : await withPlatform(deps.db, (tx) => tx.select({ id: tenants.id }).from(tenants));
  const removed = { webhookEvents: 0, outboundEvents: 0, paymentEvents: 0 };
  for (const tenant of all) {
    await withTenant(deps.db, tenant.id, async (tx) => {
      removed.webhookEvents += (
        await tx
          .delete(webhookEvents)
          .where(
            and(
              eq(webhookEvents.tenantId, tenant.id),
              lt(webhookEvents.receivedAt, before(RETENTION_DAYS.webhookEvents)),
            ),
          )
          .returning({ id: webhookEvents.id })
      ).length;
      removed.outboundEvents += (
        await tx
          .delete(outboundEvents)
          .where(
            and(
              eq(outboundEvents.tenantId, tenant.id),
              isNotNull(outboundEvents.dispatchedAt),
              lt(outboundEvents.createdAt, before(RETENTION_DAYS.outboundEvents)),
            ),
          )
          .returning({ id: outboundEvents.id })
      ).length;
      removed.paymentEvents += (
        await tx
          .delete(paymentEvents)
          .where(
            and(
              eq(paymentEvents.tenantId, tenant.id),
              lt(paymentEvents.receivedAt, before(RETENTION_DAYS.paymentEvents)),
            ),
          )
          .returning({ id: paymentEvents.id })
      ).length;
    });
  }
  return removed;
}
