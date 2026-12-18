import { and, desc, eq, gte, like, lt, schema, sql, withTenant } from '@quotering/db';
import { addDays, toCsv, zonedInstant, type ReportPeriod } from '@quotering/shared';
import { deadLetterName } from '../jobs';
import { JOBS } from '../jobRegistry';
import { recordAudit } from '../identity/audit';
import type { IdentityDeps } from '../identity/context';
import { assertPlatformAdmin } from '../identity/platform';
import type { AuthenticatedUser } from '../identity/auth';
import type { TenantActor } from '../identity/tenants';
import { readProfileRow } from '../setup/profile';

const { auditEvents, users } = schema;

export interface QueueStatus {
  name: string;
  waiting: number;
  active: number;
  retrying: number;
  failed: number;
  completed: number;
  /** Jobs that ran out of attempts and were moved aside for a person to look at. */
  dead: number;
}

/** How every queue is doing, for the platform console and the metrics endpoint. */
export async function jobQueueStatus(deps: Pick<IdentityDeps, 'db'>): Promise<QueueStatus[]> {
  const result = await deps.db.execute(
    sql`select name, state, count(*)::int as n from pgboss.job group by name, state`,
  );
  const counts = new Map<string, Map<string, number>>();
  for (const row of result.rows as Array<{ name: string; state: string; n: number }>) {
    const byState = counts.get(row.name) ?? new Map<string, number>();
    byState.set(row.state, row.n);
    counts.set(row.name, byState);
  }
  const of = (name: string, state: string) => counts.get(name)?.get(state) ?? 0;
  const total = (name: string) =>
    [...(counts.get(name)?.values() ?? [])].reduce((sum, value) => sum + value, 0);
  return JOBS.map((job) => ({
    name: job.name,
    waiting: of(job.name, 'created'),
    active: of(job.name, 'active'),
    retrying: of(job.name, 'retry'),
    failed: of(job.name, 'failed'),
    completed: of(job.name, 'completed'),
    dead: total(deadLetterName(job.name)) - of(deadLetterName(job.name), 'completed'),
  }));
}

export async function platformJobStatus(
  deps: Pick<IdentityDeps, 'db'>,
  admin: AuthenticatedUser,
): Promise<{ items: QueueStatus[] }> {
  assertPlatformAdmin(admin);
  return { items: await jobQueueStatus(deps) };
}

// ---- The activity log ----

export interface AuditFilter {
  /** The start of an action, for example `quote.` or `auth.login`. */
  action?: string | undefined;
  actorUserId?: string | undefined;
}

export const MAX_AUDIT_EXPORT_ROWS = 10_000;

/**
 * The business's activity log for some days as a CSV file. Taking it is itself recorded. The
 * metadata column holds what each event recorded, which never includes message text, tokens or
 * passwords.
 */
export async function exportAuditEvents(
  deps: Pick<IdentityDeps, 'db' | 'now'>,
  actor: TenantActor,
  period: ReportPeriod,
  filter: AuditFilter,
): Promise<{ filename: string; contentType: string; body: string }> {
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    const timeZone = (await readProfileRow(tx, actor.tenantId))?.timeZone ?? 'UTC';
    const start = zonedInstant(timeZone, period.from, 0) ?? new Date(`${period.from}T00:00:00Z`);
    const end =
      zonedInstant(timeZone, addDays(period.to, 1), 0) ??
      new Date(`${addDays(period.to, 1)}T00:00:00Z`);
    const rows = await tx
      .select({ event: auditEvents, actorName: users.name })
      .from(auditEvents)
      .leftJoin(users, eq(users.id, auditEvents.actorUserId))
      .where(
        and(
          eq(auditEvents.tenantId, actor.tenantId),
          gte(auditEvents.createdAt, start),
          lt(auditEvents.createdAt, end),
          filter.action ? like(auditEvents.action, `${escapeLike(filter.action)}%`) : undefined,
          filter.actorUserId ? eq(auditEvents.actorUserId, filter.actorUserId) : undefined,
        ),
      )
      .orderBy(desc(auditEvents.createdAt), desc(auditEvents.id))
      .limit(MAX_AUDIT_EXPORT_ROWS + 1);
    const cut = rows.length > MAX_AUDIT_EXPORT_ROWS;
    const cells = rows
      .slice(0, MAX_AUDIT_EXPORT_ROWS)
      .map(({ event, actorName }) => [
        event.createdAt.toISOString(),
        event.action,
        actorName ?? (event.actorUserId ? 'Former user' : 'QuoteRing'),
        event.targetType,
        event.targetId,
        JSON.stringify(event.metadata),
      ]);
    if (cut) {
      cells.push([
        `Only the latest ${MAX_AUDIT_EXPORT_ROWS} events are in this file. Choose fewer days.`,
        null,
        null,
        null,
        null,
        null,
      ]);
    }
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'audit.exported',
      targetType: 'tenant',
      targetId: actor.tenantId,
      metadata: {
        from: period.from,
        to: period.to,
        rows: Math.min(rows.length, MAX_AUDIT_EXPORT_ROWS),
      },
    });
    return {
      filename: `activity-${period.from}-to-${period.to}.csv`,
      contentType: 'text/csv; charset=utf-8',
      body: `\uFEFF${toCsv(['Time', 'Action', 'By', 'Target type', 'Target', 'Details'], cells)}`,
    };
  });
}

/** Text matched with LIKE as typed: `%` and `_` stand for themselves. */
export const escapeLike = (value: string): string =>
  value.replace(/[\\%_]/g, (char) => `\\${char}`);
