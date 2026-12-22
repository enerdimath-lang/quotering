import { and, desc, eq, newId, schema, sql, withTenant, type Tx } from '@quotering/db';
import {
  AUDIENCE_EXCLUSIONS,
  BLOCK_REASON_LABELS,
  CAMPAIGN_GAP_DAYS,
  CAMPAIGN_OPT_OUT,
  costPerBooked,
  countryProfile,
  inQuietHours,
  localTimeIn,
  MAX_CAMPAIGN_RECIPIENTS,
  type AudienceExclusion,
  type AudiencePreview,
  type Campaign,
  type CampaignAudience,
  type CampaignRequest,
  type CampaignResults,
} from '@quotering/shared';
import { notFound, ruleViolation } from '../errors';
import { recordAudit } from '../identity/audit';
import { clock } from '../identity/context';
import { messagesThisMonth, readEntitlements } from '../identity/plans';
import type { TenantActor } from '../identity/tenants';
import { lockKey } from '../leads/intake';
import type { MessagingDeps } from '../messaging/numbers';
import { textCustomer } from '../scheduling/notify';
import { readProfileRow } from '../setup/profile';

const { campaignRecipients, campaigns, messages, users } = schema;

export type CampaignDeps = MessagingDeps;

const at = (instant: Date) => sql`${instant.toISOString()}::timestamptz`;

/** Contacts the audience describes, before any of the sending rules are applied. */
function matchingContacts(tenantId: string, audience: CampaignAudience, now: Date) {
  // A contact counts only if it is still its own record and came from a real lead.
  const real = sql`c.merged_into_id is null and exists (
      select 1 from leads l where l.tenant_id = c.tenant_id and l.contact_id = c.id and l.is_test = false)`;
  if (audience.kind === 'reactivation') {
    const before = new Date(now.getTime());
    before.setUTCMonth(before.getUTCMonth() - audience.monthsSinceVisit);
    return sql`
      select c.id from contacts c
       where c.tenant_id = ${tenantId} and ${real}
         and exists (select 1 from appointments a
                      where a.tenant_id = c.tenant_id and a.contact_id = c.id and a.status = 'completed')
         and not exists (select 1 from appointments a
                          where a.tenant_id = c.tenant_id and a.contact_id = c.id
                            and (a.status in ('scheduled', 'pending_approval')
                                 or (a.status = 'completed' and a.starts_at >= ${at(before)})))`;
  }
  if (audience.kind === 'seasonal') {
    return sql`
      select c.id from contacts c
       where c.tenant_id = ${tenantId} and ${real}
         and exists (select 1 from appointments a
                      where a.tenant_id = c.tenant_id and a.contact_id = c.id and a.status = 'completed'
                        ${audience.serviceId ? sql`and a.service_id = ${audience.serviceId}` : sql``})`;
  }
  const sentBefore = new Date(now.getTime() - audience.daysSinceSent * 24 * 3_600_000);
  return sql`
    select c.id from contacts c
     where c.tenant_id = ${tenantId} and ${real}
       and exists (select 1 from quotes q
                    where q.tenant_id = c.tenant_id and q.contact_id = c.id
                      and q.status = 'sent' and q.sent_at <= ${at(sentBefore)})
       and not exists (select 1 from quotes q
                        where q.tenant_id = c.tenant_id and q.contact_id = c.id
                          and q.status = 'accepted')`;
}

interface Candidate {
  id: string;
  exclusion: AudienceExclusion | null;
}

/**
 * Who the audience matches and, for each, the first sending rule that leaves them out: no phone
 * number, an opt-out, no recorded agreement to marketing, or a campaign message in the last 30
 * days. The send gate checks consent and opt-outs again when each message is created.
 */
async function candidates(
  tx: Tx,
  tenantId: string,
  audience: CampaignAudience,
  now: Date,
): Promise<Candidate[]> {
  const since = new Date(now.getTime() - CAMPAIGN_GAP_DAYS * 24 * 3_600_000);
  const result = await tx.execute(sql`
    with matched as (${matchingContacts(tenantId, audience, now)}),
    phones as (
      select distinct on (i.contact_id) i.contact_id, i.value
        from contact_identities i
       where i.tenant_id = ${tenantId} and i.kind = 'phone'
         and i.contact_id in (select id from matched)
       order by i.contact_id, i.created_at)
    select m.id,
           case
             when p.value is null then 'no_phone'
             when exists (select 1 from suppressions s
                           where s.tenant_id = ${tenantId} and s.channel = 'sms'
                             and s.address = p.value and s.lifted_at is null) then 'opted_out'
             when coalesce((select r.granted from consent_records r
                             where r.tenant_id = ${tenantId} and r.contact_id = m.id
                               and r.purpose = 'marketing'
                             order by r.created_at desc, r.id desc limit 1), false) = false
               then 'no_marketing_consent'
             when exists (select 1 from campaign_recipients cr
                           where cr.tenant_id = ${tenantId} and cr.contact_id = m.id
                             and cr.status = 'sent' and cr.created_at >= ${at(since)})
               then 'recently_contacted'
             else null
           end as exclusion
      from matched m
      left join phones p on p.contact_id = m.id
     order by m.id
     limit ${MAX_CAMPAIGN_RECIPIENTS * 5}`);
  return (result.rows as Array<{ id: string; exclusion: AudienceExclusion | null }>).map((row) => ({
    id: row.id,
    exclusion: row.exclusion,
  }));
}

export async function previewAudience(
  deps: CampaignDeps,
  actor: TenantActor,
  audience: CampaignAudience,
): Promise<AudiencePreview> {
  const now = clock(deps);
  const found = await withTenant(deps.db, actor.tenantId, (tx) =>
    candidates(tx, actor.tenantId, audience, now),
  );
  const excluded = Object.fromEntries(AUDIENCE_EXCLUSIONS.map((reason) => [reason, 0])) as Record<
    AudienceExclusion,
    number
  >;
  for (const candidate of found) if (candidate.exclusion) excluded[candidate.exclusion] += 1;
  return {
    matching: found.length,
    eligible: Math.min(
      found.filter((candidate) => candidate.exclusion === null).length,
      MAX_CAMPAIGN_RECIPIENTS,
    ),
    excluded,
  };
}

type CampaignRow = typeof campaigns.$inferSelect;
const toCampaign = (row: CampaignRow, createdByName: string | null): Campaign => ({
  id: row.id,
  name: row.name,
  kind: row.kind,
  audience: row.audience,
  message: row.message,
  costCents: row.costCents,
  status: row.status,
  createdAt: row.createdAt.toISOString(),
  sentAt: row.sentAt?.toISOString() ?? null,
  createdByName,
});

export async function listCampaigns(
  deps: CampaignDeps,
  actor: TenantActor,
): Promise<{ items: Campaign[] }> {
  const rows = await withTenant(deps.db, actor.tenantId, (tx) =>
    tx
      .select({ campaign: campaigns, createdByName: users.name })
      .from(campaigns)
      .leftJoin(users, eq(users.id, campaigns.createdByUserId))
      .where(eq(campaigns.tenantId, actor.tenantId))
      .orderBy(desc(campaigns.createdAt), desc(campaigns.id))
      .limit(100),
  );
  return { items: rows.map((row) => toCampaign(row.campaign, row.createdByName)) };
}

export async function createCampaign(
  deps: CampaignDeps,
  actor: TenantActor,
  input: CampaignRequest,
): Promise<Campaign> {
  const now = clock(deps);
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    const [row] = await tx
      .insert(campaigns)
      .values({
        id: newId(),
        tenantId: actor.tenantId,
        name: input.name,
        kind: input.audience.kind,
        audience: input.audience,
        message: input.message,
        costCents: input.costCents,
        createdByUserId: actor.userId,
        createdAt: now,
      })
      .returning();
    if (!row) throw new Error('The campaign was not stored');
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'campaign.created',
      targetType: 'campaign',
      targetId: row.id,
      metadata: { kind: row.kind },
    });
    const [author] = await tx
      .select({ name: users.name })
      .from(users)
      .where(eq(users.id, actor.userId));
    return toCampaign(row, author?.name ?? null);
  });
}

/**
 * Sends a draft campaign, once. Each eligible customer gets one text through the send gate, which
 * checks opt-outs, marketing consent, test mode and quiet hours again. Customers left out, and
 * messages the gate held back, are recorded with the reason. A campaign that the plan or test mode
 * would stop part-way is refused as a whole and stays a draft, so it can be sent properly later.
 */
export async function sendCampaign(
  deps: CampaignDeps,
  actor: TenantActor,
  campaignId: string,
): Promise<CampaignResults> {
  const now = clock(deps);
  await withTenant(deps.db, actor.tenantId, async (tx) => {
    await lockKey(tx, `campaign:${campaignId}`);
    // Two campaigns of one business are sent one after the other, so the 30-day rule holds.
    await lockKey(tx, `campaigns:${actor.tenantId}`);
    const [campaign] = await tx
      .select()
      .from(campaigns)
      .where(and(eq(campaigns.tenantId, actor.tenantId), eq(campaigns.id, campaignId)));
    if (!campaign) throw notFound('Campaign');
    if (campaign.status === 'sent') throw ruleViolation('This campaign was already sent');
    // During quiet hours every message would be held back, and the campaign used up on nobody.
    const profile = await readProfileRow(tx, actor.tenantId);
    const { quietHours } = countryProfile(profile?.country ?? null);
    if (profile?.timeZone && inQuietHours(localTimeIn(profile.timeZone, now).minutes, quietHours)) {
      throw ruleViolation(
        `Campaigns are not sent during quiet hours (${quietHours.start} to ${quietHours.end}, business time). Send it later.`,
      );
    }
    const eligible = (await candidates(tx, actor.tenantId, campaign.audience, now))
      .filter((candidate) => candidate.exclusion === null)
      .slice(0, MAX_CAMPAIGN_RECIPIENTS);
    if (eligible.length === 0)
      throw ruleViolation('Nobody in this audience can be sent a campaign');
    const { limits } = await readEntitlements(tx, actor.tenantId);
    if (limits.messagesPerMonth !== null) {
      const left = Math.max(
        0,
        limits.messagesPerMonth - (await messagesThisMonth(tx, actor.tenantId, now)),
      );
      if (left < eligible.length) {
        throw ruleViolation(
          `This campaign needs ${eligible.length} messages and your plan has ${left} left this month. Nothing was sent.`,
        );
      }
    }

    let accepted = 0;
    let heldBack: keyof typeof BLOCK_REASON_LABELS | null = null;
    const body = `${campaign.message} ${CAMPAIGN_OPT_OUT}`;
    for (const candidate of eligible) {
      const sent = await textCustomer(deps, tx, actor.tenantId, candidate.id, {
        body,
        idempotencyKey: `campaign:${campaignId}:${candidate.id}`,
        purpose: 'marketing',
        now,
      });
      const status = sent === null ? 'no_channel' : sent.status === 'blocked' ? 'blocked' : 'sent';
      if (sent?.blockedReason === 'test_mode') {
        throw ruleViolation(
          'The business is in test mode, so customers cannot be reached. Nothing was sent. Go live first.',
        );
      }
      if (status === 'sent') accepted += 1;
      else heldBack ??= sent?.blockedReason ?? null;
      await tx.insert(campaignRecipients).values({
        id: newId(),
        tenantId: actor.tenantId,
        campaignId,
        contactId: candidate.id,
        messageId: sent?.messageId ?? null,
        status,
        blockedReason: sent?.blockedReason ?? null,
        createdAt: now,
      });
    }
    if (accepted === 0) {
      throw ruleViolation(
        heldBack
          ? `Nothing was sent. Reason: ${BLOCK_REASON_LABELS[heldBack]}.`
          : 'Nothing was sent: no phone number of the business can send texts.',
      );
    }
    await tx
      .update(campaigns)
      .set({ status: 'sent', sentAt: now })
      .where(and(eq(campaigns.tenantId, actor.tenantId), eq(campaigns.id, campaignId)));
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'campaign.sent',
      targetType: 'campaign',
      targetId: campaignId,
      metadata: { recipients: eligible.length },
    });
  });
  return getCampaignResults(deps, actor, campaignId);
}

/**
 * What a campaign led to. Replies within 14 days, visits booked within 30 days and payments
 * within 60 days of sending are counted for its recipients; that is attribution by timing, not
 * proof that the campaign caused them.
 */
export async function getCampaignResults(
  deps: CampaignDeps,
  actor: TenantActor,
  campaignId: string,
): Promise<CampaignResults> {
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    const [row] = await tx
      .select({ campaign: campaigns, createdByName: users.name })
      .from(campaigns)
      .leftJoin(users, eq(users.id, campaigns.createdByUserId))
      .where(and(eq(campaigns.tenantId, actor.tenantId), eq(campaigns.id, campaignId)));
    if (!row) throw notFound('Campaign');
    const sentAt = row.campaign.sentAt;
    const statuses = await tx
      .select({
        // A message can still be held back between being queued and being sent.
        status: sql<string>`case when ${messages.status} = 'blocked' then 'blocked' else ${campaignRecipients.status} end`,
        reason: sql<
          string | null
        >`coalesce(${messages.blockedReason}, ${campaignRecipients.blockedReason})`,
      })
      .from(campaignRecipients)
      .leftJoin(
        messages,
        and(eq(messages.tenantId, actor.tenantId), eq(messages.id, campaignRecipients.messageId)),
      )
      .where(
        and(
          eq(campaignRecipients.tenantId, actor.tenantId),
          eq(campaignRecipients.campaignId, campaignId),
        ),
      );
    const blocked: Record<string, number> = {};
    for (const item of statuses) {
      if (item.status === 'sent') continue;
      const reason = item.status === 'no_channel' ? 'no_channel' : (item.reason ?? 'blocked');
      blocked[reason] = (blocked[reason] ?? 0) + 1;
    }
    let replied = 0;
    let booked = 0;
    let paidCents: number | null = null;
    if (sentAt) {
      const days = (n: number) => at(new Date(sentAt.getTime() + n * 24 * 3_600_000));
      const result = await tx.execute(sql`
        select
          count(*) filter (where exists (
            select 1 from messages m join conversations v
              on v.tenant_id = m.tenant_id and v.id = m.conversation_id
             where m.tenant_id = r.tenant_id and v.contact_id = r.contact_id
               and m.direction = 'inbound' and m.created_at > ${at(sentAt)} and m.created_at <= ${days(14)}))::int as replied,
          count(*) filter (where exists (
            select 1 from appointments a
             where a.tenant_id = r.tenant_id and a.contact_id = r.contact_id
               and a.status in ('scheduled', 'completed', 'no_show')
               and a.created_at > ${at(sentAt)} and a.created_at <= ${days(30)}))::int as booked,
          (select coalesce(sum(p.amount_cents), 0) from payments p
            where p.tenant_id = ${actor.tenantId} and p.status = 'paid'
              and p.paid_at > ${at(sentAt)} and p.paid_at <= ${days(60)}
              and p.contact_id in (select contact_id from campaign_recipients
                                    where tenant_id = ${actor.tenantId} and campaign_id = ${campaignId}
                                      and status = 'sent'))::bigint as paid,
          exists (select 1 from payment_connections pc where pc.tenant_id = ${actor.tenantId}) as payments_on
        from campaign_recipients r
        where r.tenant_id = ${actor.tenantId} and r.campaign_id = ${campaignId} and r.status = 'sent'`);
      const [counts] = result.rows as Array<{
        replied: number;
        booked: number;
        paid: string | number;
        payments_on: boolean;
      }>;
      replied = counts?.replied ?? 0;
      booked = counts?.booked ?? 0;
      paidCents = counts?.payments_on ? Number(counts.paid) : null;
    }
    return {
      campaign: toCampaign(row.campaign, row.createdByName),
      recipients: statuses.length,
      sent: statuses.filter((item) => item.status === 'sent').length,
      blocked,
      replied,
      booked,
      paidCents,
      costPerBookedCents: costPerBooked(row.campaign.costCents, booked),
    };
  });
}
