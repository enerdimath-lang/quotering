import {
  and,
  desc,
  eq,
  inArray,
  isNull,
  newId,
  schema,
  withPlatform,
  withTenant,
  type Tx,
} from '@quotering/db';
import { splitName, type IntegrationProviderName, type SyncRecord } from '@quotering/shared';
import type { INTEGRATION_SYNC_STATUSES } from '@quotering/shared';
import { notifyStaff } from '../alerts/staff';
import { notFound } from '../errors';
import { recordAudit } from '../identity/audit';
import { clock } from '../identity/context';
import type { TenantActor } from '../identity/tenants';
import { eventsDispatchJob, integrationSyncJob, webhookDeliverJob } from '../jobRegistry';
import { accessTokenFor, isConnected, markBroken, type IntegrationDeps } from './connections';
import { CrmError } from './crm';
import { lockKey } from '../leads/intake';
import { integrationsAllowed } from './events';
import { webhookPayload } from './webhooks';

const {
  calls,
  contactIdentities,
  contacts,
  integrationConnections,
  leads,
  outboundEvents,
  services,
  syncRecords,
  timelineEvents,
  webhookDeliveries,
  webhookEndpoints,
} = schema;

// ---- Handing events on ----

/** Tells the business's own people about an event, on every plan. */
async function notifyStaffOf(
  deps: IntegrationDeps,
  tx: Tx,
  event: typeof outboundEvents.$inferSelect,
): Promise<void> {
  const { tenantId, entityId } = event;
  if (event.type === 'appointment.booked') {
    await notifyStaff(deps, tx, tenantId, 'appointment_booked', { appointmentId: entityId });
  } else if (event.type === 'quote.accepted') {
    await notifyStaff(deps, tx, tenantId, 'quote_accepted', { quoteId: entityId });
  } else if (event.type === 'lead.created') {
    // A missed call has its own notice, and nobody needs to hear of a lead a colleague typed in.
    const [created] = await tx
      .select({ by: timelineEvents.actorUserId })
      .from(timelineEvents)
      .where(
        and(
          eq(timelineEvents.tenantId, tenantId),
          eq(timelineEvents.leadId, entityId),
          eq(timelineEvents.type, 'lead_created'),
        ),
      )
      .limit(1);
    const [call] = await tx
      .select({ id: calls.id })
      .from(calls)
      .where(and(eq(calls.tenantId, tenantId), eq(calls.leadId, entityId)))
      .limit(1);
    if (created && !created.by && !call) {
      await notifyStaff(deps, tx, tenantId, 'new_lead', { leadId: entityId });
    }
  }
}

/**
 * Hands recorded events on: one delivery per matching webhook address, and a copy of each new lead
 * for a connected customer system. Each event is claimed once, so running this twice at the same
 * moment, or again after a crash, creates nothing twice.
 */
export async function dispatchOutboundEvents(
  deps: IntegrationDeps,
  only?: readonly string[],
): Promise<number> {
  const waiting = await withPlatform(deps.db, (tx) =>
    tx
      .select({ id: outboundEvents.id, tenantId: outboundEvents.tenantId })
      .from(outboundEvents)
      .where(
        only
          ? and(isNull(outboundEvents.dispatchedAt), inArray(outboundEvents.tenantId, [...only]))
          : isNull(outboundEvents.dispatchedAt),
      )
      .orderBy(outboundEvents.createdAt)
      .limit(500),
  );
  const now = clock(deps);
  let handled = 0;
  for (const event of waiting) {
    handled += await withTenant(deps.db, event.tenantId, async (tx) => {
      const [claimed] = await tx
        .update(outboundEvents)
        .set({ dispatchedAt: now })
        .where(
          and(
            eq(outboundEvents.tenantId, event.tenantId),
            eq(outboundEvents.id, event.id),
            isNull(outboundEvents.dispatchedAt),
          ),
        )
        .returning();
      if (!claimed) return 0;
      await notifyStaffOf(deps, tx, claimed);
      if (!(await integrationsAllowed(tx, event.tenantId))) return 1;

      const endpoints = await tx
        .select({ id: webhookEndpoints.id, events: webhookEndpoints.events })
        .from(webhookEndpoints)
        .where(
          and(eq(webhookEndpoints.tenantId, event.tenantId), eq(webhookEndpoints.active, true)),
        );
      for (const endpoint of endpoints) {
        if (!endpoint.events.includes(claimed.type)) continue;
        const [delivery] = await tx
          .insert(webhookDeliveries)
          .values({
            id: newId(),
            tenantId: event.tenantId,
            endpointId: endpoint.id,
            eventId: claimed.id,
            event: claimed.type,
            payload: webhookPayload(claimed),
            createdAt: now,
          })
          .onConflictDoNothing()
          .returning({ id: webhookDeliveries.id });
        if (delivery) {
          await deps.jobs.enqueue(
            webhookDeliverJob,
            { tenantId: event.tenantId, deliveryId: delivery.id },
            { tx },
          );
        }
      }

      // Leads made in test mode stay out of the business's real systems.
      if (claimed.type === 'lead.created' && claimed.data.test !== true && deps.crm) {
        const provider = deps.crm.name;
        if (await isConnected(tx, event.tenantId, provider)) {
          await queueSync(deps, tx, event.tenantId, provider, claimed.entityId, now);
        }
      }
      return 1;
    });
  }
  return handled;
}

async function queueSync(
  deps: IntegrationDeps,
  tx: Tx,
  tenantId: string,
  provider: IntegrationProviderName,
  leadId: string,
  now: Date,
): Promise<void> {
  const [record] = await tx
    .insert(syncRecords)
    .values({
      id: newId(),
      tenantId,
      provider,
      entity: 'lead',
      entityId: leadId,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing()
    .returning({ id: syncRecords.id });
  if (record) {
    await deps.jobs.enqueue(integrationSyncJob, { tenantId, syncRecordId: record.id }, { tx });
  }
}

export { eventsDispatchJob };

// ---- Copying a lead ----

export type IntegrationSyncOutcome = 'synced' | 'skipped' | 'failed';

/**
 * Copies one lead to the connected system: its customer as a client (created once, changed after
 * that), then the lead as a request for work.
 *
 * Sending again never makes a second copy. The other system's id is stored as soon as it is known,
 * for the client and for the request; a record that has one is changed or left alone, never
 * created again. A failure is stored with a reason a person can read and can be sent again.
 */
export async function runIntegrationSync(
  deps: IntegrationDeps,
  job: { tenantId: string; syncRecordId: string },
  context: { lastAttempt?: boolean } = {},
): Promise<IntegrationSyncOutcome> {
  const { tenantId, syncRecordId } = job;
  const { crm } = deps;
  const now = clock(deps);

  const loaded = await withTenant(deps.db, tenantId, async (tx) => {
    const [record] = await tx
      .select()
      .from(syncRecords)
      .where(and(eq(syncRecords.tenantId, tenantId), eq(syncRecords.id, syncRecordId)))
      .limit(1);
    if (!record || record.status !== 'pending' || record.entity !== 'lead') return null;
    if (!(await integrationsAllowed(tx, tenantId))) {
      return { record, lead: null, blocked: true, identities: [] };
    }
    const [lead] = await tx
      .select({
        id: leads.id,
        contactId: leads.contactId,
        message: leads.message,
        postalCode: leads.postalCode,
        serviceName: services.name,
        contactName: contacts.name,
        mergedIntoId: contacts.mergedIntoId,
      })
      .from(leads)
      .innerJoin(contacts, and(eq(contacts.tenantId, tenantId), eq(contacts.id, leads.contactId)))
      .leftJoin(services, and(eq(services.tenantId, tenantId), eq(services.id, leads.serviceId)))
      .where(and(eq(leads.tenantId, tenantId), eq(leads.id, record.entityId)))
      .limit(1);
    const identities = lead
      ? await tx
          .select({ kind: contactIdentities.kind, value: contactIdentities.value })
          .from(contactIdentities)
          .where(
            and(
              eq(contactIdentities.tenantId, tenantId),
              eq(contactIdentities.contactId, lead.contactId),
            ),
          )
      : [];
    return { record, lead: lead ?? null, blocked: false, identities };
  });
  if (!loaded) return 'skipped';
  const { record, lead, blocked, identities } = loaded;

  const save = (values: Partial<typeof syncRecords.$inferInsert>) =>
    withTenant(deps.db, tenantId, (tx) =>
      tx
        .update(syncRecords)
        .set({ ...values, updatedAt: now })
        .where(and(eq(syncRecords.tenantId, tenantId), eq(syncRecords.id, syncRecordId))),
    );
  const fail = (reason: string) =>
    save({ status: 'failed', attempts: record.attempts + 1, lastError: reason });

  if (blocked) {
    await fail('The business is suspended or its plan does not include integrations');
    return 'failed';
  }
  if (!lead) {
    await fail('The lead no longer exists');
    return 'failed';
  }
  if (!crm || crm.name !== record.provider) {
    await fail('This connection is not set up on this server');
    return 'failed';
  }
  if (record.externalId) {
    await save({ status: 'synced', lastError: null });
    return 'synced';
  }

  try {
    const accessToken = await accessTokenFor(deps, tenantId, record.provider);

    // The customer first. Its own record holds the client id, shared by all its leads. Finding
    // the record, creating the client and storing its id happen under one lock per customer, so two
    // leads of the same customer copied at once cannot create two clients.
    const { firstName, lastName } = splitName(lead.contactName);
    const clientId = await withTenant(deps.db, tenantId, async (tx) => {
      await lockKey(tx, `crm-contact:${tenantId}:${record.provider}:${lead.contactId}`);
      await tx
        .insert(syncRecords)
        .values({
          id: newId(),
          tenantId,
          provider: record.provider,
          entity: 'contact',
          entityId: lead.contactId,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing();
      const [contactRecord] = await tx
        .select()
        .from(syncRecords)
        .where(
          and(
            eq(syncRecords.tenantId, tenantId),
            eq(syncRecords.provider, record.provider),
            eq(syncRecords.entity, 'contact'),
            eq(syncRecords.entityId, lead.contactId),
          ),
        );
      if (!contactRecord) throw new Error('The customer record was not stored');
      const id = await crm.upsertClient(
        accessToken,
        {
          firstName,
          lastName,
          phone: identities.find((identity) => identity.kind === 'phone')?.value ?? null,
          email: identities.find((identity) => identity.kind === 'email')?.value ?? null,
        },
        contactRecord.externalId,
      );
      await tx
        .update(syncRecords)
        .set({
          externalId: id,
          status: 'synced',
          attempts: contactRecord.attempts + 1,
          lastError: null,
          updatedAt: now,
        })
        .where(and(eq(syncRecords.tenantId, tenantId), eq(syncRecords.id, contactRecord.id)));
      return id;
    });
    const details = [lead.message, lead.postalCode ? `Postal code: ${lead.postalCode}` : null]
      .filter(Boolean)
      .join('\n\n');
    const requestId = await crm.createRequest(accessToken, {
      clientId,
      title: (lead.serviceName ?? 'New request from QuoteRing').slice(0, 200),
      details: details.slice(0, 5000) || 'Received through QuoteRing.',
    });
    await withTenant(deps.db, tenantId, async (tx) => {
      await tx
        .update(syncRecords)
        .set({
          externalId: requestId,
          status: 'synced',
          attempts: record.attempts + 1,
          lastError: null,
          updatedAt: now,
        })
        .where(and(eq(syncRecords.tenantId, tenantId), eq(syncRecords.id, syncRecordId)));
      await tx
        .update(integrationConnections)
        .set({ lastSyncedAt: now })
        .where(
          and(
            eq(integrationConnections.tenantId, tenantId),
            eq(integrationConnections.provider, record.provider),
          ),
        );
    });
    return 'synced';
  } catch (error) {
    const known = error instanceof CrmError ? error : null;
    const reason = known?.message ?? 'Something went wrong while copying';
    if (known?.reconnect) {
      await withTenant(deps.db, tenantId, (tx) =>
        markBroken(
          tx,
          tenantId,
          record.provider,
          'The connection stopped working. Connect again.',
          now,
        ),
      );
      await fail(reason);
      return 'failed';
    }
    const retryable = known ? known.retryable : true;
    if (retryable && !context.lastAttempt) {
      await save({ attempts: record.attempts + 1, lastError: reason });
      throw error;
    }
    await fail(reason);
    return 'failed';
  }
}

// ---- Seeing and replaying ----

export async function listSyncRecords(
  deps: IntegrationDeps,
  actor: TenantActor,
  query: { status?: (typeof INTEGRATION_SYNC_STATUSES)[number] | undefined },
): Promise<{ items: SyncRecord[] }> {
  const rows = await withTenant(deps.db, actor.tenantId, async (tx) => {
    const records = await tx
      .select({ record: syncRecords })
      .from(syncRecords)
      .where(
        and(
          eq(syncRecords.tenantId, actor.tenantId),
          // A customer's own record only holds the client id. People follow leads.
          eq(syncRecords.entity, 'lead'),
          query.status ? eq(syncRecords.status, query.status) : undefined,
        ),
      )
      .orderBy(desc(syncRecords.updatedAt), desc(syncRecords.id))
      .limit(100);
    const leadIds = records.filter((r) => r.record.entity === 'lead').map((r) => r.record.entityId);
    const contactIds = records
      .filter((r) => r.record.entity === 'contact')
      .map((r) => r.record.entityId);
    const leadNames =
      leadIds.length === 0
        ? []
        : await tx
            .select({ id: leads.id, name: contacts.name })
            .from(leads)
            .innerJoin(
              contacts,
              and(eq(contacts.tenantId, actor.tenantId), eq(contacts.id, leads.contactId)),
            )
            .where(and(eq(leads.tenantId, actor.tenantId), inArray(leads.id, leadIds)));
    const contactNames =
      contactIds.length === 0
        ? []
        : await tx
            .select({ id: contacts.id, name: contacts.name })
            .from(contacts)
            .where(and(eq(contacts.tenantId, actor.tenantId), inArray(contacts.id, contactIds)));
    const names = new Map([...leadNames, ...contactNames].map((row) => [row.id, row.name]));
    return records.map(({ record }) => ({
      record,
      label: names.get(record.entityId) ?? 'Removed',
    }));
  });
  return {
    items: rows.map(({ record, label }) => ({
      id: record.id,
      provider: record.provider,
      entity: record.entity,
      entityId: record.entityId,
      label,
      status: record.status,
      hasExternalId: record.externalId !== null,
      attempts: record.attempts,
      lastError: record.lastError,
      updatedAt: record.updatedAt.toISOString(),
    })),
  };
}

/** A person asks for another try. A record already copied is changed there, not copied again. */
export async function retrySyncRecord(
  deps: IntegrationDeps,
  actor: TenantActor,
  syncRecordId: string,
): Promise<void> {
  const now = clock(deps);
  await withTenant(deps.db, actor.tenantId, async (tx) => {
    const [record] = await tx
      .update(syncRecords)
      .set({ status: 'pending', lastError: null, updatedAt: now })
      .where(
        and(
          eq(syncRecords.tenantId, actor.tenantId),
          eq(syncRecords.id, syncRecordId),
          eq(syncRecords.status, 'failed'),
          eq(syncRecords.entity, 'lead'),
        ),
      )
      .returning();
    if (!record) throw notFound('Failed record');
    await deps.jobs.enqueue(
      integrationSyncJob,
      { tenantId: actor.tenantId, syncRecordId },
      { tx, singletonKey: `integration-sync:${syncRecordId}` },
    );
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'integration.retried',
      targetType: 'sync_record',
      targetId: syncRecordId,
      metadata: { provider: record.provider },
    });
  });
}
