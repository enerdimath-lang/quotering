import {
  aliasedTable,
  and,
  desc,
  eq,
  gt,
  inArray,
  isNull,
  lte,
  newId,
  or,
  schema,
  sql,
  withTenant,
  type Tx,
} from '@quotering/db';
import {
  decodeCursor,
  encodeCursor,
  MAX_QUOTE_TOTAL_CENTS,
  quoteTotals,
  type CreateQuoteRequest,
  type PublicQuote,
  type Quote,
  type QuoteDetail,
  type QuoteStatus,
  type QuoteVersion,
  type ReviseQuoteRequest,
  type SendQuoteResponse,
  type StoredQuoteStatus,
} from '@quotering/shared';
import { z } from 'zod';
import { badRequest, conflict, notFound, ruleViolation } from '../errors';
import { recordAudit } from '../identity/audit';
import { recordOutboundEvent } from '../integrations/events';
import { clock } from '../identity/context';
import type { TenantActor } from '../identity/tenants';
import { generateToken, hashToken } from '../identity/tokens';
import { quoteFollowUpJob } from '../jobRegistry';
import { findPublicTenant, lockKey } from '../leads/intake';
import type { MessagingDeps } from '../messaging/numbers';
import { textCustomer } from '../scheduling/notify';
import { readProfileRow } from '../setup/profile';
import { ensureRules } from './rules';

const { contacts, estimates, leads, quoteVersions, quotes, timelineEvents, users } = schema;

export interface QuoteDeps extends MessagingDeps {
  /** Where the web app is served. Customer links point there. */
  webOrigin: string;
}

const DAY = 24 * 60 * 60 * 1000;
type QuoteRow = typeof quotes.$inferSelect;
type VersionRow = typeof quoteVersions.$inferSelect;

const effectiveStatus = (row: QuoteRow, now: Date): QuoteStatus =>
  row.status === 'sent' && row.validUntil !== null && row.validUntil <= now
    ? 'expired'
    : row.status;

const overLimit = (totalCents: number, threshold: number | null): boolean =>
  threshold !== null && totalCents > threshold;

interface Loaded {
  quote: QuoteRow;
  contactName: string;
  totalCents: number;
  approvedByName: string | null;
}

const approver = aliasedTable(users, 'approver');

function selectQuotes(tx: Tx, tenantId: string) {
  return tx
    .select({
      quote: quotes,
      contactName: contacts.name,
      totalCents: quoteVersions.totalCents,
      approvedByName: approver.name,
    })
    .from(quotes)
    .innerJoin(contacts, and(eq(contacts.tenantId, tenantId), eq(contacts.id, quotes.contactId)))
    .innerJoin(
      quoteVersions,
      and(
        eq(quoteVersions.tenantId, tenantId),
        eq(quoteVersions.quoteId, quotes.id),
        eq(quoteVersions.version, quotes.currentVersion),
      ),
    )
    .leftJoin(approver, eq(approver.id, quotes.approvedByUserId));
}

function toQuote(
  row: Loaded,
  context: { now: Date; threshold: number | null; currency: Quote['currency'] },
): Quote {
  const { quote } = row;
  const approved = quote.approvedVersion === quote.currentVersion;
  return {
    id: quote.id,
    number: quote.number,
    status: effectiveStatus(quote, context.now),
    leadId: quote.leadId,
    contactId: quote.contactId,
    contactName: row.contactName,
    currency: quote.currency ?? context.currency,
    version: quote.currentVersion,
    totalCents: row.totalCents,
    needsApproval: overLimit(row.totalCents, context.threshold) && !approved,
    approvedByName: approved ? row.approvedByName : null,
    sentAt: quote.sentAt?.toISOString() ?? null,
    validUntil: quote.validUntil?.toISOString() ?? null,
    decidedAt: quote.decidedAt?.toISOString() ?? null,
    declineReason: quote.declineReason,
    createdAt: quote.createdAt.toISOString(),
    updatedAt: quote.updatedAt.toISOString(),
  };
}

const toVersion = (row: VersionRow, createdByName: string | null): QuoteVersion => ({
  version: row.version,
  lines: row.lines,
  notes: row.notes,
  subtotalCents: row.subtotalCents,
  taxRateBps: row.taxRateBps,
  taxCents: row.taxCents,
  totalCents: row.totalCents,
  rulesVersion: row.rulesVersion,
  createdAt: row.createdAt.toISOString(),
  createdByName,
});

async function context(tx: Tx, tenantId: string, now: Date) {
  const { version, rules } = await ensureRules(tx, tenantId, now);
  const currency = (await readProfileRow(tx, tenantId))?.currency ?? null;
  return { now, rules, rulesVersion: version, threshold: rules.approvalThresholdCents, currency };
}

async function loadQuote(tx: Tx, tenantId: string, quoteId: string): Promise<Loaded> {
  const [row] = await selectQuotes(tx, tenantId)
    .where(and(eq(quotes.tenantId, tenantId), eq(quotes.id, quoteId)))
    .limit(1);
  if (!row) throw notFound('Quote');
  return row;
}

async function addVersion(
  tx: Tx,
  actor: TenantActor,
  quoteId: string,
  version: number,
  input: ReviseQuoteRequest & { estimateId?: string | null },
  pricing: { rules: { taxRateBps: number }; rulesVersion: number },
  now: Date,
): Promise<number> {
  const totals = quoteTotals(input.lines, pricing.rules.taxRateBps);
  if (totals.totalCents > MAX_QUOTE_TOTAL_CENTS) {
    throw ruleViolation('This quote is too large', [
      { path: 'lines', message: 'The total is above what a quote can hold' },
    ]);
  }
  await tx.insert(quoteVersions).values({
    id: newId(),
    tenantId: actor.tenantId,
    quoteId,
    version,
    lines: totals.lines,
    notes: input.notes,
    subtotalCents: totals.subtotalCents,
    taxRateBps: pricing.rules.taxRateBps,
    taxCents: totals.taxCents,
    totalCents: totals.totalCents,
    rulesVersion: pricing.rulesVersion,
    estimateId: input.estimateId ?? null,
    createdByUserId: actor.userId,
    createdAt: now,
  });
  return totals.totalCents;
}

// ---- Reading ----

const quoteCursorSchema = z.object({ t: z.iso.datetime(), id: z.uuid() });
const QUOTES_PER_PAGE = 50;

export async function listQuotes(
  deps: QuoteDeps,
  actor: TenantActor,
  filter: {
    status?: QuoteStatus | undefined;
    leadId?: string | undefined;
    /** Part of the customer's name, or a quote number. */
    q?: string | undefined;
    cursor?: string | undefined;
  },
): Promise<{ items: Quote[]; nextCursor: string | null }> {
  const now = clock(deps);
  const cursor = filter.cursor ? decodeCursor(filter.cursor, quoteCursorSchema) : null;
  if (filter.cursor && !cursor) throw badRequest('The cursor is not valid');
  const search = filter.q?.trim() ?? '';
  const number = /^#?(\d{1,9})$/.exec(search)?.[1];
  const pattern = `%${search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  // Compared in whole milliseconds, which is all a cursor can carry.
  const changed = sql`date_trunc('milliseconds', ${quotes.updatedAt})`;
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    // "Expired" is a sent quote past its date.
    const stored: StoredQuoteStatus | undefined =
      filter.status === 'expired' ? 'sent' : filter.status;
    const rows = await selectQuotes(tx, actor.tenantId)
      .where(
        and(
          eq(quotes.tenantId, actor.tenantId),
          stored ? eq(quotes.status, stored) : undefined,
          filter.status === 'expired' ? lte(quotes.validUntil, now) : undefined,
          filter.status === 'sent'
            ? or(isNull(quotes.validUntil), gt(quotes.validUntil, now))
            : undefined,
          filter.leadId ? eq(quotes.leadId, filter.leadId) : undefined,
          search === ''
            ? undefined
            : or(
                sql`${contacts.name} ilike ${pattern}`,
                number ? eq(quotes.number, Number(number)) : undefined,
              ),
          cursor
            ? sql`(${changed}, ${quotes.id}) < (${cursor.t}::timestamptz, ${cursor.id}::uuid)`
            : undefined,
        ),
      )
      .orderBy(desc(changed), desc(quotes.id))
      .limit(QUOTES_PER_PAGE + 1);
    const shared = await context(tx, actor.tenantId, now);
    const page = rows.slice(0, QUOTES_PER_PAGE);
    const last = page.at(-1)?.quote;
    return {
      items: page.map((row) => toQuote(row, shared)),
      nextCursor:
        rows.length > page.length && last
          ? encodeCursor({ t: last.updatedAt.toISOString(), id: last.id })
          : null,
    };
  });
}

async function detail(tx: Tx, tenantId: string, quoteId: string, now: Date): Promise<QuoteDetail> {
  const row = await loadQuote(tx, tenantId, quoteId);
  const versions = await tx
    .select({ version: quoteVersions, createdByName: users.name })
    .from(quoteVersions)
    .leftJoin(users, eq(users.id, quoteVersions.createdByUserId))
    .where(and(eq(quoteVersions.tenantId, tenantId), eq(quoteVersions.quoteId, quoteId)))
    .orderBy(desc(quoteVersions.version));
  return {
    quote: toQuote(row, await context(tx, tenantId, now)),
    versions: versions.map((item) => toVersion(item.version, item.createdByName)),
  };
}

export async function getQuote(
  deps: QuoteDeps,
  actor: TenantActor,
  quoteId: string,
): Promise<QuoteDetail> {
  return withTenant(deps.db, actor.tenantId, (tx) =>
    detail(tx, actor.tenantId, quoteId, clock(deps)),
  );
}

// ---- Writing ----

/** Starts a quote for a lead as a draft. The same request key returns the quote made first. */
export async function createQuote(
  deps: QuoteDeps,
  actor: TenantActor,
  input: CreateQuoteRequest,
): Promise<{ detail: QuoteDetail; created: boolean }> {
  const now = clock(deps);
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    await lockKey(tx, `quote-key:${actor.tenantId}:${input.idempotencyKey}`);
    const [existing] = await tx
      .select({ id: quotes.id })
      .from(quotes)
      .where(
        and(eq(quotes.tenantId, actor.tenantId), eq(quotes.idempotencyKey, input.idempotencyKey)),
      )
      .limit(1);
    if (existing) {
      return { detail: await detail(tx, actor.tenantId, existing.id, now), created: false };
    }

    const [lead] = await tx
      .select({ id: leads.id, contactId: leads.contactId })
      .from(leads)
      .where(and(eq(leads.tenantId, actor.tenantId), eq(leads.id, input.leadId)))
      .limit(1);
    if (!lead) throw notFound('Lead');
    if (input.estimateId) {
      const [estimate] = await tx
        .select({ id: estimates.id })
        .from(estimates)
        .where(
          and(
            eq(estimates.tenantId, actor.tenantId),
            eq(estimates.id, input.estimateId),
            eq(estimates.leadId, lead.id),
          ),
        )
        .limit(1);
      if (!estimate) throw notFound('Estimate');
    }

    // Numbers count up per business, so they are handed out one at a time.
    await lockKey(tx, `quote-number:${actor.tenantId}`);
    const [last] = await tx
      .select({ number: sql<number>`coalesce(max(${quotes.number}), 0)::int` })
      .from(quotes)
      .where(eq(quotes.tenantId, actor.tenantId));
    const id = newId();
    const pricing = await context(tx, actor.tenantId, now);
    await tx.insert(quotes).values({
      id,
      tenantId: actor.tenantId,
      number: (last?.number ?? 0) + 1,
      leadId: lead.id,
      contactId: lead.contactId,
      status: 'draft',
      currentVersion: 1,
      currency: pricing.currency,
      idempotencyKey: input.idempotencyKey,
      createdByUserId: actor.userId,
      createdAt: now,
      updatedAt: now,
    });
    await addVersion(tx, actor, id, 1, input, pricing, now);
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'quote.created',
      targetType: 'quote',
      targetId: id,
      metadata: {},
    });
    return { detail: await detail(tx, actor.tenantId, id, now), created: true };
  });
}

/** Runs `fn` on a quote while holding its lock, then returns the quote as it now stands. */
async function change(
  deps: QuoteDeps,
  actor: TenantActor,
  quoteId: string,
  fn: (tx: Tx, row: Loaded, pricing: Awaited<ReturnType<typeof context>>) => Promise<void>,
): Promise<QuoteDetail> {
  const now = clock(deps);
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    await lockKey(tx, `quote:${quoteId}`);
    const row = await loadQuote(tx, actor.tenantId, quoteId);
    await fn(tx, row, await context(tx, actor.tenantId, now));
    return detail(tx, actor.tenantId, quoteId, now);
  });
}

/**
 * Replaces the lines of a quote with a new version. The earlier versions stay. A quote that had
 * gone out is withdrawn: its link stops working and it is a draft again, because the customer
 * must not be able to accept a price that is no longer offered.
 */
export async function reviseQuote(
  deps: QuoteDeps,
  actor: TenantActor,
  quoteId: string,
  input: ReviseQuoteRequest,
): Promise<QuoteDetail> {
  return change(deps, actor, quoteId, async (tx, row, pricing) => {
    if (row.quote.status === 'accepted') {
      throw ruleViolation('The customer accepted this quote. It can no longer be changed.');
    }
    const version = row.quote.currentVersion + 1;
    await addVersion(tx, actor, quoteId, version, input, pricing, pricing.now);
    await tx
      .update(quotes)
      .set({
        status: 'draft',
        currentVersion: version,
        tokenHash: null,
        sentAt: null,
        validUntil: null,
        decidedAt: null,
        declineReason: null,
        updatedAt: pricing.now,
      })
      .where(and(eq(quotes.tenantId, actor.tenantId), eq(quotes.id, quoteId)));
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'quote.revised',
      targetType: 'quote',
      targetId: quoteId,
      metadata: { version, withdrawn: row.quote.status === 'sent' },
    });
  });
}

/** Puts a draft that is above the limit in front of the people who can approve it. */
export async function requestQuoteApproval(
  deps: QuoteDeps,
  actor: TenantActor,
  quoteId: string,
): Promise<QuoteDetail> {
  return change(deps, actor, quoteId, async (tx, row, pricing) => {
    if (row.quote.status !== 'draft')
      throw ruleViolation('Only a draft can be put up for approval');
    const approved = row.quote.approvedVersion === row.quote.currentVersion;
    if (!overLimit(row.totalCents, pricing.threshold) || approved) {
      throw ruleViolation('This quote does not need approval. It can be sent.');
    }
    await tx
      .update(quotes)
      .set({ status: 'pending_approval', updatedAt: pricing.now })
      .where(and(eq(quotes.tenantId, actor.tenantId), eq(quotes.id, quoteId)));
  });
}

/** A person with the right to approve accepts the current version. Recorded with their name. */
export async function approveQuote(
  deps: QuoteDeps,
  actor: TenantActor,
  quoteId: string,
): Promise<QuoteDetail> {
  return change(deps, actor, quoteId, async (tx, row, pricing) => {
    if (row.quote.status !== 'draft' && row.quote.status !== 'pending_approval') {
      throw ruleViolation('Only a draft or a quote waiting for approval can be approved');
    }
    await tx
      .update(quotes)
      .set({
        status: 'approved',
        approvedVersion: row.quote.currentVersion,
        approvedByUserId: actor.userId,
        updatedAt: pricing.now,
      })
      .where(and(eq(quotes.tenantId, actor.tenantId), eq(quotes.id, quoteId)));
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'quote.approved',
      targetType: 'quote',
      targetId: quoteId,
      metadata: { version: row.quote.currentVersion, totalCents: row.totalCents },
    });
  });
}

/** The address of a customer's page for a quote. */
export const quoteLink = (webOrigin: string, slug: string, token: string): string =>
  `${webOrigin}/q/${slug}/${token}`;

async function tenantSlug(tx: Tx, tenantId: string): Promise<{ slug: string; name: string }> {
  const [tenant] = await tx
    .select({ slug: schema.tenants.slug, name: schema.tenants.name })
    .from(schema.tenants)
    .where(eq(schema.tenants.id, tenantId));
  if (!tenant) throw notFound('Business');
  return tenant;
}

/**
 * Sends a quote: gives it a link and an end date and texts the link to the customer if the
 * sending rules allow. A quote above the business's limit is refused until someone has approved
 * the version being sent. Sending again replaces the link; the old one stops working.
 */
export async function sendQuote(
  deps: QuoteDeps,
  actor: TenantActor,
  quoteId: string,
): Promise<SendQuoteResponse> {
  const now = clock(deps);
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    await lockKey(tx, `quote:${quoteId}`);
    const row = await loadQuote(tx, actor.tenantId, quoteId);
    const pricing = await context(tx, actor.tenantId, now);
    const { quote } = row;
    if (quote.status === 'accepted' || quote.status === 'rejected') {
      throw ruleViolation('The customer has already answered this quote');
    }
    if (quote.status === 'pending_approval') {
      throw ruleViolation('This quote is waiting for approval');
    }
    const approved = quote.approvedVersion === quote.currentVersion;
    if (overLimit(row.totalCents, pricing.threshold) && !approved) {
      throw ruleViolation('This quote is above your approval limit. It must be approved first.');
    }

    const token = generateToken();
    const validUntil = new Date(now.getTime() + pricing.rules.quoteValidDays * DAY);
    await tx
      .update(quotes)
      .set({
        status: 'sent',
        tokenHash: hashToken(token),
        sentAt: now,
        validUntil,
        updatedAt: now,
      })
      .where(and(eq(quotes.tenantId, actor.tenantId), eq(quotes.id, quoteId)));

    const tenant = await tenantSlug(tx, actor.tenantId);
    const link = quoteLink(deps.webOrigin, tenant.slug, token);
    const sent = await textCustomer(deps, tx, actor.tenantId, quote.contactId, {
      body: `${tenant.name}: your quote is ready. See it and accept or decline here: ${link}`,
      idempotencyKey: `quote:${quoteId}:sent:${now.toISOString()}`,
      purpose: 'quote',
      now,
    });
    if (pricing.rules.followUpAfterDays !== null) {
      await deps.jobs.enqueue(
        quoteFollowUpJob,
        { tenantId: actor.tenantId, quoteId, sentAt: now.toISOString() },
        { tx, startAfter: new Date(now.getTime() + pricing.rules.followUpAfterDays * DAY) },
      );
    }
    await tx.insert(timelineEvents).values({
      id: newId(),
      tenantId: actor.tenantId,
      contactId: quote.contactId,
      leadId: quote.leadId,
      type: 'quote_sent',
      actorUserId: actor.userId,
      data: { number: String(quote.number) },
      createdAt: now,
    });
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'quote.sent',
      targetType: 'quote',
      targetId: quoteId,
      metadata: { version: quote.currentVersion, totalCents: row.totalCents },
    });
    const after = await detail(tx, actor.tenantId, quoteId, now);
    return {
      quote: after.quote,
      link,
      delivery: !sent ? 'no_channel' : sent.status === 'blocked' ? 'blocked' : 'queued',
      blockedReason: sent?.blockedReason ?? null,
    };
  });
}

/**
 * Reminds the customer once of a quote that is still waiting. Does nothing if the quote was
 * answered, changed, sent again or has run out since the reminder was planned.
 */
export async function runQuoteFollowUp(
  deps: QuoteDeps,
  job: { tenantId: string; quoteId: string; sentAt: string },
): Promise<'sent' | 'blocked' | 'skipped'> {
  const now = clock(deps);
  return withTenant(deps.db, job.tenantId, async (tx) => {
    await lockKey(tx, `quote:${job.quoteId}`);
    const [quote] = await tx
      .select()
      .from(quotes)
      .where(and(eq(quotes.tenantId, job.tenantId), eq(quotes.id, job.quoteId)))
      .limit(1);
    if (
      !quote ||
      quote.status !== 'sent' ||
      quote.sentAt?.toISOString() !== job.sentAt ||
      quote.validUntil === null ||
      quote.validUntil <= now
    ) {
      return 'skipped';
    }
    const tenant = await tenantSlug(tx, job.tenantId);
    // The link itself is not stored, so the reminder points back to the first message.
    const sent = await textCustomer(deps, tx, job.tenantId, quote.contactId, {
      body: `${tenant.name}: a reminder that your quote is waiting. Use the link we sent you, or reply here with any questions.`,
      idempotencyKey: `quote:${job.quoteId}:follow-up:${job.sentAt}`,
      purpose: 'quote',
      now,
    });
    if (!sent) return 'skipped';
    return sent.status === 'blocked' ? 'blocked' : 'sent';
  });
}

// ---- The customer's page ----

async function findByToken(
  deps: QuoteDeps,
  slug: string,
  token: string,
): Promise<{ tenantId: string; businessName: string; tokenHash: string }> {
  const tenant = await findPublicTenant(deps, slug);
  if (!tenant) throw notFound('Quote');
  return { tenantId: tenant.id, businessName: tenant.name, tokenHash: hashToken(token) };
}

async function publicView(
  tx: Tx,
  found: { tenantId: string; businessName: string; tokenHash: string },
  now: Date,
): Promise<{ quote: QuoteRow; view: PublicQuote }> {
  const [row] = await tx
    .select({ quote: quotes, version: quoteVersions, contactName: contacts.name })
    .from(quotes)
    .innerJoin(
      quoteVersions,
      and(
        eq(quoteVersions.tenantId, found.tenantId),
        eq(quoteVersions.quoteId, quotes.id),
        eq(quoteVersions.version, quotes.currentVersion),
      ),
    )
    .innerJoin(
      contacts,
      and(eq(contacts.tenantId, found.tenantId), eq(contacts.id, quotes.contactId)),
    )
    .where(and(eq(quotes.tenantId, found.tenantId), eq(quotes.tokenHash, found.tokenHash)))
    .limit(1);
  const status = row ? effectiveStatus(row.quote, now) : null;
  if (
    !row ||
    (status !== 'sent' && status !== 'accepted' && status !== 'rejected' && status !== 'expired')
  ) {
    throw notFound('Quote');
  }
  const currency =
    row.quote.currency ?? (await readProfileRow(tx, found.tenantId))?.currency ?? null;
  return {
    quote: row.quote,
    view: {
      businessName: found.businessName,
      number: row.quote.number,
      status,
      customerName: row.contactName,
      currency,
      lines: row.version.lines,
      notes: row.version.notes,
      subtotalCents: row.version.subtotalCents,
      taxCents: row.version.taxCents,
      totalCents: row.version.totalCents,
      validUntil: row.quote.validUntil?.toISOString() ?? null,
    },
  };
}

/** What a customer sees when they open their link. An unknown link is simply not found. */
export async function getPublicQuote(
  deps: QuoteDeps,
  slug: string,
  token: string,
): Promise<PublicQuote> {
  const found = await findByToken(deps, slug, token);
  return withTenant(deps.db, found.tenantId, async (tx) => {
    return (await publicView(tx, found, clock(deps))).view;
  });
}

/**
 * The customer accepts or declines. Only a quote that is out and still valid can be answered.
 * Giving the same answer again changes nothing; a different answer afterwards is refused.
 */
export async function decideQuote(
  deps: QuoteDeps,
  slug: string,
  token: string,
  input: { decision: 'accept' | 'reject'; reason: string | null },
): Promise<PublicQuote> {
  const found = await findByToken(deps, slug, token);
  const now = clock(deps);
  const wanted = input.decision === 'accept' ? 'accepted' : 'rejected';
  return withTenant(deps.db, found.tenantId, async (tx) => {
    const first = await publicView(tx, found, now);
    await lockKey(tx, `quote:${first.quote.id}`);
    const { quote, view } = await publicView(tx, found, now);
    if (view.status === wanted) return view;
    if (view.status === 'expired') {
      throw ruleViolation('This quote has run out. Please ask the business for a new one.');
    }
    if (view.status !== 'sent') throw conflict('This quote has already been answered');

    await tx
      .update(quotes)
      .set({
        status: wanted,
        decidedAt: now,
        declineReason: wanted === 'rejected' ? input.reason : null,
        updatedAt: now,
      })
      .where(and(eq(quotes.tenantId, found.tenantId), eq(quotes.id, quote.id)));
    if (wanted === 'accepted') {
      await tx
        .update(leads)
        .set({ status: 'won', updatedAt: now })
        .where(
          and(
            eq(leads.tenantId, found.tenantId),
            eq(leads.id, quote.leadId),
            inArray(leads.status, ['new', 'contacted', 'qualified', 'booked']),
          ),
        );
    }
    await tx.insert(timelineEvents).values({
      id: newId(),
      tenantId: found.tenantId,
      contactId: quote.contactId,
      leadId: quote.leadId,
      type: wanted === 'accepted' ? 'quote_accepted' : 'quote_rejected',
      actorUserId: null,
      data: { number: String(quote.number) },
      createdAt: now,
    });
    await recordOutboundEvent(tx, {
      tenantId: found.tenantId,
      type: wanted === 'accepted' ? 'quote.accepted' : 'quote.rejected',
      entityId: quote.id,
      data: {
        quoteId: quote.id,
        leadId: quote.leadId,
        number: quote.number,
        totalCents: view.totalCents,
        currency: view.currency,
      },
      now,
    });
    await recordAudit(tx, {
      tenantId: found.tenantId,
      actorUserId: null,
      action: wanted === 'accepted' ? 'quote.accepted' : 'quote.rejected',
      targetType: 'quote',
      targetId: quote.id,
      metadata: { version: quote.currentVersion, by: 'customer' },
    });
    return (await publicView(tx, found, now)).view;
  });
}
