import { withAdmin } from '@quotering/db/testing';

/** Arranges state that has no tenant-facing API, using the privileged test connection. */
export async function setUserStatusForTest(
  userId: string,
  status: 'active' | 'disabled',
): Promise<void> {
  await withAdmin((admin) =>
    admin.query('update users set status = $1 where id = $2', [status, userId]),
  );
}

export async function makePlatformAdmin(userId: string): Promise<void> {
  await withAdmin((admin) =>
    admin.query('update users set is_platform_admin = true where id = $1', [userId]),
  );
}

export async function auditActions(filter: {
  tenantId?: string;
  actorUserId?: string;
}): Promise<string[]> {
  return withAdmin(async (admin) => {
    const result = filter.tenantId
      ? await admin.query(
          'select action from audit_events where tenant_id = $1 order by created_at, id',
          [filter.tenantId],
        )
      : await admin.query(
          'select action from audit_events where actor_user_id = $1 order by created_at, id',
          [filter.actorUserId],
        );
    return result.rows.map((row: { action: string }) => row.action);
  });
}

const COUNTABLE = new Set([
  'contacts',
  'leads',
  'timeline_events',
  'consent_records',
  'calls',
  'messages',
  'message_deliveries',
  'webhook_events',
  'suppressions',
  'conversations',
  'qualification_states',
  'ai_runs',
  'ai_tool_calls',
]);

/** Rows a business has in a table, read with the privileged test connection. */
export async function countRows(table: string, tenantId: string): Promise<number> {
  if (!COUNTABLE.has(table)) throw new Error(`Not countable: ${table}`);
  return withAdmin(async (admin) => {
    const result = await admin.query(
      `select count(*)::int as n from ${table} where tenant_id = $1`,
      [tenantId],
    );
    return (result.rows[0] as { n: number }).n;
  });
}

export async function setTenantStatusForTest(
  tenantId: string,
  status: 'active' | 'suspended',
): Promise<void> {
  await withAdmin((admin) =>
    admin.query('update tenants set status = $1 where id = $2', [status, tenantId]),
  );
}

/** Sets what onboarding would set, without walking through onboarding. */
export async function setBusinessForTest(
  tenantId: string,
  values: { mode?: 'test' | 'live'; country?: string | null; timeZone?: string | null },
): Promise<void> {
  await withAdmin(async (admin) => {
    await admin.query(
      'insert into business_profiles (tenant_id) values ($1) on conflict (tenant_id) do nothing',
      [tenantId],
    );
    if (values.mode !== undefined) {
      await admin.query('update business_profiles set mode = $1 where tenant_id = $2', [
        values.mode,
        tenantId,
      ]);
    }
    if (values.country !== undefined) {
      await admin.query('update business_profiles set country = $1 where tenant_id = $2', [
        values.country,
        tenantId,
      ]);
    }
    if (values.timeZone !== undefined) {
      await admin.query('update business_profiles set time_zone = $1 where tenant_id = $2', [
        values.timeZone,
        tenantId,
      ]);
    }
  });
}

/** A business's messages, oldest first, read with the privileged test connection. */
export interface MessageRow {
  direction: string;
  body: string;
  purpose: string | null;
  status: string;
  blocked_reason: string | null;
  provider_message_id: string | null;
  send_latency_ms: number | null;
  sent_at: Date | null;
}

export async function messagesOf(tenantId: string): Promise<MessageRow[]> {
  return withAdmin(async (admin) => {
    const result = await admin.query(
      'select direction, body, purpose, status, blocked_reason, provider_message_id, send_latency_ms, sent_at from messages where tenant_id = $1 order by created_at, id',
      [tenantId],
    );
    return result.rows as MessageRow[];
  });
}
