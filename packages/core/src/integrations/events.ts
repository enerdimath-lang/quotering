import { newId, schema, type Tx } from '@quotering/db';
import type { WebhookEvent } from '@quotering/shared';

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
