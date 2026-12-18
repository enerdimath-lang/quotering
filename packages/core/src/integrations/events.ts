import { eq, newId, schema, type Tx } from '@quotering/db';
import { readEntitlements } from '../identity/plans';
import type { WebhookEvent } from '@quotering/shared';

/**
 * Whether a business may send anything to outside systems now: it is active and its plan includes
 * integrations. Checked when events are handed on and again before each send, so a downgrade or a
 * suspension stops traffic that was already queued.
 */
export async function integrationsAllowed(tx: Tx, tenantId: string): Promise<boolean> {
  const [tenant] = await tx
    .select({ status: schema.tenants.status })
    .from(schema.tenants)
    .where(eq(schema.tenants.id, tenantId));
  if (tenant?.status !== 'active') return false;
  return (await readEntitlements(tx, tenantId)).features.has('integrations');
}

/**
 * Records that something happened, in the caller's transaction, so an event exists exactly when
 * the change it describes was committed. A job hands it on to webhooks and connected systems.
 * `data` holds ids and enumerated values only: no names, numbers or message text.
 */
export async function recordOutboundEvent(
  tx: Tx,
  input: {
    tenantId: string;
    type: WebhookEvent;
    entityId: string;
    data: Record<string, string | number | boolean | null>;
    now: Date;
  },
): Promise<void> {
  await tx.insert(schema.outboundEvents).values({
    id: newId(),
    tenantId: input.tenantId,
    type: input.type,
    entityId: input.entityId,
    data: input.data,
    createdAt: input.now,
  });
}
