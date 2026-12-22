import { and, desc, eq, gte, isNull, newId, schema, withTenant } from '@quotering/db';
import {
  REVIEW_REQUEST_GAP_DAYS,
  reviewSettingsSchema,
  type ReviewRequest,
  type ReviewSettings,
} from '@quotering/shared';
import { notFound, ruleViolation } from '../errors';
import { recordAudit } from '../identity/audit';
import { clock } from '../identity/context';
import type { TenantActor } from '../identity/tenants';
import { generateToken, hashToken } from '../identity/tokens';
import { reviewRequestJob } from '../jobRegistry';
import { findPublicTenant, lockKey } from '../leads/intake';
import { quietHoursEnd } from '../messaging/messages';
import type { MessagingDeps } from '../messaging/numbers';
import { textCustomer } from '../scheduling/notify';
import { readProfileRow } from '../setup/profile';

const { appointments, businessProfiles, contacts, leads, reviewRequests, tenants } = schema;

export interface ReviewDeps extends MessagingDeps {
  webOrigin: string;
}

const DAY = 24 * 3_600_000;

export function parseReviewSettings(stored: unknown): ReviewSettings {
  const parsed = reviewSettingsSchema.safeParse(stored ?? {});
  return parsed.success ? parsed.data : reviewSettingsSchema.parse({});
}

export async function getReviewSettings(
  deps: ReviewDeps,
  actor: TenantActor,
): Promise<ReviewSettings> {
  return withTenant(deps.db, actor.tenantId, async (tx) =>
    parseReviewSettings((await readProfileRow(tx, actor.tenantId))?.reviewSettings),
  );
}

export async function saveReviewSettings(
  deps: ReviewDeps,
  actor: TenantActor,
  input: ReviewSettings,
): Promise<ReviewSettings> {
  if (input.enabled && !input.reviewUrl) {
    throw ruleViolation('Add the address where customers leave a review first');
  }
  await withTenant(deps.db, actor.tenantId, async (tx) => {
    await tx
      .insert(businessProfiles)
      .values({ tenantId: actor.tenantId, reviewSettings: input })
      .onConflictDoUpdate({ target: businessProfiles.tenantId, set: { reviewSettings: input } });
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'reviews.settings_changed',
      targetType: 'tenant',
      targetId: actor.tenantId,
      metadata: { enabled: input.enabled, delayHours: input.delayHours },
    });
  });
  return input;
}

export const feedbackLink = (webOrigin: string, slug: string, token: string) =>
  `${webOrigin}/f/${slug}/${token}`;

export type ReviewOutcome = 'sent' | 'blocked' | 'no_channel' | 'skipped' | 'deferred';

/**
 * Asks a customer for a review after a completed visit. Every customer whose visit was completed
 * is asked, whatever they think of the work: nothing about their feedback, rating or conversation
 * is read here. The same customer is asked at most once in 90 days, and only when the business
 * has switched review requests on.
 */
export async function sendReviewRequest(
  deps: ReviewDeps,
  job: { tenantId: string; appointmentId: string },
): Promise<ReviewOutcome> {
  const { tenantId, appointmentId } = job;
  const now = clock(deps);
  return withTenant(deps.db, tenantId, async (tx) => {
    await lockKey(tx, `review:${appointmentId}`);
    const [visit] = await tx
      .select({ appointment: appointments, isTest: leads.isTest })
      .from(appointments)
      .leftJoin(leads, and(eq(leads.tenantId, tenantId), eq(leads.id, appointments.leadId)))
      .where(and(eq(appointments.tenantId, tenantId), eq(appointments.id, appointmentId)));
    if (!visit || visit.appointment.status !== 'completed' || visit.isTest === true)
      return 'skipped';
    const profile = await readProfileRow(tx, tenantId);
    const settings = parseReviewSettings(profile?.reviewSettings);
    if (!settings.enabled || !settings.reviewUrl) return 'skipped';

    const contactId = visit.appointment.contactId;
    // The 90-day rule is per customer: two of their visits completed together send one request.
    await lockKey(tx, `review-contact:${tenantId}:${contactId}`);
    const [already] = await tx
      .select({ id: reviewRequests.id })
      .from(reviewRequests)
      .where(
        and(eq(reviewRequests.tenantId, tenantId), eq(reviewRequests.appointmentId, appointmentId)),
      );
    if (already) return 'skipped';
    const [recent] = await tx
      .select({ id: reviewRequests.id })
      .from(reviewRequests)
      .where(
        and(
          eq(reviewRequests.tenantId, tenantId),
          eq(reviewRequests.contactId, contactId),
          eq(reviewRequests.status, 'sent'),
          gte(reviewRequests.createdAt, new Date(now.getTime() - REVIEW_REQUEST_GAP_DAYS * DAY)),
        ),
      )
      .limit(1);
    if (recent) return 'skipped';

    // Nobody is asked for a review at night: the request waits for the morning.
    const allowedFrom = await quietHoursEnd(tx, tenantId, now);
    if (allowedFrom > now) {
      await deps.jobs.enqueue(
        reviewRequestJob,
        { tenantId, appointmentId },
        { tx, startAfter: allowedFrom },
      );
      return 'deferred';
    }

    const [tenant] = await tx
      .select({ name: tenants.name, slug: tenants.slug })
      .from(tenants)
      .where(eq(tenants.id, tenantId));
    const token = generateToken();
    const sent = await textCustomer(deps, tx, tenantId, contactId, {
      body: `${tenant?.name ?? 'Thank you'}: thank you for having us. A short review helps others find us: ${settings.reviewUrl} You can also tell us how it went: ${feedbackLink(deps.webOrigin, tenant?.slug ?? '', token)}`,
      idempotencyKey: `review:${appointmentId}`,
      purpose: 'review_request',
      now,
    });
    const status = sent === null ? 'no_channel' : sent.status === 'blocked' ? 'blocked' : 'sent';
    await tx.insert(reviewRequests).values({
      id: newId(),
      tenantId,
      contactId,
      appointmentId,
      tokenHash: hashToken(token),
      status,
      blockedReason: sent?.blockedReason ?? null,
      createdAt: now,
    });
    return status;
  });
}

export async function listReviewRequests(
  deps: ReviewDeps,
  actor: TenantActor,
): Promise<{ items: ReviewRequest[] }> {
  const rows = await withTenant(deps.db, actor.tenantId, (tx) =>
    tx
      .select({ request: reviewRequests, contactName: contacts.name })
      .from(reviewRequests)
      .innerJoin(
        contacts,
        and(eq(contacts.tenantId, actor.tenantId), eq(contacts.id, reviewRequests.contactId)),
      )
      .where(eq(reviewRequests.tenantId, actor.tenantId))
      .orderBy(desc(reviewRequests.createdAt), desc(reviewRequests.id))
      .limit(200),
  );
  return {
    items: rows.map(({ request, contactName }) => ({
      id: request.id,
      contactName,
      appointmentId: request.appointmentId,
      status: request.status,
      blockedReason: request.blockedReason,
      rating: request.rating,
      comment: request.comment,
      createdAt: request.createdAt.toISOString(),
      answeredAt: request.answeredAt?.toISOString() ?? null,
    })),
  };
}

// ---- The customer's feedback page ----

async function findRequest(deps: ReviewDeps, slug: string, token: string) {
  const tenant = await findPublicTenant(deps, slug);
  if (!tenant) throw notFound('Page');
  return withTenant(deps.db, tenant.id, async (tx) => {
    const [request] = await tx
      .select()
      .from(reviewRequests)
      .where(
        and(eq(reviewRequests.tenantId, tenant.id), eq(reviewRequests.tokenHash, hashToken(token))),
      );
    if (!request || request.status !== 'sent') throw notFound('Page');
    const settings = parseReviewSettings((await readProfileRow(tx, tenant.id))?.reviewSettings);
    return { tenant, request, reviewUrl: settings.reviewUrl };
  });
}

/** The page behind the link. The review link is on it for everyone, whatever they answer. */
export async function getFeedbackPage(deps: ReviewDeps, slug: string, token: string) {
  const { tenant, request, reviewUrl } = await findRequest(deps, slug, token);
  return { businessName: tenant.name, reviewUrl, answered: request.answeredAt !== null };
}

/** Records the customer's rating and comment, once. It changes nothing about reviews. */
export async function submitFeedback(
  deps: ReviewDeps,
  slug: string,
  token: string,
  input: { rating: number; comment: string | null },
) {
  const { tenant, request, reviewUrl } = await findRequest(deps, slug, token);
  const now = clock(deps);
  const updated = await withTenant(deps.db, tenant.id, (tx) =>
    tx
      .update(reviewRequests)
      .set({ rating: input.rating, comment: input.comment, answeredAt: now })
      .where(
        and(
          eq(reviewRequests.tenantId, tenant.id),
          eq(reviewRequests.id, request.id),
          isNull(reviewRequests.answeredAt),
        ),
      )
      .returning({ id: reviewRequests.id }),
  );
  if (updated.length === 0) throw ruleViolation('Thank you, your answer was already recorded');
  return { businessName: tenant.name, reviewUrl, answered: true };
}
