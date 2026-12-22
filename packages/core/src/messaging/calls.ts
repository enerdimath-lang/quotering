import { and, desc, eq, isNull, newId, or, schema, sql, withTenant, type Tx } from '@quotering/db';
import {
  decodeCursor,
  encodeCursor,
  EMPTY_UTM,
  OPT_OUT_FOOTER,
  openStatusAt,
  renderTemplate,
  type Call,
  type CallDetail,
  type CallStatus,
  type Channel,
  type Message,
} from '@quotering/shared';
import { z } from 'zod';
import { notifyStaff } from '../alerts/staff';
import type { DialOutcome, VoiceEvent } from '../channels/twilio';
import { badRequest, conflict, notFound } from '../errors';
import { recordAudit } from '../identity/audit';
import { clock } from '../identity/context';
import type { TenantActor } from '../identity/tenants';
import { recoverCallJob } from '../jobRegistry';
import { createLeadIn, lockKey } from '../leads/intake';
import { loadSchedule } from '../setup/coverage';
import { readProfileRow } from '../setup/profile';
import { findOrCreateConversation, openLeadOf, queueMessage, recordEvent } from './messages';
import { findCalledNumber, parseRecoverySettings, type MessagingDeps } from './numbers';

const {
  phoneNumbers,
  calls,
  messages,
  conversations,
  contacts,
  contactIdentities,
  suppressions,
  timelineEvents,
  tenants,
} = schema;

// ---- Incoming calls ----

export type IncomingCallAnswer =
  | {
      action: 'forward';
      forwardTo: string;
      callerId: string;
      ringSeconds: number;
      /** Ask whoever picks up to press 1 first, so a voicemail does not count as an answer. */
      screen: boolean;
    }
  | { action: 'unavailable' }
  | { action: 'unknown_number' };

/**
 * A customer is calling a business number. Records the call once and says what to do with it:
 * ring the business phone, or tell the caller nobody can answer.
 */
export async function handleIncomingCall(
  deps: MessagingDeps,
  provider: string,
  event: VoiceEvent,
): Promise<IncomingCallAnswer> {
  const number = await findCalledNumber(deps, event.to);
  if (!number) return { action: 'unknown_number' };
  const tenantId = number.tenantId;
  const now = clock(deps);

  return withTenant(deps.db, tenantId, async (tx) => {
    const fresh = await recordEvent(
      tx,
      tenantId,
      provider,
      `${event.callId}:incoming`,
      'call.incoming',
      now,
    );
    const profile = await readProfileRow(tx, tenantId);
    const settings = parseRecoverySettings(profile?.recoverySettings);
    const [tenant] = await tx
      .select({ status: tenants.status })
      .from(tenants)
      .where(eq(tenants.id, tenantId));
    const canForward =
      number.voiceEnabled && number.forwardTo !== null && tenant?.status === 'active';

    if (fresh) {
      const schedule = await loadSchedule(tx, tenantId);
      const callId = newId();
      const inserted = await tx
        .insert(calls)
        .values({
          id: callId,
          tenantId,
          phoneNumberId: number.id,
          provider,
          providerCallId: event.callId,
          fromNumber: event.from,
          toNumber: event.to,
          status: canForward ? 'ringing' : 'missed',
          afterHours: schedule ? !openStatusAt(schedule, now).open : null,
          isTest: (profile?.mode ?? 'test') !== 'live',
          startedAt: now,
          endedAt: canForward ? null : now,
        })
        .onConflictDoNothing()
        .returning({ id: calls.id });
      // Nobody to ring: the call is missed the moment it arrives.
      if (!canForward && inserted.length > 0) {
        await deps.jobs.enqueue(recoverCallJob, { tenantId, callId }, { tx });
      }
    }
    // A repeated delivery of the same event gets the same answer as the first.
    return canForward && number.forwardTo
      ? {
          action: 'forward' as const,
          forwardTo: number.forwardTo,
          callerId: event.from ?? number.number,
          ringSeconds: settings.ringSeconds,
          screen: settings.screenCalls,
        }
      : { action: 'unavailable' as const };
  });
}

async function findCall(tx: Tx, tenantId: string, provider: string, providerCallId: string) {
  const [row] = await tx
    .select()
    .from(calls)
    .where(
      and(
        eq(calls.tenantId, tenantId),
        eq(calls.provider, provider),
        eq(calls.providerCallId, providerCallId),
      ),
    )
    .limit(1);
  return row ?? null;
}

/**
 * Ringing has ended, one way or another. Only a call that is still `ringing` changes: the first
 * report decides, and later or repeated reports change nothing. A missed call gets its recovery
 * job in the same transaction as the status change.
 */
export async function finishCall(
  deps: MessagingDeps,
  provider: string,
  event: VoiceEvent,
  report: { kind: string; outcome: DialOutcome; durationSeconds: number | null },
): Promise<'updated' | 'duplicate' | 'ignored' | 'unknown_number'> {
  const number = await findCalledNumber(deps, event.to);
  if (!number) return 'unknown_number';
  const tenantId = number.tenantId;
  const now = clock(deps);

  return withTenant(deps.db, tenantId, async (tx) => {
    const fresh = await recordEvent(
      tx,
      tenantId,
      provider,
      `${event.callId}:${report.kind}`,
      `call.${report.kind}`,
      now,
    );
    if (!fresh) return 'duplicate';
    await lockKey(tx, `call:${provider}:${event.callId}`);
    const call = await findCall(tx, tenantId, provider, event.callId);
    if (!call || call.status !== 'ringing') return 'ignored';

    const status: CallStatus = report.outcome;
    await tx
      .update(calls)
      .set({ status, endedAt: now, durationSeconds: report.durationSeconds })
      .where(and(eq(calls.tenantId, tenantId), eq(calls.id, call.id)));

    if (status === 'answered') {
      // Link the call to a customer we already know. An answered call does not create one.
      if (call.fromNumber) {
        const [known] = await tx
          .select({ contactId: contactIdentities.contactId })
          .from(contactIdentities)
          .innerJoin(
            contacts,
            and(eq(contacts.tenantId, tenantId), eq(contacts.id, contactIdentities.contactId)),
          )
          .where(
            and(
              eq(contactIdentities.tenantId, tenantId),
              eq(contactIdentities.kind, 'phone'),
              eq(contactIdentities.value, call.fromNumber),
              isNull(contacts.mergedIntoId),
            ),
          )
          .limit(1);
        if (known) {
          const leadId = await openLeadOf(tx, tenantId, known.contactId, now);
          await tx
            .update(calls)
            .set({ contactId: known.contactId, leadId })
            .where(and(eq(calls.tenantId, tenantId), eq(calls.id, call.id)));
          await tx.insert(timelineEvents).values({
            id: newId(),
            tenantId,
            contactId: known.contactId,
            leadId,
            type: 'call_answered',
            actorUserId: null,
            data: { durationSeconds: report.durationSeconds },
            createdAt: now,
          });
        }
      }
    } else {
      await deps.jobs.enqueue(recoverCallJob, { tenantId, callId: call.id }, { tx });
    }
    return 'updated';
  });
}

// ---- Missed-call recovery ----

export type RecoveryResult = 'recovered' | 'skipped' | 'no_caller_number';

/**
 * Turns a missed call into something the business can act on: the caller becomes a contact, the
 * call becomes a lead (or joins the caller's open one), and a reply by text is created. Whether
 * that reply is sent is the send gate's decision, and a refusal is recorded with its reason.
 *
 * Runs as a job. Safe to run again: a call is recovered once.
 */
export async function recoverMissedCall(
  deps: MessagingDeps,
  job: { tenantId: string; callId: string },
): Promise<RecoveryResult> {
  const { tenantId, callId } = job;
  const now = clock(deps);
  return withTenant(deps.db, tenantId, async (tx) => {
    await lockKey(tx, `call-recovery:${callId}`);
    const [row] = await tx
      .select({ call: calls, number: phoneNumbers })
      .from(calls)
      .innerJoin(
        phoneNumbers,
        and(eq(phoneNumbers.tenantId, tenantId), eq(phoneNumbers.id, calls.phoneNumberId)),
      )
      .where(and(eq(calls.tenantId, tenantId), eq(calls.id, callId)))
      .limit(1);
    if (!row) return 'skipped';
    const { call, number } = row;
    if (call.recoveredAt || (call.status !== 'missed' && call.status !== 'failed'))
      return 'skipped';

    const done = (values: Partial<typeof calls.$inferInsert> = {}) =>
      tx
        .update(calls)
        .set({ ...values, recoveredAt: now })
        .where(and(eq(calls.tenantId, tenantId), eq(calls.id, callId)));

    if (!call.fromNumber) {
      // A withheld number cannot be called back or texted. The call stays on the list.
      await done();
      return 'no_caller_number';
    }

    const [known] = await tx
      .select({ contactId: contactIdentities.contactId })
      .from(contactIdentities)
      .innerJoin(
        contacts,
        and(eq(contacts.tenantId, tenantId), eq(contacts.id, contactIdentities.contactId)),
      )
      .where(
        and(
          eq(contactIdentities.tenantId, tenantId),
          eq(contactIdentities.kind, 'phone'),
          eq(contactIdentities.value, call.fromNumber),
          isNull(contacts.mergedIntoId),
        ),
      )
      .orderBy(contacts.createdAt)
      .limit(1);

    let contactId = known?.contactId ?? null;
    // Someone who keeps calling is one piece of work, not a new lead per call.
    let leadId = contactId ? await openLeadOf(tx, tenantId, contactId, now) : null;
    if (!leadId) {
      const created = await createLeadIn(
        tx,
        tenantId,
        {
          name: call.fromNumber,
          phone: call.fromNumber,
          email: null,
          postalCode: null,
          source: 'phone',
          serviceId: null,
          message: null,
          referredBy: null,
          // The label of the number that was rung, so a tracking number attributes its calls.
          utm: { ...EMPTY_UTM, campaign: number.label },
          referrer: null,
          landingPage: null,
          idempotencyKey: `call:${callId}`,
          consent: { contact: null, marketing: null, source: 'phone' },
          actorUserId: null,
        },
        now,
      );
      leadId = created.leadId;
      contactId = created.contactId;
    }
    if (!contactId) throw new Error('Recovery produced no contact');

    await tx.insert(timelineEvents).values({
      id: newId(),
      tenantId,
      contactId,
      leadId,
      type: 'call_missed',
      actorUserId: null,
      data: { afterHours: call.afterHours, callId },
      createdAt: call.endedAt ?? now,
    });
    await done({ contactId, leadId });
    await notifyStaff(deps, tx, tenantId, 'missed_call', { leadId });

    const profile = await readProfileRow(tx, tenantId);
    const settings = parseRecoverySettings(profile?.recoverySettings);
    // "Closed" callers get a reply only when the business asked for that.
    if (call.afterHours === true && !settings.replyAfterHours) return 'recovered';

    const [tenant] = await tx
      .select({ name: tenants.name })
      .from(tenants)
      .where(eq(tenants.id, tenantId));
    const template =
      call.afterHours === true ? settings.afterHoursTemplate : settings.missedCallTemplate;
    const wording = (text: string) =>
      `${renderTemplate(text, { business: tenant?.name ?? 'us' })} ${OPT_OUT_FOOTER}`;
    const channel: Channel = 'sms';
    const conversationId = await findOrCreateConversation(
      tx,
      tenantId,
      { phoneNumberId: number.id, contactId, channel, address: call.fromNumber },
      now,
    );
    await queueMessage(
      deps,
      tx,
      tenantId,
      {
        conversationId,
        contactId,
        channel,
        to: call.fromNumber,
        number,
        body: wording(template),
        // Sent the next morning, "we are closed right now" would no longer be true.
        deferredBody: wording(settings.missedCallTemplate),
        purpose: 'missed_call_reply',
        idempotencyKey: `missed-call:${callId}`,
        callId,
        triggeredAt: call.endedAt ?? now,
      },
      now,
    );
    return 'recovered';
  });
}

// ---- Reading calls ----

const cursorSchema = z.object({ t: z.iso.datetime(), id: z.uuid() });

function selectCalls(tx: Tx, tenantId: string) {
  return tx
    .select({
      call: calls,
      numberLabel: phoneNumbers.label,
      contactName: contacts.name,
      replyStatus: messages.status,
      replyBlockedReason: messages.blockedReason,
    })
    .from(calls)
    .leftJoin(
      phoneNumbers,
      and(eq(phoneNumbers.tenantId, tenantId), eq(phoneNumbers.id, calls.phoneNumberId)),
    )
    .leftJoin(contacts, and(eq(contacts.tenantId, tenantId), eq(contacts.id, calls.contactId)))
    .leftJoin(
      messages,
      and(
        eq(messages.tenantId, tenantId),
        eq(messages.callId, calls.id),
        eq(messages.purpose, 'missed_call_reply'),
      ),
    );
}

type CallJoin = Awaited<ReturnType<typeof selectCalls>>[number];

const toCall = (row: CallJoin): Call => ({
  id: row.call.id,
  status: row.call.status,
  fromNumber: row.call.fromNumber,
  toNumber: row.call.toNumber,
  numberLabel: row.numberLabel,
  contactId: row.call.contactId,
  contactName: row.contactName,
  leadId: row.call.leadId,
  afterHours: row.call.afterHours,
  durationSeconds: row.call.durationSeconds,
  reply: row.replyStatus
    ? { status: row.replyStatus, blockedReason: row.replyBlockedReason }
    : null,
  isTest: row.call.isTest,
  startedAt: row.call.startedAt.toISOString(),
});

export async function listCalls(
  deps: MessagingDeps,
  actor: TenantActor,
  query: { status?: CallStatus | undefined; limit: number; cursor?: string | undefined },
): Promise<{ items: Call[]; nextCursor: string | null }> {
  const cursor = query.cursor ? decodeCursor(query.cursor, cursorSchema) : null;
  if (query.cursor && !cursor) throw badRequest('The cursor is not valid');
  const rows = await withTenant(deps.db, actor.tenantId, (tx) =>
    selectCalls(tx, actor.tenantId)
      .where(
        and(
          eq(calls.tenantId, actor.tenantId),
          query.status ? eq(calls.status, query.status) : undefined,
          cursor
            ? or(
                sql`${calls.startedAt} < ${cursor.t}::timestamptz`,
                and(
                  sql`${calls.startedAt} = ${cursor.t}::timestamptz`,
                  sql`${calls.id} < ${cursor.id}::uuid`,
                ),
              )
            : undefined,
        ),
      )
      .orderBy(desc(calls.startedAt), desc(calls.id))
      .limit(query.limit + 1),
  );
  const hasMore = rows.length > query.limit;
  const visible = hasMore ? rows.slice(0, query.limit) : rows;
  const last = visible.at(-1);
  return {
    items: visible.map(toCall),
    nextCursor:
      hasMore && last
        ? encodeCursor({ t: last.call.startedAt.toISOString(), id: last.call.id })
        : null,
  };
}

export async function getCall(
  deps: MessagingDeps,
  actor: TenantActor,
  callId: string,
): Promise<CallDetail> {
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    const [row] = await selectCalls(tx, actor.tenantId)
      .where(and(eq(calls.tenantId, actor.tenantId), eq(calls.id, callId)))
      .limit(1);
    if (!row) throw notFound('Call');
    const sent = await tx
      .select({ message: messages, channel: conversations.channel })
      .from(messages)
      .innerJoin(
        conversations,
        and(
          eq(conversations.tenantId, actor.tenantId),
          eq(conversations.id, messages.conversationId),
        ),
      )
      .where(and(eq(messages.tenantId, actor.tenantId), eq(messages.callId, callId)))
      .orderBy(messages.createdAt);
    const list: Message[] = sent.map(({ message, channel }) => ({
      id: message.id,
      direction: message.direction,
      channel,
      body: message.body,
      purpose: message.purpose,
      status: message.status,
      blockedReason: message.blockedReason,
      sendLatencyMs: message.sendLatencyMs,
      createdAt: message.createdAt.toISOString(),
      sentAt: message.sentAt ? message.sentAt.toISOString() : null,
    }));
    return { call: toCall(row), messages: list };
  });
}

// ---- Opt-outs ----

type SuppressionRow = typeof suppressions.$inferSelect;
const toSuppression = (row: SuppressionRow) => ({
  id: row.id,
  channel: row.channel,
  address: row.address,
  reason: row.reason,
  createdAt: row.createdAt.toISOString(),
});

export async function listSuppressions(deps: MessagingDeps, actor: TenantActor) {
  const rows = await withTenant(deps.db, actor.tenantId, (tx) =>
    tx
      .select()
      .from(suppressions)
      .where(and(eq(suppressions.tenantId, actor.tenantId), isNull(suppressions.liftedAt)))
      .orderBy(desc(suppressions.createdAt))
      .limit(500),
  );
  return rows.map(toSuppression);
}

/** A team member records that a customer asked not to be messaged. */
export async function addSuppression(
  deps: MessagingDeps,
  actor: TenantActor,
  input: { channel: Channel; address: string },
) {
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    const [row] = await tx
      .insert(suppressions)
      .values({
        id: newId(),
        tenantId: actor.tenantId,
        channel: input.channel,
        address: input.address,
        reason: 'manual',
        createdAt: clock(deps),
      })
      .onConflictDoNothing()
      .returning();
    if (!row) throw conflict('This number is already opted out');
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'suppression.added',
      targetType: 'suppression',
      targetId: row.id,
      metadata: { channel: input.channel },
    });
    return toSuppression(row);
  });
}

/**
 * Removes an opt-out. Only for one a team member added by mistake: a customer who texted STOP
 * opts back in by texting START, not by a decision of the business.
 */
export async function liftSuppression(
  deps: MessagingDeps,
  actor: TenantActor,
  suppressionId: string,
): Promise<void> {
  await withTenant(deps.db, actor.tenantId, async (tx) => {
    const [row] = await tx
      .select()
      .from(suppressions)
      .where(
        and(
          eq(suppressions.tenantId, actor.tenantId),
          eq(suppressions.id, suppressionId),
          isNull(suppressions.liftedAt),
        ),
      )
      .limit(1);
    if (!row) throw notFound('Opt-out');
    if (row.reason !== 'manual') {
      throw conflict(
        'The customer opted out themselves. Only they can opt back in, by replying START.',
      );
    }
    await tx
      .update(suppressions)
      .set({ liftedAt: clock(deps) })
      .where(and(eq(suppressions.tenantId, actor.tenantId), eq(suppressions.id, suppressionId)));
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'suppression.lifted',
      targetType: 'suppression',
      targetId: suppressionId,
    });
  });
}
