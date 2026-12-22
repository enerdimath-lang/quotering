import {
  and,
  asc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  newId,
  schema,
  withTenant,
  type Tx,
} from '@quotering/db';
import {
  NOTIFICATION_EVENT_LABELS,
  type NotificationEvent,
  type TenantRole,
} from '@quotering/shared';
import { ChannelError } from '../channels/types';
import { recordAudit } from '../identity/audit';
import { clock } from '../identity/context';
import type { Mailer } from '../identity/mailer';
import { emergencyCallOutJob, staffEmailJob, staffTextJob } from '../jobRegistry';
import { availableChannels, parseRecoverySettings, type MessagingDeps } from '../messaging/numbers';
import {
  parseEmergencySettings,
  parseNotificationSettings,
  readProfileRow,
} from '../setup/profile';

/**
 * Telling the business's own people that something needs them: an email or text per event, and for
 * reported danger a call-out that works through the emergency contacts until somebody responds.
 */

const {
  appointments,
  contacts,
  conversations,
  emergencyAlerts,
  leads,
  memberships,
  phoneNumbers,
  quotes,
  suppressions,
  tenants,
  users,
} = schema;

export interface StaffAlertDeps extends MessagingDeps {
  mailer: Mailer;
  webOrigin: string;
}

/** What the event is about. Ids only: the wording is made when the message goes out. */
export interface StaffEventRef {
  conversationId?: string | null;
  leadId?: string | null;
  appointmentId?: string | null;
  quoteId?: string | null;
}

const ROLES: Record<'owners' | 'owners_and_managers' | 'office', TenantRole[]> = {
  owners: ['owner'],
  owners_and_managers: ['owner', 'admin'],
  office: ['owner', 'admin', 'dispatcher'],
};
/** The list of emergency contacts is worked through this many times. */
const CALL_OUT_ROUNDS = 2;
const ACKNOWLEDGE_WITHIN_MS = 24 * 60 * 60 * 1000;
const STALE_ALERT_MS = 60 * 60 * 1000;

const refOf = (ref: StaffEventRef) => ({
  conversationId: ref.conversationId ?? null,
  leadId: ref.leadId ?? null,
  appointmentId: ref.appointmentId ?? null,
  quoteId: ref.quoteId ?? null,
});

/**
 * Queues the notifications a business chose for an event, in the caller's transaction. An
 * emergency always reaches the owners by email, whatever is switched off: the customer has been
 * told that someone was alerted.
 */
export async function notifyStaff(
  deps: Pick<MessagingDeps, 'jobs'>,
  tx: Tx,
  tenantId: string,
  event: NotificationEvent,
  ref: StaffEventRef,
): Promise<void> {
  const profile = await readProfileRow(tx, tenantId);
  const settings = parseNotificationSettings(profile?.notificationSettings);
  const channels = settings.events[event];
  const roles = channels.email
    ? ROLES[settings.recipients]
    : event === 'emergency'
      ? ROLES.owners
      : [];
  if (roles.length > 0) {
    const people = await tx
      .select({ membershipId: memberships.id })
      .from(memberships)
      .where(
        and(
          eq(memberships.tenantId, tenantId),
          eq(memberships.status, 'active'),
          inArray(memberships.role, roles),
        ),
      );
    for (const { membershipId } of people) {
      await deps.jobs.enqueue(
        staffEmailJob,
        { tenantId, event, membershipId, ...refOf(ref) },
        { tx },
      );
    }
  }
  const emergency = parseEmergencySettings(profile?.emergencySettings);
  // The call-out already texts the contacts, one after another.
  const calledOut = event === 'emergency' && emergency.enabled;
  if (channels.sms && emergency.contacts.length > 0 && !calledOut) {
    await deps.jobs.enqueue(staffTextJob, { tenantId, event, ...refOf(ref) }, { tx });
  }
}

/** The customer's name and the page to open, for one event. */
async function describe(tx: Tx, tenantId: string, ref: StaffEventRef, webOrigin: string) {
  const [conversation] = ref.conversationId
    ? await tx
        .select({ contactId: conversations.contactId })
        .from(conversations)
        .where(and(eq(conversations.tenantId, tenantId), eq(conversations.id, ref.conversationId)))
    : [];
  const [lead] = ref.leadId
    ? await tx
        .select({ contactId: leads.contactId })
        .from(leads)
        .where(and(eq(leads.tenantId, tenantId), eq(leads.id, ref.leadId)))
    : [];
  const [visit] = ref.appointmentId
    ? await tx
        .select({ contactId: appointments.contactId })
        .from(appointments)
        .where(and(eq(appointments.tenantId, tenantId), eq(appointments.id, ref.appointmentId)))
    : [];
  const [quote] = ref.quoteId
    ? await tx
        .select({ contactId: quotes.contactId })
        .from(quotes)
        .where(and(eq(quotes.tenantId, tenantId), eq(quotes.id, ref.quoteId)))
    : [];
  const contactId = (conversation ?? lead ?? visit ?? quote)?.contactId;
  const [contact] = contactId
    ? await tx
        .select({ name: contacts.name })
        .from(contacts)
        .where(and(eq(contacts.tenantId, tenantId), eq(contacts.id, contactId)))
    : [];
  const page = ref.appointmentId
    ? `calendar/${ref.appointmentId}`
    : ref.quoteId
      ? `quotes/${ref.quoteId}`
      : ref.conversationId
        ? `inbox/${ref.conversationId}`
        : ref.leadId
          ? `leads/${ref.leadId}`
          : 'inbox';
  return { customer: contact?.name ?? 'A customer', link: `${webOrigin}/t/${tenantId}/${page}` };
}

async function activeTenant(tx: Tx, tenantId: string): Promise<{ name: string } | null> {
  const [tenant] = await tx
    .select({ name: tenants.name, status: tenants.status })
    .from(tenants)
    .where(eq(tenants.id, tenantId));
  return tenant?.status === 'active' ? tenant : null;
}

export type StaffJobOutcome = 'sent' | 'skipped';

/** Emails one team member about one event. */
export async function sendStaffEmail(
  deps: StaffAlertDeps,
  job: { tenantId: string; event: NotificationEvent; membershipId: string } & StaffEventRef,
): Promise<StaffJobOutcome> {
  const { tenantId, event } = job;
  const mail = await withTenant(deps.db, tenantId, async (tx) => {
    const tenant = await activeTenant(tx, tenantId);
    const [person] = await tx
      .select({ email: users.email, verifiedAt: users.emailVerifiedAt, status: users.status })
      .from(memberships)
      .innerJoin(users, eq(users.id, memberships.userId))
      .where(
        and(
          eq(memberships.tenantId, tenantId),
          eq(memberships.id, job.membershipId),
          eq(memberships.status, 'active'),
        ),
      );
    if (!tenant || person?.status !== 'active') return null;
    // An address nobody confirmed may belong to a stranger. Only an emergency is worth that.
    if (!person.verifiedAt && event !== 'emergency') return null;
    const { customer, link } = await describe(tx, tenantId, job, deps.webOrigin);
    const label = event === 'emergency' ? 'Possible emergency' : NOTIFICATION_EVENT_LABELS[event];
    return {
      to: person.email,
      subject: `${label}: ${customer}`.replace(/[\r\n]+/g, ' ').slice(0, 150),
      text: `${label} at ${tenant.name}.\n\nCustomer: ${customer}\nOpen: ${link}\n\nChange what you are told about under Setup, Emergencies and alerts.\n\nQuoteRing`,
    };
  });
  if (!mail) return 'skipped';
  await deps.mailer.send(mail);
  return 'sent';
}

/**
 * Texts one of the business's own people from its own number. In test mode only its test numbers
 * are reached, as for customers. Fails only when trying again may help.
 */
async function textStaff(
  deps: MessagingDeps,
  tenantId: string,
  to: string,
  body: string,
): Promise<StaffJobOutcome> {
  const from = await withTenant(deps.db, tenantId, async (tx) => {
    if (!(await activeTenant(tx, tenantId))) return null;
    const profile = await readProfileRow(tx, tenantId);
    const { testRecipients } = parseRecoverySettings(profile?.recoverySettings);
    if ((profile?.mode ?? 'test') !== 'live' && !testRecipients.includes(to)) return null;
    if (!availableChannels(profile?.country ?? null, false).includes('sms')) return null;
    const [stopped] = await tx
      .select({ id: suppressions.id })
      .from(suppressions)
      .where(
        and(
          eq(suppressions.tenantId, tenantId),
          eq(suppressions.channel, 'sms'),
          eq(suppressions.address, to),
          isNull(suppressions.liftedAt),
        ),
      )
      .limit(1);
    if (stopped) return null;
    const [number] = await tx
      .select({ number: phoneNumbers.number })
      .from(phoneNumbers)
      .where(
        and(
          eq(phoneNumbers.tenantId, tenantId),
          eq(phoneNumbers.smsEnabled, true),
          isNotNull(phoneNumbers.approvedAt),
        ),
      )
      .orderBy(asc(phoneNumbers.createdAt))
      .limit(1);
    return number?.number ?? null;
  });
  if (!from || from === to) return 'skipped';
  try {
    await deps.sender.send({ channel: 'sms', from, to, body });
    return 'sent';
  } catch (error) {
    // Being told twice is better than not at all, so an unknown outcome is tried again too.
    if (error instanceof ChannelError && error.outcome === 'not_sent' && !error.retryable) {
      return 'skipped';
    }
    throw error;
  }
}

/** Texts the first emergency contact about one event. */
export async function sendStaffText(
  deps: StaffAlertDeps,
  job: { tenantId: string; event: NotificationEvent } & StaffEventRef,
): Promise<StaffJobOutcome> {
  const { tenantId, event } = job;
  const message = await withTenant(deps.db, tenantId, async (tx) => {
    const tenant = await activeTenant(tx, tenantId);
    const profile = await readProfileRow(tx, tenantId);
    const to = parseEmergencySettings(profile?.emergencySettings).contacts[0]?.phone;
    if (!tenant || !to) return null;
    const { customer, link } = await describe(tx, tenantId, job, deps.webOrigin);
    return {
      to,
      body: `${tenant.name}: ${NOTIFICATION_EVENT_LABELS[event].toLowerCase()}, ${customer}. ${link}`,
    };
  });
  return message ? textStaff(deps, tenantId, message.to, message.body) : 'skipped';
}

// ---- Emergencies ----

/** Alerts the business to reported danger: the notifications it chose, and the call-out. */
export async function raiseEmergency(
  deps: Pick<MessagingDeps, 'jobs'>,
  tx: Tx,
  tenantId: string,
  conversationId: string,
  now: Date,
): Promise<void> {
  // A call-out that ended long ago without an answer must not stand in the way of a new one.
  await tx
    .update(emergencyAlerts)
    .set({ acknowledgedAt: now })
    .where(
      and(
        eq(emergencyAlerts.tenantId, tenantId),
        eq(emergencyAlerts.conversationId, conversationId),
        isNull(emergencyAlerts.acknowledgedAt),
        lt(emergencyAlerts.createdAt, new Date(now.getTime() - STALE_ALERT_MS)),
      ),
    );
  const [alert] = await tx
    .insert(emergencyAlerts)
    .values({ id: newId(), tenantId, conversationId, createdAt: now })
    .onConflictDoNothing()
    .returning({ id: emergencyAlerts.id });
  if (!alert) return;
  await notifyStaff(deps, tx, tenantId, 'emergency', { conversationId });
  const profile = await readProfileRow(tx, tenantId);
  const settings = parseEmergencySettings(profile?.emergencySettings);
  if (settings.enabled && settings.contacts.length > 0) {
    await deps.jobs.enqueue(emergencyCallOutJob, { tenantId, alertId: alert.id, step: 0 }, { tx });
  }
}

export type CallOutOutcome = 'sent' | 'unreachable' | 'acknowledged' | 'skipped' | 'exhausted';

/**
 * Texts the next emergency contact, and queues the one after. Stops as soon as a contact answers
 * or someone deals with the conversation in the inbox.
 */
export async function runEmergencyCallOut(
  deps: StaffAlertDeps,
  job: { tenantId: string; alertId: string; step: number },
  context: { attempt: number } = { attempt: 0 },
): Promise<CallOutOutcome> {
  const { tenantId, alertId, step } = job;
  const prepared = await withTenant(deps.db, tenantId, async (tx) => {
    const now = clock(deps);
    const [row] = await tx
      .select({ alert: emergencyAlerts, needsReview: conversations.needsReview })
      .from(emergencyAlerts)
      .innerJoin(
        conversations,
        and(
          eq(conversations.tenantId, tenantId),
          eq(conversations.id, emergencyAlerts.conversationId),
        ),
      )
      .where(and(eq(emergencyAlerts.tenantId, tenantId), eq(emergencyAlerts.id, alertId)))
      .for('update', { of: emergencyAlerts });
    const tenant = await activeTenant(tx, tenantId);
    if (!row || !tenant) return 'skipped' as const;
    if (row.alert.acknowledgedAt) return 'acknowledged' as const;
    if (!row.needsReview) {
      await tx
        .update(emergencyAlerts)
        .set({ acknowledgedAt: now })
        .where(and(eq(emergencyAlerts.tenantId, tenantId), eq(emergencyAlerts.id, alertId)));
      return 'acknowledged' as const;
    }
    const profile = await readProfileRow(tx, tenantId);
    const settings = parseEmergencySettings(profile?.emergencySettings);
    const total = settings.enabled ? settings.contacts.length * CALL_OUT_ROUNDS : 0;
    const contact = settings.contacts[step % Math.max(1, settings.contacts.length)];
    if (step >= total || !contact) return 'exhausted' as const;
    if (row.alert.nextStep > step) {
      // Already moved on. Only a retry of this very step sends again.
      if (context.attempt === 0) return 'skipped' as const;
    } else {
      await tx
        .update(emergencyAlerts)
        .set({ nextStep: step + 1 })
        .where(and(eq(emergencyAlerts.tenantId, tenantId), eq(emergencyAlerts.id, alertId)));
      await deps.jobs.enqueue(
        emergencyCallOutJob,
        { tenantId, alertId, step: step + 1 },
        { tx, startAfter: new Date(now.getTime() + settings.escalateAfterMinutes * 60_000) },
      );
    }
    const { customer, link } = await describe(
      tx,
      tenantId,
      { conversationId: row.alert.conversationId },
      deps.webOrigin,
    );
    return {
      to: contact.phone,
      body: `${tenant.name}: possible EMERGENCY reported by ${customer}. Reply OK if you are taking this. ${link}`,
    };
  });
  if (typeof prepared === 'string') return prepared;
  const outcome = await textStaff(deps, tenantId, prepared.to, prepared.body);
  if (outcome === 'sent') return 'sent';
  // This person cannot be reached by text: do not wait for an answer.
  await deps.jobs.enqueue(emergencyCallOutJob, { tenantId, alertId, step: step + 1 });
  return 'unreachable';
}

const TAKING_IT = /^\W*(ok|okay|yes|yep|on it|taking it|got it|mine)\b/i;

/**
 * An emergency contact answered the call-out. True when the text was that answer, so it is not
 * treated as a customer's message.
 */
export async function acknowledgeEmergency(
  tx: Tx,
  tenantId: string,
  from: string,
  body: string,
  now: Date,
): Promise<boolean> {
  if (!TAKING_IT.test(body)) return false;
  const profile = await readProfileRow(tx, tenantId);
  const contact = parseEmergencySettings(profile?.emergencySettings).contacts.find(
    (candidate) => candidate.phone === from,
  );
  if (!contact) return false;
  const taken = await tx
    .update(emergencyAlerts)
    .set({ acknowledgedAt: now, acknowledgedBy: contact.name })
    .where(
      and(
        eq(emergencyAlerts.tenantId, tenantId),
        isNull(emergencyAlerts.acknowledgedAt),
        gte(emergencyAlerts.createdAt, new Date(now.getTime() - ACKNOWLEDGE_WITHIN_MS)),
      ),
    )
    .returning({ id: emergencyAlerts.id });
  for (const alert of taken) {
    await recordAudit(tx, {
      tenantId,
      actorUserId: null,
      action: 'emergency.acknowledged',
      targetType: 'emergency_alert',
      targetId: alert.id,
      metadata: {},
    });
  }
  return taken.length > 0;
}
