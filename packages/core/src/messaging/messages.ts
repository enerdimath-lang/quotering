import {
  and,
  desc,
  eq,
  exists,
  gt,
  gte,
  inArray,
  isNull,
  newId,
  or,
  schema,
  sql,
  withTenant,
  type Tx,
} from '@quotering/db';
import {
  countryProfile,
  detectSafetyPhrase,
  inQuietHours,
  keywordIntent,
  minutesUntilQuietEnds,
  localTimeIn,
  OPEN_LEAD_STATUSES,
  EMPTY_UTM,
  type BlockReason,
  type Channel,
  type MessageAuthor,
  type MessagePurpose,
  type MessageStatus,
} from '@quotering/shared';
import { acknowledgeEmergency } from '../alerts/staff';
import { ChannelError } from '../channels/types';
import type { DeliveryEvent, InboundMessageEvent } from '../channels/twilio';
import { clock } from '../identity/context';
import { aiTurnJob, sendMessageJob, SEND_RETRY_LIMIT } from '../jobRegistry';
import { createLeadIn, lockKey, matchContact } from '../leads/intake';
import { messagesThisMonth, readEntitlements } from '../identity/plans';
import { parseAiSettings, parseEmergencySettings, readProfileRow } from '../setup/profile';
import {
  availableChannels,
  findCalledNumber,
  parseRecoverySettings,
  type MessagingDeps,
} from './numbers';

const {
  appointments,
  phoneNumbers,
  conversations,
  messages,
  messageDeliveries,
  suppressions,
  webhookEvents,
  consentRecords,
  leads,
  timelineEvents,
  tenants,
} = schema;

type NumberRow = typeof phoneNumbers.$inferSelect;

/** Purposes that are sent without a person asking for them. They get the strictest rules. */
const AUTOMATED: readonly MessagePurpose[] = ['missed_call_reply', 'marketing', 'follow_up'];
const MISSED_CALL_REPLY_GAP_MS = 30 * 60 * 1000;
const AUTOMATED_PER_DAY = 3;
/** A customer who booked or bought this recently is writing about that work, not a new request. */
const RECENT_WORK_MS = 30 * 24 * 60 * 60 * 1000;

// ---- Provider events, once ----

/** Records a provider event. False when the same event was already recorded. */
export async function recordEvent(
  tx: Tx,
  tenantId: string,
  provider: string,
  externalEventId: string,
  kind: string,
  now: Date,
): Promise<boolean> {
  const inserted = await tx
    .insert(webhookEvents)
    .values({ id: newId(), tenantId, provider, externalEventId, kind, receivedAt: now })
    .onConflictDoNothing()
    .returning({ id: webhookEvents.id });
  return inserted.length > 0;
}

// ---- The send gate ----

export interface GateInput {
  channel: Channel;
  /** The customer's address. */
  to: string;
  purpose: MessagePurpose;
  contactId: string;
  conversationId: string;
  number: Pick<NumberRow, 'smsEnabled' | 'whatsappEnabled' | 'approvedAt'>;
  now: Date;
}

/**
 * The one place that decides whether a message may go out. Every outbound message passes through
 * it twice: when it is created and again just before it is handed to the provider. Returns the
 * reason for a refusal, or null when the message may be sent.
 *
 * Order: business active, number approved, missed-call replies switched on, test mode, plan
 * allowance, channel, opt-out, consent, rate, quiet hours.
 */
export async function sendGate(
  deps: Pick<MessagingDeps, 'whatsappEnabled'>,
  tx: Tx,
  tenantId: string,
  input: GateInput,
): Promise<BlockReason | null> {
  const profile = await readProfileRow(tx, tenantId);
  const settings = parseRecoverySettings(profile?.recoverySettings);
  const country = countryProfile(profile?.country ?? null);

  if (!input.number.approvedAt) return 'number_not_approved';
  // An opt-out confirmation is owed to the customer even then.
  if (input.purpose !== 'opt_out_confirmation') {
    const [tenant] = await tx
      .select({ status: tenants.status })
      .from(tenants)
      .where(eq(tenants.id, tenantId));
    if (tenant?.status !== 'active') return 'tenant_suspended';
  }

  if (input.purpose === 'missed_call_reply' && !settings.enabled) return 'recovery_disabled';

  // Until a business goes live, nothing reaches real customers.
  if ((profile?.mode ?? 'test') !== 'live' && !settings.testRecipients.includes(input.to)) {
    return 'test_mode';
  }

  // An opt-out confirmation and advice on danger go out whatever the plan says.
  if (input.purpose !== 'opt_out_confirmation' && input.purpose !== 'safety') {
    const { limits } = await readEntitlements(tx, tenantId);
    if (
      limits.messagesPerMonth !== null &&
      (await messagesThisMonth(tx, tenantId, input.now)) >= limits.messagesPerMonth
    ) {
      return 'plan_limit';
    }
  }

  const channelOnNumber =
    input.channel === 'sms' ? input.number.smsEnabled : input.number.whatsappEnabled;
  const allowed = availableChannels(profile?.country ?? null, deps.whatsappEnabled);
  if (!channelOnNumber || !allowed.includes(input.channel)) return 'channel_disabled';

  // The one message an opted-out customer still gets is the confirmation of their opt-out.
  if (input.purpose !== 'opt_out_confirmation') {
    const [suppressed] = await tx
      .select({ id: suppressions.id })
      .from(suppressions)
      .where(
        and(
          eq(suppressions.tenantId, tenantId),
          eq(suppressions.channel, input.channel),
          eq(suppressions.address, input.to),
          isNull(suppressions.liftedAt),
        ),
      )
      .limit(1);
    if (suppressed) return 'suppressed';
  }

  const needsConsent =
    input.purpose === 'marketing'
      ? 'marketing'
      : input.purpose === 'appointment_reminder' ||
          input.purpose === 'quote' ||
          input.purpose === 'evidence_request' ||
          input.purpose === 'review_request' ||
          input.purpose === 'payment_request' ||
          (input.purpose === 'missed_call_reply' && country.missedCallReplyNeedsConsent)
        ? 'contact'
        : null;
  if (needsConsent) {
    const [latest] = await tx
      .select({ granted: consentRecords.granted })
      .from(consentRecords)
      .where(
        and(
          eq(consentRecords.tenantId, tenantId),
          eq(consentRecords.contactId, input.contactId),
          eq(consentRecords.purpose, needsConsent),
        ),
      )
      .orderBy(desc(consentRecords.createdAt), desc(consentRecords.id))
      .limit(1);
    if (!latest?.granted) return 'no_consent';
  }

  if (AUTOMATED.includes(input.purpose)) {
    // The customer's own time zone is not known; the business's is the best available stand-in
    // for a local trade whose customers are nearby.
    const quiet =
      input.purpose === 'marketing' || settings.respectQuietHours
        ? profile?.timeZone
          ? inQuietHours(localTimeIn(profile.timeZone, input.now).minutes, country.quietHours)
          : false
        : false;

    const since = new Date(input.now.getTime() - 24 * 60 * 60 * 1000);
    const recent = await tx
      .select({
        purpose: messages.purpose,
        status: messages.status,
        createdAt: messages.createdAt,
      })
      .from(messages)
      .where(
        and(
          eq(messages.tenantId, tenantId),
          eq(messages.conversationId, input.conversationId),
          eq(messages.direction, 'outbound'),
          inArray(messages.purpose, [...AUTOMATED]),
          inArray(messages.status, ['queued', 'sending', 'sent', 'delivered', 'unconfirmed']),
          gte(messages.createdAt, since),
        ),
      );
    if (recent.length >= AUTOMATED_PER_DAY) return 'rate_limited';
    if (
      input.purpose === 'missed_call_reply' &&
      recent.some(
        (message) =>
          message.purpose === 'missed_call_reply' &&
          // One already waiting for the morning answers every call of the night.
          (message.status === 'queued' ||
            input.now.getTime() - message.createdAt.getTime() < MISSED_CALL_REPLY_GAP_MS),
      )
    ) {
      return 'rate_limited';
    }
    if (quiet) return 'quiet_hours';
  }
  return null;
}

// ---- Conversations ----

/** The start of a message, for the conversation list. */
export const preview = (body: string): string =>
  body.length > 120 ? `${body.slice(0, 117)}...` : body;

export async function findOrCreateConversation(
  tx: Tx,
  tenantId: string,
  input: { phoneNumberId: string; contactId: string; channel: Channel; address: string },
  now: Date,
): Promise<string> {
  await tx
    .insert(conversations)
    .values({ id: newId(), tenantId, ...input, createdAt: now })
    .onConflictDoNothing();
  const [row] = await tx
    .select({ id: conversations.id })
    .from(conversations)
    .where(
      and(
        eq(conversations.tenantId, tenantId),
        eq(conversations.phoneNumberId, input.phoneNumberId),
        eq(conversations.channel, input.channel),
        eq(conversations.address, input.address),
      ),
    )
    .limit(1);
  if (!row) throw new Error('Conversation could not be created');
  return row.id;
}

/** When the quiet hours that hold a message back now are over. `now` itself outside them. */
export async function quietHoursEnd(tx: Tx, tenantId: string, now: Date): Promise<Date> {
  const profile = await readProfileRow(tx, tenantId);
  const { quietHours } = countryProfile(profile?.country ?? null);
  const zone = profile?.timeZone;
  if (!zone) return now;
  const end = new Date(
    now.getTime() + minutesUntilQuietEnds(localTimeIn(zone, now).minutes, quietHours) * 60_000,
  );
  // Clocks may have changed during the night: never an hour too early.
  const early = minutesUntilQuietEnds(localTimeIn(zone, end).minutes, quietHours);
  return new Date(end.getTime() + early * 60_000);
}

/**
 * The lead a customer's call or message is about: the newest that still needs attention, or else
 * work they recently booked or bought. Null when it is a new request.
 */
export async function openLeadOf(
  tx: Tx,
  tenantId: string,
  contactId: string,
  now: Date,
): Promise<string | null> {
  const [row] = await tx
    .select({ id: leads.id })
    .from(leads)
    .where(
      and(
        eq(leads.tenantId, tenantId),
        eq(leads.contactId, contactId),
        inArray(leads.status, [...OPEN_LEAD_STATUSES]),
      ),
    )
    .orderBy(desc(leads.createdAt), desc(leads.id))
    .limit(1);
  if (row) return row.id;
  const [recent] = await tx
    .select({ id: leads.id })
    .from(leads)
    .where(
      and(
        eq(leads.tenantId, tenantId),
        eq(leads.contactId, contactId),
        inArray(leads.status, ['booked', 'won']),
        or(
          gte(leads.updatedAt, new Date(now.getTime() - RECENT_WORK_MS)),
          exists(
            tx
              .select({ id: appointments.id })
              .from(appointments)
              .where(
                and(
                  eq(appointments.tenantId, tenantId),
                  eq(appointments.leadId, leads.id),
                  inArray(appointments.status, ['scheduled', 'pending_approval']),
                  gte(appointments.endsAt, now),
                ),
              ),
          ),
        ),
      ),
    )
    .orderBy(desc(leads.updatedAt), desc(leads.id))
    .limit(1);
  return recent?.id ?? null;
}

// ---- Creating an outbound message ----

export interface NewMessage {
  conversationId: string;
  contactId: string;
  channel: Channel;
  to: string;
  number: NumberRow;
  body: string;
  /** Used instead when the message has to wait for the end of quiet hours. */
  deferredBody?: string;
  purpose: MessagePurpose;
  /** Someone asked again: when the first attempt was held back, check the rules once more. */
  retryBlocked?: boolean;
  /** One message per key: creating it again returns the first one. */
  idempotencyKey: string;
  callId?: string | null;
  /** When the event that caused this message happened. */
  triggeredAt: Date;
  /** Who wrote it. Fixed wording sent by the platform is `system`. */
  author?: Exclude<MessageAuthor, 'customer'>;
  authorMembershipId?: string | null;
}

/**
 * Creates an outbound message in the caller's transaction. The gate decides whether it is queued
 * for sending or recorded as not sent with the reason. A queued message gets its send job in the
 * same transaction, so the two exist together or not at all.
 */
export async function queueMessage(
  deps: MessagingDeps,
  tx: Tx,
  tenantId: string,
  input: NewMessage,
  now: Date,
): Promise<{ messageId: string; status: MessageStatus; blockedReason: BlockReason | null }> {
  const [existing] = await tx
    .select({ id: messages.id, status: messages.status, blockedReason: messages.blockedReason })
    .from(messages)
    .where(and(eq(messages.tenantId, tenantId), eq(messages.idempotencyKey, input.idempotencyKey)))
    .limit(1);
  if (existing?.status === 'blocked' && input.retryBlocked) {
    // The refused one stays on record and gives up its key to the new attempt.
    await tx
      .update(messages)
      .set({ idempotencyKey: `${input.idempotencyKey}:blocked:${existing.id}` })
      .where(and(eq(messages.tenantId, tenantId), eq(messages.id, existing.id)));
  } else if (existing) {
    return {
      messageId: existing.id,
      status: existing.status,
      blockedReason: existing.blockedReason,
    };
  }

  const refusal = await sendGate(deps, tx, tenantId, {
    channel: input.channel,
    to: input.to,
    purpose: input.purpose,
    contactId: input.contactId,
    conversationId: input.conversationId,
    number: input.number,
    now,
  });
  // A caller at night is answered in the morning. Other messages held back at night are dropped.
  const startAfter =
    refusal === 'quiet_hours' && input.purpose === 'missed_call_reply'
      ? await quietHoursEnd(tx, tenantId, now)
      : undefined;
  const blockedReason = startAfter ? null : refusal;
  const status: MessageStatus = blockedReason ? 'blocked' : 'queued';
  const messageId = newId();
  await tx.insert(messages).values({
    id: messageId,
    tenantId,
    conversationId: input.conversationId,
    direction: 'outbound',
    author: input.author ?? 'system',
    authorMembershipId: input.authorMembershipId ?? null,
    body: startAfter ? (input.deferredBody ?? input.body) : input.body,
    purpose: input.purpose,
    status,
    blockedReason,
    callId: input.callId ?? null,
    idempotencyKey: input.idempotencyKey,
    triggeredAt: input.triggeredAt,
    createdAt: now,
  });
  if (!blockedReason) {
    await deps.jobs.enqueue(
      sendMessageJob,
      { tenantId, messageId },
      { tx, ...(startAfter ? { startAfter } : {}) },
    );
  }
  return { messageId, status, blockedReason };
}

// ---- Sending ----

interface Sendable {
  message: typeof messages.$inferSelect;
  conversation: typeof conversations.$inferSelect;
  number: NumberRow;
}

async function loadSendable(tx: Tx, tenantId: string, messageId: string): Promise<Sendable | null> {
  const [row] = await tx
    .select({ message: messages, conversation: conversations, number: phoneNumbers })
    .from(messages)
    .innerJoin(
      conversations,
      and(eq(conversations.tenantId, tenantId), eq(conversations.id, messages.conversationId)),
    )
    .innerJoin(
      phoneNumbers,
      and(eq(phoneNumbers.tenantId, tenantId), eq(phoneNumbers.id, conversations.phoneNumberId)),
    )
    .where(and(eq(messages.tenantId, tenantId), eq(messages.id, messageId)))
    .limit(1);
  return row ?? null;
}

export type SendOutcome = MessageStatus | 'skipped';

/**
 * Hands one queued message to the provider. Safe to run more than once for the same message:
 * only a message that is still `queued` is sent.
 *
 * A message is never sent twice. If the provider's answer is lost, or a previous attempt stopped
 * between "sending" and its result, the message is marked `unconfirmed` and left for a person.
 * Only a clear refusal that may be temporary is retried.
 */
export async function sendQueuedMessage(
  deps: MessagingDeps,
  job: { tenantId: string; messageId: string },
  context: { attempt: number } = { attempt: 0 },
): Promise<SendOutcome> {
  const { tenantId, messageId } = job;

  const claimed = await withTenant(deps.db, tenantId, async (tx) => {
    await lockKey(tx, `message:${messageId}`);
    const sendable = await loadSendable(tx, tenantId, messageId);
    if (!sendable) return { outcome: 'skipped' as const };
    const { message, conversation, number } = sendable;
    if (message.status === 'sending') {
      await tx
        .update(messages)
        .set({ status: 'unconfirmed' })
        .where(and(eq(messages.tenantId, tenantId), eq(messages.id, messageId)));
      return { outcome: 'unconfirmed' as const };
    }
    const channel = conversation.channel;
    // Website chat has no provider: its messages are never queued for one.
    if (message.status !== 'queued' || !message.purpose || channel === 'web_chat') {
      return { outcome: 'skipped' as const };
    }

    // Things may have changed since the message was created: an opt-out may have arrived.
    const blockedReason = await sendGateForRetry(deps, tx, tenantId, sendable, clock(deps));
    if (blockedReason) {
      await tx
        .update(messages)
        .set({ status: 'blocked', blockedReason })
        .where(and(eq(messages.tenantId, tenantId), eq(messages.id, messageId)));
      return { outcome: 'blocked' as const };
    }
    await tx
      .update(messages)
      .set({ status: 'sending' })
      .where(and(eq(messages.tenantId, tenantId), eq(messages.id, messageId)));
    return {
      outcome: null,
      request: {
        channel,
        from: number.number,
        to: conversation.address,
        body: message.body,
      },
      contactId: conversation.contactId,
      conversationId: conversation.id,
      triggeredAt: message.triggeredAt,
      purpose: message.purpose,
      body: message.body,
    };
  });
  if (claimed.outcome !== null) return claimed.outcome;

  const finish = (values: Partial<typeof messages.$inferInsert>, sent: boolean) =>
    withTenant(deps.db, tenantId, async (tx) => {
      await tx
        .update(messages)
        .set(values)
        .where(and(eq(messages.tenantId, tenantId), eq(messages.id, messageId)));
      if (!sent) return;
      const now = values.sentAt ?? clock(deps);
      await tx
        .update(conversations)
        .set({ lastMessageAt: now, lastMessagePreview: preview(claimed.body) })
        .where(
          and(eq(conversations.tenantId, tenantId), eq(conversations.id, claimed.conversationId)),
        );
      await tx.insert(timelineEvents).values({
        id: newId(),
        tenantId,
        contactId: claimed.contactId,
        leadId: await openLeadOf(tx, tenantId, claimed.contactId, now),
        type: 'message_sent',
        actorUserId: null,
        data: { body: claimed.body, purpose: claimed.purpose, channel: claimed.request.channel },
        createdAt: now,
      });
    });

  try {
    const result = await deps.sender.send(claimed.request);
    const sentAt = clock(deps);
    await finish(
      {
        status: 'sent',
        provider: deps.sender.provider,
        providerMessageId: result.providerMessageId,
        sentAt,
        sendLatencyMs: claimed.triggeredAt
          ? Math.max(0, sentAt.getTime() - claimed.triggeredAt.getTime())
          : null,
      },
      true,
    );
    return 'sent';
  } catch (error) {
    if (!(error instanceof ChannelError)) {
      // Unknown failure after the hand-off began: the outcome cannot be known.
      await finish({ status: 'unconfirmed', provider: deps.sender.provider }, false);
      return 'unconfirmed';
    }
    if (error.outcome === 'unknown') {
      await finish({ status: 'unconfirmed', provider: deps.sender.provider }, false);
      return 'unconfirmed';
    }
    if (error.retryable && context.attempt < SEND_RETRY_LIMIT) {
      await finish({ status: 'queued', errorCode: error.code }, false);
      // Rethrown so the queue retries with backoff.
      throw error;
    }
    await finish(
      { status: 'failed', provider: deps.sender.provider, errorCode: error.code },
      false,
    );
    return 'failed';
  }
}

async function sendGateForRetry(
  deps: MessagingDeps,
  tx: Tx,
  tenantId: string,
  { message, conversation, number }: Sendable,
  now: Date,
): Promise<BlockReason | null> {
  if (!message.purpose || conversation.channel === 'web_chat') return null;
  if (message.purpose === 'missed_call_reply') {
    // It may have waited all night. By now someone may have written to the customer.
    const [later] = await tx
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.tenantId, tenantId),
          eq(messages.conversationId, conversation.id),
          inArray(messages.author, ['staff', 'assistant']),
          inArray(messages.status, ['queued', 'sending', 'sent', 'delivered', 'unconfirmed']),
          gt(messages.createdAt, message.createdAt),
        ),
      )
      .limit(1);
    if (later) return 'superseded';
  }
  const reason = await sendGate(deps, tx, tenantId, {
    channel: conversation.channel,
    to: conversation.address,
    purpose: message.purpose,
    contactId: conversation.contactId,
    conversationId: conversation.id,
    number,
    now,
  });
  // The message itself is among the recent ones and counts against this month's allowance; its
  // timing and its place in the allowance were judged when it was created.
  return reason === 'rate_limited' || reason === 'quiet_hours' || reason === 'plan_limit'
    ? null
    : reason;
}

// ---- Inbound messages ----

export type InboundResult =
  | { handled: true; duplicate: boolean }
  | { handled: false; reason: 'unknown_number' | 'channel_disabled' };

/**
 * Stores a message a customer sent and acts on it: STOP, START and HELP are honoured here, before
 * anything else sees the message; any other text opens a lead when the customer has none open.
 */
export async function handleInboundMessage(
  deps: MessagingDeps,
  provider: string,
  event: InboundMessageEvent,
): Promise<InboundResult> {
  const number = await findCalledNumber(deps, event.to);
  if (!number) return { handled: false, reason: 'unknown_number' };
  if (event.channel === 'whatsapp' && !(deps.whatsappEnabled && number.whatsappEnabled)) {
    return { handled: false, reason: 'channel_disabled' };
  }
  const tenantId = number.tenantId;
  const now = clock(deps);

  return withTenant(deps.db, tenantId, async (tx) => {
    const fresh = await recordEvent(
      tx,
      tenantId,
      provider,
      `${event.messageId}:inbound`,
      'message.inbound',
      now,
    );
    if (!fresh) return { handled: true as const, duplicate: true };
    // One of the business's own emergency contacts, answering a call-out.
    if (await acknowledgeEmergency(tx, tenantId, event.from, event.body, now)) {
      return { handled: true as const, duplicate: false };
    }

    const [tenant] = await tx
      .select({ name: tenants.name })
      .from(tenants)
      .where(eq(tenants.id, tenantId));
    const business = tenant?.name ?? 'the business';
    const intent = keywordIntent(event.body);

    const match = await matchContact(
      tx,
      tenantId,
      { name: event.from, phone: event.from, email: null, postalCode: null },
      now,
    );
    const conversationId = await findOrCreateConversation(
      tx,
      tenantId,
      {
        phoneNumberId: number.id,
        contactId: match.contactId,
        channel: event.channel,
        address: event.from,
      },
      now,
    );
    const inboundId = newId();
    await tx.insert(messages).values({
      id: inboundId,
      tenantId,
      conversationId,
      direction: 'inbound',
      author: 'customer',
      body: event.body,
      status: 'received',
      provider,
      providerMessageId: event.messageId,
      createdAt: now,
    });
    let leadId = await openLeadOf(tx, tenantId, match.contactId, now);
    if (!leadId && intent === null) {
      const created = await createLeadIn(
        tx,
        tenantId,
        {
          name: event.from,
          phone: event.from,
          email: null,
          postalCode: null,
          source: event.channel,
          serviceId: null,
          message: event.body.slice(0, 2000) || null,
          referredBy: null,
          utm: { ...EMPTY_UTM, campaign: number.label },
          referrer: null,
          landingPage: null,
          idempotencyKey: `msg:${event.messageId}`,
          consent: { contact: null, marketing: null, source: event.channel },
          actorUserId: null,
        },
        now,
      );
      leadId = created.leadId;
    }
    const note = (
      type: 'message_received' | 'opted_out' | 'opted_in',
      data: Record<string, unknown>,
    ) =>
      tx.insert(timelineEvents).values({
        id: newId(),
        tenantId,
        contactId: match.contactId,
        leadId,
        type,
        actorUserId: null,
        data,
        createdAt: now,
      });
    await note('message_received', { body: event.body, channel: event.channel });

    const [conversation] = await tx
      .update(conversations)
      .set({
        lastMessageAt: now,
        lastMessagePreview: preview(event.body),
        unreadCount: sql`${conversations.unreadCount} + 1`,
        // A new message reopens a closed conversation.
        status: 'open',
        ...(leadId ? { leadId } : {}),
      })
      .where(and(eq(conversations.tenantId, tenantId), eq(conversations.id, conversationId)))
      .returning({ aiMode: conversations.aiMode });

    // STOP, START and HELP are answered with fixed wording and never reach the assistant.
    // "Yes" and "Start" are opt-in words only for someone who had opted out. From anyone else
    // they are an ordinary answer, for example to a yes-or-no question.
    let ordinary = intent === null;
    if (intent === 'start') {
      const [optedOut] = await tx
        .select({ id: suppressions.id })
        .from(suppressions)
        .where(
          and(
            eq(suppressions.tenantId, tenantId),
            eq(suppressions.channel, event.channel),
            eq(suppressions.address, event.from),
            isNull(suppressions.liftedAt),
          ),
        )
        .limit(1);
      ordinary = !optedOut;
    }
    if (ordinary) {
      const profile = await readProfileRow(tx, tenantId);
      const { keywords } = parseEmergencySettings(profile?.emergencySettings);
      // Danger is acted on whoever is answering, also with the assistant switched off.
      if (
        (conversation?.aiMode === 'active' && parseAiSettings(profile?.aiSettings).enabled) ||
        detectSafetyPhrase(event.body, keywords)
      ) {
        await deps.jobs.enqueue(
          aiTurnJob,
          { tenantId, conversationId, messageId: inboundId },
          { tx },
        );
      }
    }

    const reply = (purpose: MessagePurpose, kind: string, body: string) =>
      queueMessage(
        deps,
        tx,
        tenantId,
        {
          conversationId,
          contactId: match.contactId,
          channel: event.channel,
          to: event.from,
          number,
          body,
          purpose,
          idempotencyKey: `${kind}:${event.messageId}`,
          triggeredAt: now,
        },
        now,
      );

    if (intent === 'stop') {
      const added = await tx
        .insert(suppressions)
        .values({
          id: newId(),
          tenantId,
          channel: event.channel,
          address: event.from,
          reason: 'stop_keyword',
          createdAt: now,
        })
        .onConflictDoNothing()
        .returning({ id: suppressions.id });
      // A manual opt-out already there becomes the customer's own, so staff cannot lift it later.
      const converted =
        added.length > 0
          ? []
          : await tx
              .update(suppressions)
              .set({ reason: 'stop_keyword' })
              .where(
                and(
                  eq(suppressions.tenantId, tenantId),
                  eq(suppressions.channel, event.channel),
                  eq(suppressions.address, event.from),
                  eq(suppressions.reason, 'manual'),
                  isNull(suppressions.liftedAt),
                ),
              )
              .returning({ id: suppressions.id });
      // Confirm once: a second STOP from an already opted-out customer gets no further message.
      if (added.length > 0 || converted.length > 0) {
        await note('opted_out', { channel: event.channel });
        await reply(
          'opt_out_confirmation',
          'optout',
          `You will not receive more messages from ${business}. Reply START to opt back in.`,
        );
      }
    } else if (intent === 'start') {
      const lifted = await tx
        .update(suppressions)
        .set({ liftedAt: now })
        .where(
          and(
            eq(suppressions.tenantId, tenantId),
            eq(suppressions.channel, event.channel),
            eq(suppressions.address, event.from),
            isNull(suppressions.liftedAt),
          ),
        )
        .returning({ id: suppressions.id });
      if (lifted.length > 0) {
        await note('opted_in', { channel: event.channel });
        await reply(
          'transactional',
          'optin',
          `You can receive messages from ${business} again. Reply STOP to opt out.`,
        );
      }
    } else if (intent === 'help') {
      await reply(
        'transactional',
        'help',
        `${business}: reply here with what you need, or reply STOP to opt out.`,
      );
    }
    return { handled: true as const, duplicate: false };
  });
}

// ---- Delivery reports ----

const DELIVERED = new Set(['delivered', 'read']);
const FAILED = new Set(['failed', 'undelivered']);

/**
 * Records what the provider reports about a sent message. Each report is its own row. The
 * message's status moves forward only (`sent` to `delivered` or `failed`); its text, recipient
 * and send time are never touched.
 */
export async function handleDeliveryEvent(
  deps: MessagingDeps,
  provider: string,
  event: DeliveryEvent,
): Promise<'recorded' | 'duplicate' | 'unknown'> {
  // A delivery report is about a message we sent, so the business number is its sender.
  const number = event.from ? await findCalledNumber(deps, event.from) : null;
  if (!number) return 'unknown';
  const tenantId = number.tenantId;
  const now = clock(deps);
  return withTenant(deps.db, tenantId, async (tx) => {
    const [message] = await tx
      .select({ id: messages.id, status: messages.status })
      .from(messages)
      .where(
        and(
          eq(messages.tenantId, tenantId),
          eq(messages.provider, provider),
          eq(messages.providerMessageId, event.messageId),
          eq(messages.direction, 'outbound'),
        ),
      )
      .limit(1);
    if (!message) return 'unknown';
    const inserted = await tx
      .insert(messageDeliveries)
      .values({
        id: newId(),
        tenantId,
        messageId: message.id,
        providerStatus: event.providerStatus,
        errorCode: event.errorCode,
        occurredAt: now,
      })
      .onConflictDoNothing()
      .returning({ id: messageDeliveries.id });
    if (inserted.length === 0) return 'duplicate';

    const next: MessageStatus | null = DELIVERED.has(event.providerStatus)
      ? 'delivered'
      : FAILED.has(event.providerStatus)
        ? 'failed'
        : null;
    // Reports can arrive out of order. A delivered message stays delivered.
    if (next && (message.status === 'sent' || message.status === 'unconfirmed')) {
      await tx
        .update(messages)
        .set({ status: next, ...(next === 'failed' ? { errorCode: event.errorCode } : {}) })
        .where(and(eq(messages.tenantId, tenantId), eq(messages.id, message.id)));
    }
    return 'recorded';
  });
}
