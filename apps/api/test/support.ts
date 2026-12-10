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
