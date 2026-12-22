import { sql, withTenant, type Tx } from '@quotering/db';
import {
  addDays,
  buildSummaryMetrics,
  EXPORT_DATASET_LABELS,
  MAX_EXPORT_ROWS,
  toCsv,
  zonedInstant,
  type AssistantRunFact,
  type CallFact,
  type CsvValue,
  type ExportDataset,
  type LeadFact,
  type QuoteFact,
  type ReportPeriod,
  type ReportSummary,
  type VisitFact,
} from '@quotering/shared';
import { recordAudit } from '../identity/audit';
import { clock, type IdentityDeps } from '../identity/context';
import type { TenantActor } from '../identity/tenants';
import { readProfileRow } from '../setup/profile';
import { summaryPdf } from './pdf';

export type ReportDeps = Pick<IdentityDeps, 'db' | 'now'>;

/** Rows one figure is worked out from. A business beyond this needs pre-computed reports. */
const MAX_FACTS = 50_000;

interface Range {
  timeZone: string;
  start: Date;
  /** The first instant after the period. */
  end: Date;
}

/** Midnight on the business's clock; one hour later on the rare day midnight does not exist. */
const dayStart = (timeZone: string, date: string): Date =>
  zonedInstant(timeZone, date, 0) ??
  zonedInstant(timeZone, date, 60) ??
  new Date(`${date}T00:00:00.000Z`);

async function rangeOf(tx: Tx, tenantId: string, period: ReportPeriod) {
  const profile = await readProfileRow(tx, tenantId);
  const timeZone = profile?.timeZone ?? 'UTC';
  const range: Range = {
    timeZone,
    start: dayStart(timeZone, period.from),
    end: dayStart(timeZone, addDays(period.to, 1)),
  };
  return { range, currency: profile?.currency ?? null };
}

async function rows<T>(tx: Tx, query: ReturnType<typeof sql>): Promise<T[]> {
  const result = await tx.execute(query);
  return result.rows as T[];
}
/** An instant as a query value. */
const at = (instant: Date) => sql`${instant.toISOString()}::timestamptz`;
const ms = (value: Date | string | null): number | null =>
  value === null ? null : new Date(value).getTime();

const VISIT_HELD = sql`('scheduled', 'completed', 'no_show')`;

async function callFacts(tx: Tx, tenantId: string, range: Range): Promise<CallFact[]> {
  const found = await rows<{
    status: CallFact['status'];
    reply_sent: boolean;
    responded: boolean;
    booked: boolean;
  }>(
    tx,
    sql`
    select c.status,
           exists (select 1 from messages m
                    where m.tenant_id = c.tenant_id and m.call_id = c.id
                      and m.status in ('sent', 'delivered')) as reply_sent,
           ((c.contact_id is not null and exists (
               select 1 from messages m
                 join conversations v on v.tenant_id = m.tenant_id and v.id = m.conversation_id
                where m.tenant_id = c.tenant_id and v.contact_id = c.contact_id
                  and m.direction = 'inbound'
                  and m.created_at > c.started_at
                  and m.created_at < c.started_at + interval '7 days'))
            or (c.from_number is not null and exists (
               select 1 from calls a
                where a.tenant_id = c.tenant_id and a.from_number = c.from_number
                  and a.status = 'answered'
                  and a.started_at > c.started_at
                  and a.started_at < c.started_at + interval '7 days'))) as responded,
           (c.lead_id is not null and exists (
               select 1 from appointments a
                where a.tenant_id = c.tenant_id and a.lead_id = c.lead_id
                  and a.status in ${VISIT_HELD}
                  and a.created_at >= c.started_at)) as booked
      from calls c
     where c.tenant_id = ${tenantId} and c.is_test = false
       and c.started_at >= ${at(range.start)} and c.started_at < ${at(range.end)}
     limit ${MAX_FACTS}`,
  );
  return found.map((row) => ({
    status: row.status,
    replySent: row.reply_sent,
    customerResponded: row.responded,
    booked: row.booked,
  }));
}

async function leadFacts(tx: Tx, tenantId: string, range: Range): Promise<LeadFact[]> {
  const found = await rows<{
    status: LeadFact['status'];
    source: LeadFact['source'];
    lost_reason: string | null;
    campaign: string | null;
    first_response: string | number | null;
    has_visit: boolean;
  }>(
    tx,
    sql`
    select l.status, l.source, l.lost_reason, l.utm->>'campaign' as campaign,
           (select extract(epoch from min(coalesce(m.sent_at, m.created_at)) - l.created_at)
              from messages m
              join conversations v on v.tenant_id = m.tenant_id and v.id = m.conversation_id
             where m.tenant_id = l.tenant_id and v.contact_id = l.contact_id
               and m.direction = 'outbound' and m.status in ('sent', 'delivered')
               and coalesce(m.sent_at, m.created_at) >= l.created_at) as first_response,
           exists (select 1 from appointments a
                    where a.tenant_id = l.tenant_id and a.lead_id = l.id
                      and a.status in ${VISIT_HELD}) as has_visit
      from leads l
     where l.tenant_id = ${tenantId} and l.is_test = false
       and l.created_at >= ${at(range.start)} and l.created_at < ${at(range.end)}
     limit ${MAX_FACTS}`,
  );
  return found.map((row) => ({
    status: row.status,
    source: row.source,
    lostReason: row.lost_reason,
    campaign: row.campaign,
    firstResponseSeconds:
      row.first_response === null ? null : Math.round(Number(row.first_response)),
    hasVisit: row.has_visit,
  }));
}

async function quoteFacts(tx: Tx, tenantId: string, range: Range): Promise<QuoteFact[]> {
  const found = await rows<{
    status: QuoteFact['status'];
    total_cents: string | number;
    sent_at: Date;
    valid_until: Date;
    decided_at: Date | null;
    completed_at: Date | null;
  }>(
    tx,
    sql`
    select * from (
      select q.status, v.total_cents, q.sent_at, q.valid_until, q.decided_at,
             (select min(a.ends_at) from appointments a
               where a.tenant_id = q.tenant_id and a.lead_id = q.lead_id
                 and a.status = 'completed') as completed_at
        from quotes q
        join quote_versions v
          on v.tenant_id = q.tenant_id and v.quote_id = q.id and v.version = q.current_version
        join leads l on l.tenant_id = q.tenant_id and l.id = q.lead_id
       where q.tenant_id = ${tenantId} and l.is_test = false
         and q.status in ('sent', 'accepted', 'rejected')
    ) touched
     where (sent_at >= ${at(range.start)} and sent_at < ${at(range.end)})
        or (decided_at >= ${at(range.start)} and decided_at < ${at(range.end)})
        or (completed_at >= ${at(range.start)} and completed_at < ${at(range.end)})
     limit ${MAX_FACTS}`,
  );
  return found.map((row) => ({
    status: row.status,
    totalCents: Number(row.total_cents),
    sentAt: new Date(row.sent_at).getTime(),
    validUntil: new Date(row.valid_until).getTime(),
    decidedAt: ms(row.decided_at),
    completedAt: ms(row.completed_at),
  }));
}

async function visitFacts(tx: Tx, tenantId: string, range: Range): Promise<VisitFact[]> {
  const found = await rows<{
    technician_id: string | null;
    technician_name: string | null;
    status: VisitFact['status'];
  }>(
    tx,
    sql`
    select a.technician_membership_id as technician_id, u.name as technician_name, a.status
      from appointments a
      left join leads l on l.tenant_id = a.tenant_id and l.id = a.lead_id
      left join memberships m
        on m.tenant_id = a.tenant_id and m.id = a.technician_membership_id
      left join users u on u.id = m.user_id
     where a.tenant_id = ${tenantId} and l.is_test is not true
       and a.starts_at >= ${at(range.start)} and a.starts_at < ${at(range.end)}
     limit ${MAX_FACTS}`,
  );
  return found.map((row) => ({
    technicianId: row.technician_id,
    technicianName: row.technician_name,
    status: row.status,
  }));
}

async function assistantFacts(tx: Tx, tenantId: string, range: Range) {
  const runs = await rows<{ status: AssistantRunFact['status']; duration_ms: number | null }>(
    tx,
    sql`
    select status, duration_ms from ai_runs
     where tenant_id = ${tenantId}
       and created_at >= ${at(range.start)} and created_at < ${at(range.end)}
     limit ${MAX_FACTS}`,
  );
  const [outcomes] = await rows<{ qualified: string; handed_over: string }>(
    tx,
    sql`
    select count(*) filter (where status = 'qualified') as qualified,
           count(*) filter (where status = 'handed_over') as handed_over
      from qualification_states
     where tenant_id = ${tenantId}
       and updated_at >= ${at(range.start)} and updated_at < ${at(range.end)}`,
  );
  return {
    runs: runs.map((run) => ({ status: run.status, durationMs: run.duration_ms })),
    outcomes: {
      qualified: Number(outcomes?.qualified ?? 0),
      handedOver: Number(outcomes?.handed_over ?? 0),
    },
  };
}

/**
 * Payments Stripe confirmed in the period. Null while the business has not connected Stripe: what
 * was paid is then unknown, which is not the same as nothing.
 */
async function paymentFacts(tx: Tx, tenantId: string, range: Range) {
  const [connected] = await rows<{ on: boolean }>(
    tx,
    sql`select exists (select 1 from payment_connections where tenant_id = ${tenantId}) as on`,
  );
  if (!connected?.on) return null;
  const paid = await rows<{ amount_cents: string | number }>(
    tx,
    sql`
    select p.amount_cents from payments p
      join quotes q on q.tenant_id = p.tenant_id and q.id = p.quote_id
      join leads l on l.tenant_id = q.tenant_id and l.id = q.lead_id
     where p.tenant_id = ${tenantId} and p.status = 'paid' and l.is_test = false
       and p.paid_at >= ${at(range.start)} and p.paid_at < ${at(range.end)}
     limit ${MAX_FACTS}`,
  );
  return paid.map((row) => ({ amountCents: Number(row.amount_cents) }));
}

/** Every figure of the dashboard for one period, on the business's own calendar. */
export async function getReportSummary(
  deps: ReportDeps,
  actor: TenantActor,
  period: ReportPeriod,
): Promise<ReportSummary> {
  const now = clock(deps);
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    const { range, currency } = await rangeOf(tx, actor.tenantId, period);
    const quotesTouched = await quoteFacts(tx, actor.tenantId, range);
    const assistant = await assistantFacts(tx, actor.tenantId, range);
    const bounds = { start: range.start.getTime(), end: range.end.getTime() };
    const metrics = buildSummaryMetrics(
      {
        calls: await callFacts(tx, actor.tenantId, range),
        leads: await leadFacts(tx, actor.tenantId, range),
        quotesSent: quotesTouched.filter(
          (quote) => quote.sentAt >= bounds.start && quote.sentAt < bounds.end,
        ),
        quotesTouched,
        payments: await paymentFacts(tx, actor.tenantId, range),
        visits: await visitFacts(tx, actor.tenantId, range),
        assistantRuns: assistant.runs,
        assistantOutcomes: assistant.outcomes,
      },
      bounds,
      now.getTime(),
    );
    return {
      period: { from: period.from, to: period.to, timeZone: range.timeZone },
      currency,
      generatedAt: now.toISOString(),
      ...metrics,
    };
  });
}

// ---- Export ----

const iso = (value: Date | string | null): string | null =>
  value === null ? null : new Date(value).toISOString();
const amount = (cents: string | number | null): string | null =>
  cents === null ? null : (Number(cents) / 100).toFixed(2);

type Row = Record<string, string | number | boolean | Date | null>;

const DATASETS: Record<
  ExportDataset,
  {
    header: string[];
    query: (tenantId: string, range: Range) => ReturnType<typeof sql>;
    cells: (row: Row) => CsvValue[];
  }
> = {
  leads: {
    header: [
      'Created',
      'Customer',
      'Source',
      'Status',
      'Service',
      'Postal code',
      'Assigned to',
      'Lost reason',
    ],
    query: (tenantId, range) => sql`
      select l.created_at, c.name as customer, l.source, l.status, s.name as service,
             l.postal_code, u.name as assignee, l.lost_reason
        from leads l
        join contacts c on c.tenant_id = l.tenant_id and c.id = l.contact_id
        left join services s on s.tenant_id = l.tenant_id and s.id = l.service_id
        left join memberships m on m.tenant_id = l.tenant_id and m.id = l.assigned_membership_id
        left join users u on u.id = m.user_id
       where l.tenant_id = ${tenantId} and l.is_test = false
         and l.created_at >= ${at(range.start)} and l.created_at < ${at(range.end)}
       order by l.created_at, l.id
       limit ${MAX_EXPORT_ROWS + 1}`,
    cells: (row) => [
      iso(row.created_at as Date),
      row.customer as string,
      row.source as string,
      row.status as string,
      row.service as string | null,
      row.postal_code as string | null,
      row.assignee as string | null,
      row.lost_reason as string | null,
    ],
  },
  calls: {
    header: [
      'Started',
      'Customer',
      'Outcome',
      'Outside opening hours',
      'Seconds',
      'Text reply sent',
    ],
    query: (tenantId, range) => sql`
      select k.started_at, c.name as customer, k.status, k.after_hours, k.duration_seconds,
             exists (select 1 from messages m
                      where m.tenant_id = k.tenant_id and m.call_id = k.id
                        and m.status in ('sent', 'delivered')) as reply_sent
        from calls k
        left join contacts c on c.tenant_id = k.tenant_id and c.id = k.contact_id
       where k.tenant_id = ${tenantId} and k.is_test = false
         and k.started_at >= ${at(range.start)} and k.started_at < ${at(range.end)}
       order by k.started_at, k.id
       limit ${MAX_EXPORT_ROWS + 1}`,
    cells: (row) => [
      iso(row.started_at as Date),
      row.customer as string | null,
      row.status as string,
      row.after_hours as boolean | null,
      row.duration_seconds as number | null,
      row.reply_sent as boolean,
    ],
  },
  quotes: {
    header: [
      'Quote',
      'Customer',
      'Status',
      'Total',
      'Currency',
      'Sent',
      'Open until',
      'Answered',
      'Reason for declining',
    ],
    query: (tenantId, range) => sql`
      select q.number, c.name as customer, q.status, v.total_cents,
             coalesce(q.currency, p.currency) as currency, q.sent_at, q.valid_until, q.decided_at, q.decline_reason
        from quotes q
        join quote_versions v
          on v.tenant_id = q.tenant_id and v.quote_id = q.id and v.version = q.current_version
        join contacts c on c.tenant_id = q.tenant_id and c.id = q.contact_id
        join leads l on l.tenant_id = q.tenant_id and l.id = q.lead_id
        left join business_profiles p on p.tenant_id = q.tenant_id
       where q.tenant_id = ${tenantId} and l.is_test = false
         and q.status in ('sent', 'accepted', 'rejected')
         and q.sent_at >= ${at(range.start)} and q.sent_at < ${at(range.end)}
       order by q.number
       limit ${MAX_EXPORT_ROWS + 1}`,
    cells: (row) => [
      row.number as number,
      row.customer as string,
      row.status as string,
      amount(row.total_cents as string | number),
      row.currency as string | null,
      iso(row.sent_at as Date | null),
      iso(row.valid_until as Date | null),
      iso(row.decided_at as Date | null),
      row.decline_reason as string | null,
    ],
  },
  visits: {
    header: [
      'Starts',
      'Ends',
      'Customer',
      'Technician',
      'Service',
      'Status',
      'Emergency',
      'Reason for cancelling',
    ],
    query: (tenantId, range) => sql`
      select a.starts_at, a.ends_at, c.name as customer, u.name as technician, s.name as service,
             a.status, a.is_emergency, a.cancel_reason
        from appointments a
        join contacts c on c.tenant_id = a.tenant_id and c.id = a.contact_id
        left join leads l on l.tenant_id = a.tenant_id and l.id = a.lead_id
        left join services s on s.tenant_id = a.tenant_id and s.id = a.service_id
        left join memberships m
          on m.tenant_id = a.tenant_id and m.id = a.technician_membership_id
        left join users u on u.id = m.user_id
       where a.tenant_id = ${tenantId} and l.is_test is not true
         and a.starts_at >= ${at(range.start)} and a.starts_at < ${at(range.end)}
       order by a.starts_at, a.id
       limit ${MAX_EXPORT_ROWS + 1}`,
    cells: (row) => [
      iso(row.starts_at as Date),
      iso(row.ends_at as Date),
      row.customer as string,
      row.technician as string | null,
      row.service as string | null,
      row.status as string,
      row.is_emergency as boolean,
      row.cancel_reason as string | null,
    ],
  },
};

export interface ExportedFile {
  filename: string;
  contentType: string;
  body: string | Buffer;
}

/**
 * One list of the business as a CSV file. The export is written to the activity log in the same
 * transaction, with who took it and for which days, and without any of its content.
 */
export async function exportDataset(
  deps: ReportDeps,
  actor: TenantActor,
  dataset: ExportDataset,
  period: ReportPeriod,
): Promise<ExportedFile> {
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    const { range } = await rangeOf(tx, actor.tenantId, period);
    const definition = DATASETS[dataset];
    const found = await rows<Row>(tx, definition.query(actor.tenantId, range));
    const cut = found.length > MAX_EXPORT_ROWS;
    const cells = found.slice(0, MAX_EXPORT_ROWS).map(definition.cells);
    if (cut) {
      cells.push([
        `Only the first ${MAX_EXPORT_ROWS} rows are in this file. Choose a shorter period for the rest.`,
        ...definition.header.slice(1).map(() => null),
      ]);
    }
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'report.exported',
      targetType: 'tenant',
      targetId: actor.tenantId,
      metadata: {
        dataset,
        format: 'csv',
        from: period.from,
        to: period.to,
        rows: Math.min(found.length, MAX_EXPORT_ROWS),
      },
    });
    return {
      filename: `${EXPORT_DATASET_LABELS[dataset].toLowerCase()}-${period.from}-to-${period.to}.csv`,
      contentType: 'text/csv; charset=utf-8',
      // The mark at the start tells spreadsheet programs the file is UTF-8.
      body: `\uFEFF${toCsv(definition.header, cells)}`,
    };
  });
}

/** The dashboard's figures as a one-page PDF. Audited like any other export. */
export async function exportSummaryPdf(
  deps: ReportDeps,
  actor: TenantActor,
  period: ReportPeriod,
): Promise<ExportedFile> {
  const summary = await getReportSummary(deps, actor, period);
  await withTenant(deps.db, actor.tenantId, (tx) =>
    recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'report.exported',
      targetType: 'tenant',
      targetId: actor.tenantId,
      metadata: { dataset: 'summary', format: 'pdf', from: period.from, to: period.to },
    }),
  );
  return {
    filename: `summary-${period.from}-to-${period.to}.pdf`,
    contentType: 'application/pdf',
    body: summaryPdf(actor.tenantName, summary),
  };
}
