import { z } from 'zod';
import { CURRENCIES } from './business';
import { isValidLocalDate } from './hours';
import { idSchema } from './identity';
import { LEAD_SOURCES, type LeadSource, type LeadStatus } from './leads';
import { addDays } from './scheduling';

/**
 * Reports: every figure the dashboard shows is defined here, as a plain function of facts read
 * from the database. The written definitions are in `docs/METRICS.md`; the two must agree.
 *
 * Three rules hold for every figure:
 * - a rate with nothing to divide by is `null` ("no data"), never 0;
 * - leads, calls and quotes made while a business was in test mode are left out before these
 *   functions see them;
 * - the four money figures are separate answers to separate questions and are never added up.
 */

// ---- The period ----

export const MAX_REPORT_DAYS = 366;
const localDate = z.string().refine(isValidLocalDate, 'Use a date as YYYY-MM-DD');

/** A span of whole days on the business's own calendar, both ends included. */
export const reportPeriodSchema = z
  .object({ from: localDate, to: localDate })
  .superRefine((period, context) => {
    if (period.to < period.from) {
      context.addIssue({ code: 'custom', path: ['to'], message: 'The end is before the start' });
    } else if (addDays(period.from, MAX_REPORT_DAYS - 1) < period.to) {
      context.addIssue({
        code: 'custom',
        path: ['to'],
        message: `A report covers at most ${MAX_REPORT_DAYS} days`,
      });
    }
  });
export type ReportPeriod = z.infer<typeof reportPeriodSchema>;

// ---- Arithmetic ----

/** A share between 0 and 1, to four decimals. Null when there is nothing to divide by. */
export function ratio(part: number, whole: number): number | null {
  if (whole <= 0) return null;
  return Math.round((part / whole) * 10_000) / 10_000;
}

/**
 * The value below which the given share of the values lie (nearest rank). Null for no values.
 * The median is `percentile(values, 50)`.
 */
export function percentile(values: readonly number[], share: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((share / 100) * sorted.length));
  return sorted[Math.min(rank, sorted.length) - 1] ?? null;
}

// ---- Missed calls ----

export interface CallFact {
  status: 'ringing' | 'answered' | 'missed' | 'failed';
  /** A text answering this call went out (sent or delivered). */
  replySent: boolean;
  /** The caller wrote back, or was reached, within seven days of the call. */
  customerResponded: boolean;
  /** A visit was booked for the lead this call created or joined. */
  booked: boolean;
}

export interface MissedCallMetric {
  calls: number;
  answered: number;
  missed: number;
  /** Missed calls that got a text back. */
  replied: number;
  /** Missed calls after which the caller answered or a visit was booked. */
  recovered: number;
  /** Missed calls that ended in a booked visit. */
  booked: number;
  /** recovered / missed. */
  recoveryRate: number | null;
}

export function missedCallMetric(calls: readonly CallFact[]): MissedCallMetric {
  // A forwarded call that failed reached nobody, and is texted back like a missed one.
  const missed = calls.filter((call) => call.status === 'missed' || call.status === 'failed');
  const recovered = missed.filter((call) => call.customerResponded || call.booked).length;
  return {
    calls: calls.length,
    answered: calls.filter((call) => call.status === 'answered').length,
    missed: missed.length,
    replied: missed.filter((call) => call.replySent).length,
    recovered,
    booked: missed.filter((call) => call.booked).length,
    recoveryRate: ratio(recovered, missed.length),
  };
}

// ---- Leads ----

export interface LeadFact {
  status: LeadStatus;
  source: LeadSource;
  /** Seconds from the lead arriving to the first message that went out to the customer. */
  firstResponseSeconds: number | null;
  /** The lead has a visit that is scheduled, completed or was a no-show. */
  hasVisit: boolean;
  lostReason: string | null;
  /** The campaign a web form named, or the label of the number a caller rang. */
  campaign: string | null;
}

export interface ResponseTimeMetric {
  leads: number;
  /** Leads that got a message. */
  answered: number;
  medianSeconds: number | null;
  /** Nine in ten answered leads were answered within this time. */
  p90Seconds: number | null;
}

export function responseTimeMetric(leads: readonly LeadFact[]): ResponseTimeMetric {
  const times = leads
    .map((lead) => lead.firstResponseSeconds)
    .filter((value): value is number => value !== null && value >= 0);
  return {
    leads: leads.length,
    answered: times.length,
    medianSeconds: percentile(times, 50),
    p90Seconds: percentile(times, 90),
  };
}

const QUALIFIED_OR_FURTHER: readonly LeadStatus[] = ['qualified', 'booked', 'won'];

export interface ConversionMetric {
  leads: number;
  count: number;
  rate: number | null;
}

/** Leads that are qualified, booked or won now, out of the leads that arrived. */
export function qualificationMetric(leads: readonly LeadFact[]): ConversionMetric {
  const count = leads.filter((lead) => QUALIFIED_OR_FURTHER.includes(lead.status)).length;
  return { leads: leads.length, count, rate: ratio(count, leads.length) };
}

/** Leads with a visit, out of the leads that arrived. */
export function bookingMetric(leads: readonly LeadFact[]): ConversionMetric {
  const count = leads.filter((lead) => lead.hasVisit).length;
  return { leads: leads.length, count, rate: ratio(count, leads.length) };
}

export interface SourceRow {
  source: LeadSource;
  leads: number;
  booked: number;
}

/** Leads and booked leads per source, largest first. Sources with no leads are left out. */
export function sourceBreakdown(leads: readonly LeadFact[]): SourceRow[] {
  const rows = new Map<LeadSource, SourceRow>();
  for (const lead of leads) {
    const row = rows.get(lead.source) ?? { source: lead.source, leads: 0, booked: 0 };
    row.leads += 1;
    if (lead.hasVisit) row.booked += 1;
    rows.set(lead.source, row);
  }
  return [...rows.values()].sort((a, b) => b.leads - a.leads || a.source.localeCompare(b.source));
}

export interface CampaignRow {
  campaign: string;
  leads: number;
  booked: number;
}

/** Leads and booked leads per campaign or tracked number, largest first. Leads without one are left out. */
export function campaignBreakdown(leads: readonly LeadFact[]): CampaignRow[] {
  const rows = new Map<string, CampaignRow>();
  for (const lead of leads) {
    const name = lead.campaign?.trim();
    if (!name) continue;
    const row = rows.get(name) ?? { campaign: name, leads: 0, booked: 0 };
    row.leads += 1;
    if (lead.hasVisit) row.booked += 1;
    rows.set(name, row);
  }
  return [...rows.values()].sort(
    (a, b) => b.leads - a.leads || a.campaign.localeCompare(b.campaign),
  );
}

export const NO_REASON = 'No reason given';
export interface LostReasonRow {
  reason: string;
  count: number;
}

/**
 * Lost leads by the reason staff typed. Reasons are compared without case and surrounding
 * spaces; the first spelling seen is the one shown.
 */
export function lostReasonBreakdown(leads: readonly LeadFact[]): LostReasonRow[] {
  const rows = new Map<string, LostReasonRow>();
  for (const lead of leads) {
    if (lead.status !== 'lost') continue;
    const shown = lead.lostReason?.trim() || NO_REASON;
    const key = shown.toLowerCase();
    const row = rows.get(key) ?? { reason: shown, count: 0 };
    row.count += 1;
    rows.set(key, row);
  }
  return [...rows.values()].sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
}

// ---- Quotes and money ----

export interface QuoteFact {
  status: 'sent' | 'accepted' | 'rejected';
  totalCents: number;
  /** Milliseconds since 1970. */
  sentAt: number;
  validUntil: number;
  decidedAt: number | null;
  /** When a visit for the quote's lead was completed, if one was. */
  completedAt: number | null;
}

export interface QuoteMetric {
  sent: number;
  accepted: number;
  declined: number;
  /** Past their date with no answer. */
  expired: number;
  waiting: number;
  /** accepted / sent. */
  acceptanceRate: number | null;
}

const isWaiting = (quote: QuoteFact, now: number) =>
  quote.status === 'sent' && quote.validUntil > now;

/** What became of the quotes sent in the period. */
export function quoteMetric(sentInPeriod: readonly QuoteFact[], now: number): QuoteMetric {
  const accepted = sentInPeriod.filter((quote) => quote.status === 'accepted').length;
  const waiting = sentInPeriod.filter((quote) => isWaiting(quote, now)).length;
  return {
    sent: sentInPeriod.length,
    accepted,
    declined: sentInPeriod.filter((quote) => quote.status === 'rejected').length,
    expired: sentInPeriod.filter((quote) => quote.status === 'sent' && !isWaiting(quote, now))
      .length,
    waiting,
    acceptanceRate: ratio(accepted, sentInPeriod.length),
  };
}

export interface MoneyFigure {
  /** Null when the figure cannot be known, which is different from zero. */
  cents: number | null;
  /** How many quotes or payments the figure is made of. */
  count: number;
}

/**
 * Four separate figures. Each answers its own question, a quote can be in more than one of them,
 * and no total of them exists anywhere in the product.
 */
export interface MoneyFigures {
  /** Quotes sent in the period that still wait for an answer. Not income. */
  pipeline: MoneyFigure;
  /** Quotes customers accepted in the period. */
  booked: MoneyFigure;
  /** Accepted quotes whose visit was completed in the period. */
  completed: MoneyFigure;
  /** Payments confirmed by a payment provider in the period. */
  paid: MoneyFigure;
}

const sum = (quotes: readonly QuoteFact[]): MoneyFigure => ({
  cents: quotes.reduce((total, quote) => total + quote.totalCents, 0),
  count: quotes.length,
});
const within = (instant: number | null, start: number, end: number) =>
  instant !== null && instant >= start && instant < end;

export interface PaymentFact {
  amountCents: number;
}

/**
 * `quotes` are all quotes sent, decided or completed in the period. `payments` is null while no
 * payment provider reports to QuoteRing: the paid figure is then unknown, not zero.
 */
export function moneyFigures(
  quotes: readonly QuoteFact[],
  payments: readonly PaymentFact[] | null,
  period: { start: number; end: number },
  now: number,
): MoneyFigures {
  const { start, end } = period;
  return {
    pipeline: sum(
      quotes.filter((quote) => within(quote.sentAt, start, end) && isWaiting(quote, now)),
    ),
    booked: sum(
      quotes.filter((quote) => quote.status === 'accepted' && within(quote.decidedAt, start, end)),
    ),
    completed: sum(
      quotes.filter(
        (quote) => quote.status === 'accepted' && within(quote.completedAt, start, end),
      ),
    ),
    paid:
      payments === null
        ? { cents: null, count: 0 }
        : {
            cents: payments.reduce((total, payment) => total + payment.amountCents, 0),
            count: payments.length,
          },
  };
}

// ---- Visits ----

export interface VisitFact {
  technicianId: string | null;
  technicianName: string | null;
  status: 'pending_approval' | 'scheduled' | 'completed' | 'cancelled' | 'no_show';
}

export interface TechnicianRow {
  technicianId: string;
  name: string;
  scheduled: number;
  completed: number;
  noShows: number;
  cancelled: number;
  /** noShows / (completed + noShows): of the visits that were due, how many found nobody. */
  noShowRate: number | null;
}

/** Visits per technician, by how they ended. Visits with no technician are left out. */
export function technicianBreakdown(visits: readonly VisitFact[]): TechnicianRow[] {
  const rows = new Map<string, TechnicianRow>();
  for (const visit of visits) {
    if (!visit.technicianId) continue;
    const row = rows.get(visit.technicianId) ?? {
      technicianId: visit.technicianId,
      name: visit.technicianName ?? 'Former team member',
      scheduled: 0,
      completed: 0,
      noShows: 0,
      cancelled: 0,
      noShowRate: null,
    };
    if (visit.status === 'scheduled') row.scheduled += 1;
    else if (visit.status === 'completed') row.completed += 1;
    else if (visit.status === 'no_show') row.noShows += 1;
    else if (visit.status === 'cancelled') row.cancelled += 1;
    rows.set(visit.technicianId, row);
  }
  return [...rows.values()]
    .map((row) => ({ ...row, noShowRate: ratio(row.noShows, row.completed + row.noShows) }))
    .sort((a, b) => b.completed - a.completed || a.name.localeCompare(b.name));
}

export interface VisitMetric {
  visits: number;
  completed: number;
  noShows: number;
  cancelled: number;
  noShowRate: number | null;
}

export function visitMetric(visits: readonly VisitFact[]): VisitMetric {
  const completed = visits.filter((visit) => visit.status === 'completed').length;
  const noShows = visits.filter((visit) => visit.status === 'no_show').length;
  return {
    visits: visits.length,
    completed,
    noShows,
    cancelled: visits.filter((visit) => visit.status === 'cancelled').length,
    noShowRate: ratio(noShows, completed + noShows),
  };
}

// ---- The assistant ----

export interface AssistantRunFact {
  status: 'applied' | 'safety_stop' | 'invalid_output' | 'provider_error' | 'discarded';
  durationMs: number | null;
}

export interface AssistantMetric {
  /** Customer messages the assistant was asked to read. */
  turns: number;
  applied: number;
  safetyStops: number;
  /** Readings thrown away because they did not fit the schema, after one retry. */
  invalid: number;
  errors: number;
  /** Answers dropped because a person had taken over in the meantime. */
  discarded: number;
  /** applied / turns. */
  appliedRate: number | null;
  medianDurationMs: number | null;
  /** Conversations the assistant brought to "qualified" in the period. */
  qualified: number;
  /** Conversations it handed to a person in the period. */
  handedOver: number;
}

export function assistantMetric(
  runs: readonly AssistantRunFact[],
  outcomes: { qualified: number; handedOver: number },
): AssistantMetric {
  const count = (status: AssistantRunFact['status']) =>
    runs.filter((run) => run.status === status).length;
  const applied = count('applied');
  return {
    turns: runs.length,
    applied,
    safetyStops: count('safety_stop'),
    invalid: count('invalid_output'),
    errors: count('provider_error'),
    discarded: count('discarded'),
    appliedRate: ratio(applied, runs.length),
    medianDurationMs: percentile(
      runs.map((run) => run.durationMs).filter((value): value is number => value !== null),
      50,
    ),
    qualified: outcomes.qualified,
    handedOver: outcomes.handedOver,
  };
}

// ---- The summary ----

export interface ReportFacts {
  calls: readonly CallFact[];
  leads: readonly LeadFact[];
  /** Quotes sent in the period. */
  quotesSent: readonly QuoteFact[];
  /** Quotes sent, decided or completed in the period. */
  quotesTouched: readonly QuoteFact[];
  payments: readonly PaymentFact[] | null;
  visits: readonly VisitFact[];
  assistantRuns: readonly AssistantRunFact[];
  assistantOutcomes: { qualified: number; handedOver: number };
}

export function buildSummaryMetrics(
  facts: ReportFacts,
  period: { start: number; end: number },
  now: number,
) {
  return {
    /** False when nothing at all happened in the period, so the screen can say so. */
    hasData:
      facts.calls.length +
        facts.leads.length +
        facts.quotesTouched.length +
        facts.visits.length +
        facts.assistantRuns.length >
      0,
    missedCalls: missedCallMetric(facts.calls),
    responseTime: responseTimeMetric(facts.leads),
    qualification: qualificationMetric(facts.leads),
    booking: bookingMetric(facts.leads),
    quotes: quoteMetric(facts.quotesSent, now),
    money: moneyFigures(facts.quotesTouched, facts.payments, period, now),
    sources: sourceBreakdown(facts.leads),
    campaigns: campaignBreakdown(facts.leads),
    lostReasons: lostReasonBreakdown(facts.leads),
    visits: visitMetric(facts.visits),
    technicians: technicianBreakdown(facts.visits),
    assistant: assistantMetric(facts.assistantRuns, facts.assistantOutcomes),
  };
}

const rate = z.number().min(0).max(1).nullable();
const count = z.number().int().min(0);
// Strict on purpose: a "total" slipped in beside the four figures fails the response.
const moneyFigureSchema = z.strictObject({ cents: z.number().int().nullable(), count });
const conversionSchema = z.object({ leads: count, count, rate });

export const reportSummarySchema = z.object({
  period: z.object({ from: z.string(), to: z.string(), timeZone: z.string() }),
  currency: z.enum(CURRENCIES).nullable(),
  generatedAt: z.iso.datetime(),
  hasData: z.boolean(),
  missedCalls: z.object({
    calls: count,
    answered: count,
    missed: count,
    replied: count,
    recovered: count,
    booked: count,
    recoveryRate: rate,
  }),
  responseTime: z.object({
    leads: count,
    answered: count,
    medianSeconds: z.number().nullable(),
    p90Seconds: z.number().nullable(),
  }),
  qualification: conversionSchema,
  booking: conversionSchema,
  quotes: z.object({
    sent: count,
    accepted: count,
    declined: count,
    expired: count,
    waiting: count,
    acceptanceRate: rate,
  }),
  money: z.strictObject({
    pipeline: moneyFigureSchema,
    booked: moneyFigureSchema,
    completed: moneyFigureSchema,
    paid: moneyFigureSchema,
  }),
  sources: z.array(z.object({ source: z.enum(LEAD_SOURCES), leads: count, booked: count })),
  campaigns: z.array(z.object({ campaign: z.string(), leads: count, booked: count })),
  lostReasons: z.array(z.object({ reason: z.string(), count })),
  visits: z.object({
    visits: count,
    completed: count,
    noShows: count,
    cancelled: count,
    noShowRate: rate,
  }),
  technicians: z.array(
    z.object({
      technicianId: idSchema,
      name: z.string(),
      scheduled: count,
      completed: count,
      noShows: count,
      cancelled: count,
      noShowRate: rate,
    }),
  ),
  assistant: z.object({
    turns: count,
    applied: count,
    safetyStops: count,
    invalid: count,
    errors: count,
    discarded: count,
    appliedRate: rate,
    medianDurationMs: z.number().nullable(),
    qualified: count,
    handedOver: count,
  }),
});
export type ReportSummary = z.infer<typeof reportSummarySchema>;

export const MONEY_FIGURE_LABELS: Record<keyof MoneyFigures, { title: string; meaning: string }> = {
  pipeline: {
    title: 'Waiting for an answer',
    meaning: 'Quotes sent in this period that the customer has not answered yet. Not income.',
  },
  booked: {
    title: 'Accepted',
    meaning: 'Quotes customers accepted in this period.',
  },
  completed: {
    title: 'Work completed',
    meaning: 'Accepted quotes whose visit was completed in this period.',
  },
  paid: {
    title: 'Paid',
    meaning: 'Payments confirmed by a payment provider in this period.',
  },
};

// ---- Export ----

export const EXPORT_DATASETS = ['leads', 'calls', 'quotes', 'visits'] as const;
export type ExportDataset = (typeof EXPORT_DATASETS)[number];
export const EXPORT_DATASET_LABELS: Record<ExportDataset, string> = {
  leads: 'Leads',
  calls: 'Calls',
  quotes: 'Quotes',
  visits: 'Visits',
};
export const exportQuerySchema = z
  .object({ dataset: z.enum(EXPORT_DATASETS), from: localDate, to: localDate })
  .superRefine((value, context) => {
    const period = reportPeriodSchema.safeParse({ from: value.from, to: value.to });
    if (!period.success) {
      for (const issue of period.error.issues) {
        context.addIssue({ code: 'custom', path: issue.path, message: issue.message });
      }
    }
  });
/** Rows one export may hold. Beyond it the file says that it was cut. */
export const MAX_EXPORT_ROWS = 20_000;

export type CsvValue = string | number | boolean | null;

/**
 * One cell of a CSV file. Text that a spreadsheet would run as a formula (it starts with `=`,
 * `+`, `-`, `@`, a tab or a line break) gets a leading apostrophe, so it is shown, not run.
 * Numbers produced by QuoteRing itself are written as they are.
 */
export function csvCell(value: CsvValue): string {
  if (value === null) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  const safe = /^[=+\-@\t\r\n]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) || safe !== safe.trim() ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** A whole file: a header row, then the rows, with the line ends spreadsheets expect. */
export function toCsv(header: readonly string[], rows: ReadonlyArray<readonly CsvValue[]>): string {
  const lines = [header.map(csvCell).join(',')];
  for (const row of rows) lines.push(row.map(csvCell).join(','));
  return `${lines.join('\r\n')}\r\n`;
}
