import { and, eq, newId, schema, type Tx } from '@quotering/db';
import type { BlockReason, MessageAuthor, MessagePurpose, MessageStatus } from '@quotering/shared';
import { preview, queueMessage } from '../messaging/messages';
import type { MessagingDeps } from '../messaging/numbers';

const { conversations, messages, phoneNumbers } = schema;

export type ConversationRow = typeof conversations.$inferSelect;

export interface OutboundInput {
  body: string;
  purpose: MessagePurpose;
  author: Exclude<MessageAuthor, 'customer'>;
  authorMembershipId?: string | null;
  /** One message per key. */
  idempotencyKey: string;
  /** When the event that caused the message happened. */
  triggeredAt: Date;
}

export interface OutboundResult {
  messageId: string;
  status: MessageStatus;
  blockedReason: BlockReason | null;
}

/**
 * Sends a message in a conversation, on whatever channel it runs on, in the caller's transaction.
 *
 * A phone channel goes through the send gate and the provider queue. Website chat has neither:
 * the customer is in the conversation and reads the message from it, so it is stored as sent.
 */
export async function sendInConversation(
  deps: MessagingDeps,
  tx: Tx,
  tenantId: string,
  conversation: ConversationRow,
  input: OutboundInput,
  now: Date,
): Promise<OutboundResult> {
  if (conversation.channel !== 'web_chat') {
    const [number] = conversation.phoneNumberId
      ? await tx
          .select()
          .from(phoneNumbers)
          .where(
            and(
              eq(phoneNumbers.tenantId, tenantId),
              eq(phoneNumbers.id, conversation.phoneNumberId),
            ),
          )
          .limit(1)
      : [];
    if (!number) throw new Error('Conversation has no business number');
    return queueMessage(
      deps,
      tx,
      tenantId,
      {
        conversationId: conversation.id,
        contactId: conversation.contactId,
        channel: conversation.channel,
        to: conversation.address,
        number,
        body: input.body,
        purpose: input.purpose,
        idempotencyKey: input.idempotencyKey,
        triggeredAt: input.triggeredAt,
        author: input.author,
        authorMembershipId: input.authorMembershipId ?? null,
      },
      now,
    );
  }

  const [existing] = await tx
    .select({ id: messages.id, status: messages.status })
    .from(messages)
    .where(and(eq(messages.tenantId, tenantId), eq(messages.idempotencyKey, input.idempotencyKey)))
    .limit(1);
  if (existing) return { messageId: existing.id, status: existing.status, blockedReason: null };

  const messageId = newId();
  await tx.insert(messages).values({
    id: messageId,
    tenantId,
    conversationId: conversation.id,
    direction: 'outbound',
    author: input.author,
    authorMembershipId: input.authorMembershipId ?? null,
    body: input.body,
    purpose: input.purpose,
    status: 'sent',
    provider: 'web_chat',
    idempotencyKey: input.idempotencyKey,
    triggeredAt: input.triggeredAt,
    sendLatencyMs: Math.max(0, now.getTime() - input.triggeredAt.getTime()),
    createdAt: now,
    sentAt: now,
  });
  await tx
    .update(conversations)
    .set({ lastMessageAt: now, lastMessagePreview: preview(input.body) })
    .where(and(eq(conversations.tenantId, tenantId), eq(conversations.id, conversation.id)));
  return { messageId, status: 'sent', blockedReason: null };
}
