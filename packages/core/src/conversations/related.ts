import { and, desc, eq, schema, withTenant } from '@quotering/db';
import type { ConversationDetail, LeadRelated } from '@quotering/shared';
import { notFound, ruleViolation } from '../errors';
import { clock } from '../identity/context';
import type { TenantActor } from '../identity/tenants';
import type { MessagingDeps } from '../messaging/numbers';
import { openTextConversation } from '../scheduling/notify';
import { sendStaffMessage } from './inbox';

const {
  appointments,
  calls,
  consentRecords,
  conversations,
  leads,
  messages,
  quoteVersions,
  quotes,
  services,
} = schema;

const RELATED_LIMIT = 20;

/**
 * The customer's quotes, visits and conversations, for the lead page. Everything of the customer is
 * listed, not only what belongs to this request. Every role that may read leads may read these.
 */
export async function getLeadRelated(
  deps: MessagingDeps,
  actor: TenantActor,
  leadId: string,
): Promise<LeadRelated> {
  const { tenantId } = actor;
  return withTenant(deps.db, tenantId, async (tx) => {
    const [lead] = await tx
      .select({ contactId: leads.contactId })
      .from(leads)
      .where(and(eq(leads.tenantId, tenantId), eq(leads.id, leadId)));
    if (!lead) throw notFound('Lead');
    const quoteRows = await tx
      .select({ quote: quotes, totalCents: quoteVersions.totalCents })
      .from(quotes)
      .innerJoin(
        quoteVersions,
        and(
          eq(quoteVersions.tenantId, tenantId),
          eq(quoteVersions.quoteId, quotes.id),
          eq(quoteVersions.version, quotes.currentVersion),
        ),
      )
      .where(and(eq(quotes.tenantId, tenantId), eq(quotes.contactId, lead.contactId)))
      .orderBy(desc(quotes.createdAt))
      .limit(RELATED_LIMIT);
    const visitRows = await tx
      .select({ visit: appointments, serviceName: services.name })
      .from(appointments)
      .leftJoin(
        services,
        and(eq(services.tenantId, tenantId), eq(services.id, appointments.serviceId)),
      )
      .where(and(eq(appointments.tenantId, tenantId), eq(appointments.contactId, lead.contactId)))
      .orderBy(desc(appointments.startsAt))
      .limit(RELATED_LIMIT);
    const conversationRows = await tx
      .select()
      .from(conversations)
      .where(and(eq(conversations.tenantId, tenantId), eq(conversations.contactId, lead.contactId)))
      .orderBy(desc(conversations.createdAt))
      .limit(RELATED_LIMIT);
    const now = clock(deps);
    return {
      quotes: quoteRows.map(({ quote, totalCents }) => ({
        id: quote.id,
        number: quote.number,
        status:
          quote.status === 'sent' && quote.validUntil !== null && quote.validUntil <= now
            ? ('expired' as const)
            : quote.status,
        totalCents,
        currency: quote.currency,
      })),
      visits: visitRows.map(({ visit, serviceName }) => ({
        id: visit.id,
        serviceName,
        startsAt: visit.startsAt.toISOString(),
        timeZone: visit.timeZone,
        status: visit.status,
      })),
      conversations: conversationRows.map((row) => ({
        id: row.id,
        channel: row.channel,
        status: row.status,
        unreadCount: row.unreadCount,
        lastMessageAt: row.lastMessageAt?.toISOString() ?? null,
      })),
    };
  });
}

/**
 * A team member texts a customer from the lead page, starting a conversation when there is none.
 * Starting one needs a reason the customer would expect it: they agreed to be contacted, or they
 * called or wrote first. A recorded "no" always stops it.
 */
export async function textLead(
  deps: MessagingDeps,
  actor: TenantActor,
  leadId: string,
  body: string,
): Promise<ConversationDetail> {
  const { tenantId } = actor;
  const conversationId = await withTenant(deps.db, tenantId, async (tx) => {
    const [lead] = await tx
      .select({ id: leads.id, contactId: leads.contactId })
      .from(leads)
      .where(and(eq(leads.tenantId, tenantId), eq(leads.id, leadId)));
    if (!lead) throw notFound('Lead');

    const [answer] = await tx
      .select({ granted: consentRecords.granted })
      .from(consentRecords)
      .where(
        and(
          eq(consentRecords.tenantId, tenantId),
          eq(consentRecords.contactId, lead.contactId),
          eq(consentRecords.purpose, 'contact'),
        ),
      )
      .orderBy(desc(consentRecords.createdAt), desc(consentRecords.id))
      .limit(1);
    if (answer?.granted === false) {
      throw ruleViolation('This customer asked not to be messaged');
    }
    if (!answer) {
      const [call] = await tx
        .select({ id: calls.id })
        .from(calls)
        .where(and(eq(calls.tenantId, tenantId), eq(calls.contactId, lead.contactId)))
        .limit(1);
      const [wrote] = call
        ? [call]
        : await tx
            .select({ id: messages.id })
            .from(messages)
            .innerJoin(
              conversations,
              and(
                eq(conversations.tenantId, tenantId),
                eq(conversations.id, messages.conversationId),
              ),
            )
            .where(
              and(
                eq(messages.tenantId, tenantId),
                eq(messages.direction, 'inbound'),
                eq(conversations.contactId, lead.contactId),
              ),
            )
            .limit(1);
      if (!wrote) {
        throw ruleViolation(
          'Record that the customer agreed to be contacted first. They have not called or written to you.',
        );
      }
    }

    const opened = await openTextConversation(tx, tenantId, lead.contactId, clock(deps));
    if (!opened) {
      throw ruleViolation(
        'Texting needs a customer phone number and a business number with texts on',
      );
    }
    const [conversation] = await tx
      .select({ leadId: conversations.leadId })
      .from(conversations)
      .where(
        and(eq(conversations.tenantId, tenantId), eq(conversations.id, opened.conversationId)),
      );
    await tx
      .update(conversations)
      .set({ status: 'open', leadId: conversation?.leadId ?? lead.id })
      .where(
        and(eq(conversations.tenantId, tenantId), eq(conversations.id, opened.conversationId)),
      );
    return opened.conversationId;
  });
  return sendStaffMessage(deps, actor, conversationId, body);
}
