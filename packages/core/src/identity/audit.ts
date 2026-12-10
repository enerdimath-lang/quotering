import { newId, schema, type Tx } from '@quotering/db';

export interface AuditEntry {
  /** Null for events outside any business, such as a failed sign-in. */
  tenantId?: string | null;
  actorUserId?: string | null;
  /** `area.action`. */
  action: string;
  targetType?: string;
  targetId?: string;
  /** Non-sensitive context only: ids, roles, reasons. Never tokens, passwords or message text. */
  metadata?: Record<string, unknown>;
  ipPrefix?: string | null;
}

/**
 * Writes an audit event in the caller's transaction, so the event exists exactly when the action
 * it describes was committed.
 */
export async function recordAudit(tx: Tx, entry: AuditEntry): Promise<void> {
  await tx.insert(schema.auditEvents).values({
    id: newId(),
    tenantId: entry.tenantId ?? null,
    actorUserId: entry.actorUserId ?? null,
    action: entry.action,
    targetType: entry.targetType ?? null,
    targetId: entry.targetId ?? null,
    metadata: entry.metadata ?? {},
    ipPrefix: entry.ipPrefix ?? null,
  });
}
