import { and, asc, eq, schema, sql, type Tx } from '@quotering/db';
import type { BlockReason, MessagePurpose, MessageStatus } from '@quotering/shared';
import { findOrCreateConversation, queueMessage } from '../messaging/messages';
import type { MessagingDeps } from '../messaging/numbers';

const { contactIdentities, phoneNumbers } = schema;

/** The text conversation with a customer, started when needed. Null when texting is impossible. */
export async function openTextConversation(
  tx: Tx,
  tenantId: string,
  contactId: string,
  now: Date,
): Promise<{
  conversationId: string;
  phone: string;
  number: typeof phoneNumbers.$inferSelect;
} | null> {
  const [phone] = await tx
    .select({ value: contactIdentities.value })
    .from(contactIdentities)
    .where(
      and(
        eq(contactIdentities.tenantId, tenantId),
        eq(contactIdentities.contactId, contactId),
        eq(contactIdentities.kind, 'phone'),
      ),
    )
    .orderBy(asc(contactIdentities.createdAt))
    .limit(1);
  const [number] = await tx
    .select()
    .from(phoneNumbers)
    .where(and(eq(phoneNumbers.tenantId, tenantId), eq(phoneNumbers.smsEnabled, true)))
    // One that waits for approval only when there is no other: the reason is then stored.
    .orderBy(sql`${phoneNumbers.approvedAt} is null`, asc(phoneNumbers.createdAt))
    .limit(1);
  if (!phone || !number) return null;
  const conversationId = await findOrCreateConversation(
    tx,
    tenantId,
    { phoneNumberId: number.id, contactId, channel: 'sms', address: phone.value },
    now,
  );
  return { conversationId, phone: phone.value, number };
}

/**
 * Texts a customer about their appointment, quote or photos, in the caller's transaction.
 *
 * The message goes through the send gate like every other: an opted-out customer, a customer who
 * has not agreed to be contacted, or a business that is not live gets nothing, and the reason is
 * stored on the message. Returns null when there is no way to text this customer at all.
 */
export async function textCustomer(
  deps: MessagingDeps,
  tx: Tx,
  tenantId: string,
  contactId: string,
  message: {
    body: string;
    idempotencyKey: string;
    now: Date;
    purpose?: MessagePurpose;
    retryBlocked?: boolean;
  },
): Promise<{ messageId: string; status: MessageStatus; blockedReason: BlockReason | null } | null> {
  const opened = await openTextConversation(tx, tenantId, contactId, message.now);
  if (!opened) return null;
  const { conversationId, phone, number } = opened;
  const queued = await queueMessage(
    deps,
    tx,
    tenantId,
    {
      conversationId,
      contactId,
      channel: 'sms',
      to: phone,
      number,
      body: message.body,
      purpose: message.purpose ?? 'appointment_reminder',
      idempotencyKey: message.idempotencyKey,
      retryBlocked: message.retryBlocked ?? false,
      triggeredAt: message.now,
      author: 'system',
    },
    message.now,
  );
  return {
    messageId: queued.messageId,
    status: queued.status,
    blockedReason: queued.blockedReason,
  };
}
