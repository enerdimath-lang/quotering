import { and, asc, eq, gte, inArray, newId, schema, sql, withTenant, type Tx } from '@quotering/db';
import { detectSafetyPhrase, EMPTY_UTM, MIN_FORM_FILL_MS } from '@quotering/shared';
import { notFound, ruleViolation } from '../errors';
import { clock } from '../identity/context';
import { generateToken, hashToken } from '../identity/tokens';
import { aiTurnJob } from '../jobRegistry';
import { consentWording, createLeadIn, findPublicTenant, lockKey } from '../leads/intake';
import { preview } from '../messaging/messages';
import type { MessagingDeps } from '../messaging/numbers';
import { parseAiSettings, parseEmergencySettings, readProfileRow } from '../setup/profile';

const { conversations, messages, timelineEvents } = schema;

/** A visitor may write this many messages in an hour before being asked to wait. */
export const CHAT_MESSAGES_PER_HOUR = 30;

export interface ChatState {
  messages: Array<{ id: string; from: 'you' | 'business'; body: string; createdAt: string }>;
  open: boolean;
}

async function readState(tx: Tx, tenantId: string, conversationId: string): Promise<ChatState> {
  const [conversation] = await tx
    .select({ status: conversations.status })
    .from(conversations)
    .where(and(eq(conversations.tenantId, tenantId), eq(conversations.id, conversationId)))
    .limit(1);
  const rows = await tx
    .select({
      id: messages.id,
      direction: messages.direction,
      body: messages.body,
      createdAt: messages.createdAt,
    })
    .from(messages)
    .where(
      and(
        eq(messages.tenantId, tenantId),
        eq(messages.conversationId, conversationId),
        inArray(messages.status, ['received', 'sent', 'delivered']),
      ),
    )
    .orderBy(asc(messages.createdAt), asc(messages.id));
  return {
    // Only the words and the side they came from. Nothing about who in the team wrote them.
    messages: rows.map((row) => ({
      id: row.id,
      from: row.direction === 'inbound' ? ('you' as const) : ('business' as const),
      body: row.body,
      createdAt: row.createdAt.toISOString(),
    })),
    open: conversation?.status === 'open',
  };
}

/** Stores a visitor's message and lets the assistant answer it when it is switched on. */
async function receive(
  deps: MessagingDeps,
  tx: Tx,
  tenantId: string,
  conversation: { id: string; contactId: string; leadId: string | null; aiMode: string },
  input: { body: string; idempotencyKey: string },
  now: Date,
): Promise<void> {
  const inserted = await tx
    .insert(messages)
    .values({
      id: newId(),
      tenantId,
      conversationId: conversation.id,
      direction: 'inbound',
      author: 'customer',
      body: input.body,
      status: 'received',
      provider: 'web_chat',
      idempotencyKey: input.idempotencyKey,
      createdAt: now,
    })
    .onConflictDoNothing()
    .returning({ id: messages.id });
  const messageId = inserted[0]?.id;
  // The same message sent twice is stored once.
  if (!messageId) return;

  await tx
    .update(conversations)
    .set({
      lastMessageAt: now,
      lastMessagePreview: preview(input.body),
      unreadCount: sql`${conversations.unreadCount} + 1`,
    })
    .where(and(eq(conversations.tenantId, tenantId), eq(conversations.id, conversation.id)));
  await tx.insert(timelineEvents).values({
    id: newId(),
    tenantId,
    contactId: conversation.contactId,
    leadId: conversation.leadId,
    type: 'message_received',
    actorUserId: null,
    data: { body: input.body, channel: 'web_chat' },
    createdAt: now,
  });
  const profile = await readProfileRow(tx, tenantId);
  const { keywords } = parseEmergencySettings(profile?.emergencySettings);
  // Danger is acted on whoever is answering, also with the assistant switched off.
  const answers = conversation.aiMode === 'active' && parseAiSettings(profile?.aiSettings).enabled;
  if (!answers && !detectSafetyPhrase(input.body, keywords)) return;
  await deps.jobs.enqueue(
    aiTurnJob,
    { tenantId, conversationId: conversation.id, messageId },
    { tx },
  );
}

export interface ChatStart {
  name: string;
  phone: string | null;
  email: string | null;
  message: string;
  idempotencyKey: string;
  companyWebsite?: string | undefined;
  elapsedMs?: number | undefined;
}

/**
 * Starts a chat from the business's public page: a contact and a lead, as for the request form,
 * plus a conversation the visitor continues with a token only their browser holds.
 *
 * A start that looks automated gets an answer of the same shape and nothing is stored.
 */
export async function startChat(
  deps: MessagingDeps,
  slug: string,
  input: ChatStart,
): Promise<ChatState & { token: string; stored: boolean }> {
  const tenant = await findPublicTenant(deps, slug);
  if (!tenant) throw notFound('Page');
  const token = generateToken();
  const automated =
    (input.companyWebsite ?? '').trim() !== '' ||
    (input.elapsedMs !== undefined && input.elapsedMs < MIN_FORM_FILL_MS);
  if (automated) return { token, messages: [], open: true, stored: false };

  const now = clock(deps);
  return withTenant(deps.db, tenant.id, async (tx) => {
    const lead = await createLeadIn(
      tx,
      tenant.id,
      {
        name: input.name,
        phone: input.phone,
        email: input.email,
        postalCode: null,
        source: 'chat',
        serviceId: null,
        message: input.message,
        referredBy: null,
        utm: EMPTY_UTM,
        referrer: null,
        landingPage: null,
        idempotencyKey: `chat:${input.idempotencyKey}`,
        consent: {
          contact: true,
          marketing: null,
          source: 'web_chat',
          wording: consentWording(tenant.name),
        },
        actorUserId: null,
      },
      now,
    );

    if (!lead.created) {
      // The same start arrived again, for example after a lost answer. The chat it created
      // continues under a fresh token; the earlier one stops working.
      const [existing] = await tx
        .select({ id: conversations.id })
        .from(conversations)
        .where(
          and(
            eq(conversations.tenantId, tenant.id),
            eq(conversations.channel, 'web_chat'),
            eq(conversations.leadId, lead.leadId),
          ),
        )
        .limit(1);
      if (existing) {
        await tx
          .update(conversations)
          .set({ address: hashToken(token) })
          .where(and(eq(conversations.tenantId, tenant.id), eq(conversations.id, existing.id)));
        return { token, ...(await readState(tx, tenant.id, existing.id)), stored: true };
      }
    }

    const conversationId = newId();
    await tx.insert(conversations).values({
      id: conversationId,
      tenantId: tenant.id,
      phoneNumberId: null,
      contactId: lead.contactId,
      channel: 'web_chat',
      address: hashToken(token),
      leadId: lead.leadId,
      createdAt: now,
    });
    await receive(
      deps,
      tx,
      tenant.id,
      { id: conversationId, contactId: lead.contactId, leadId: lead.leadId, aiMode: 'active' },
      { body: input.message, idempotencyKey: `chat-start:${conversationId}` },
      now,
    );
    return { token, ...(await readState(tx, tenant.id, conversationId)), stored: true };
  });
}

async function findChat(tx: Tx, tenantId: string, token: string) {
  const [conversation] = await tx
    .select()
    .from(conversations)
    .where(
      and(
        eq(conversations.tenantId, tenantId),
        eq(conversations.channel, 'web_chat'),
        eq(conversations.address, hashToken(token)),
      ),
    )
    .limit(1);
  // An unknown token and an unknown business look the same from outside.
  if (!conversation) throw notFound('Chat');
  return conversation;
}

export async function getChat(
  deps: MessagingDeps,
  slug: string,
  token: string,
): Promise<ChatState> {
  const tenant = await findPublicTenant(deps, slug);
  if (!tenant) throw notFound('Chat');
  return withTenant(deps.db, tenant.id, async (tx) =>
    readState(tx, tenant.id, (await findChat(tx, tenant.id, token)).id),
  );
}

export async function postChatMessage(
  deps: MessagingDeps,
  slug: string,
  token: string,
  input: { body: string; clientMessageId: string },
): Promise<ChatState> {
  const tenant = await findPublicTenant(deps, slug);
  if (!tenant) throw notFound('Chat');
  const now = clock(deps);
  return withTenant(deps.db, tenant.id, async (tx) => {
    const conversation = await findChat(tx, tenant.id, token);
    await lockKey(tx, `conversation:${conversation.id}`);
    if (conversation.status !== 'open') throw ruleViolation('This chat has ended');
    const [recent] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(messages)
      .where(
        and(
          eq(messages.tenantId, tenant.id),
          eq(messages.conversationId, conversation.id),
          eq(messages.direction, 'inbound'),
          gte(messages.createdAt, new Date(now.getTime() - 3_600_000)),
        ),
      );
    if ((recent?.count ?? 0) >= CHAT_MESSAGES_PER_HOUR) {
      throw ruleViolation('Too many messages. Please wait a little before writing again.');
    }
    await receive(
      deps,
      tx,
      tenant.id,
      conversation,
      { body: input.body, idempotencyKey: `chat:${conversation.id}:${input.clientMessageId}` },
      now,
    );
    return readState(tx, tenant.id, conversation.id);
  });
}
