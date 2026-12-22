import {
  aliasedTable,
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  lt,
  ne,
  newId,
  schema,
  sql,
  withTenant,
  type Tx,
} from '@quotering/db';
import {
  addDays,
  availableSlots,
  isFree,
  POLICY_REASON_LABELS,
  schedulingSettingsSchema,
  withinOpeningHours,
  zonedInstant,
  type Appointment,
  type AppointmentDetail,
  type AppointmentStatus,
  type BusySpan,
  type CreateAppointmentRequest,
  type PolicyReason,
  type Schedule,
  type SchedulingSettings,
} from '@quotering/shared';
import type { z } from 'zod';
import type { schedulingSettingsResponseSchema, slotListSchema } from '@quotering/shared';
import { buildBrief } from '../ai/turn';
import { conflict, notFound, ruleViolation } from '../errors';
import { recordAudit } from '../identity/audit';
import { recordOutboundEvent } from '../integrations/events';
import { clock } from '../identity/context';
import type { TenantActor } from '../identity/tenants';
import { parseReviewSettings } from '../growth/reviews';
import { calendarSyncJob, reminderJob, reviewRequestJob } from '../jobRegistry';
import { lockKey } from '../leads/intake';
import type { MessagingDeps } from '../messaging/numbers';
import { loadServices } from '../setup/catalogue';
import { checkServiceAreaIn, loadSchedule } from '../setup/coverage';
import { readProfileRow } from '../setup/profile';
import type { CalendarProvider } from './calendar';
import { textCustomer } from './notify';

const {
  appointments,
  businessProfiles,
  calendarConnections,
  consentRecords,
  contactIdentities,
  contacts,
  conversations,
  leads,
  memberServices,
  memberships,
  qualificationStates,
  services,
  timelineEvents,
  users,
} = schema;

export interface SchedulingDeps extends MessagingDeps {
  /** The external calendar service, or null when the server has no credentials for one. */
  calendar: CalendarProvider | null;
  /** Key for stored calendar credentials. Present whenever `calendar` is. */
  credentialsKey: Buffer | null;
}

const MINUTE = 60_000;
type AppointmentRow = typeof appointments.$inferSelect;

// ---- Settings ----

export function parseSchedulingSettings(stored: unknown): SchedulingSettings {
  const parsed = schedulingSettingsSchema.safeParse(stored ?? {});
  return parsed.success ? parsed.data : schedulingSettingsSchema.parse({});
}

type SettingsResponse = z.infer<typeof schedulingSettingsResponseSchema>;

export async function getSchedulingSettings(
  deps: SchedulingDeps,
  actor: TenantActor,
): Promise<SettingsResponse> {
  return withTenant(deps.db, actor.tenantId, async (tx) =>
    parseSchedulingSettings((await readProfileRow(tx, actor.tenantId))?.schedulingSettings),
  );
}

export async function saveSchedulingSettings(
  deps: SchedulingDeps,
  actor: TenantActor,
  input: SchedulingSettings,
): Promise<SettingsResponse> {
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    await tx
      .insert(businessProfiles)
      .values({ tenantId: actor.tenantId, schedulingSettings: input })
      .onConflictDoUpdate({
        target: businessProfiles.tenantId,
        set: { schedulingSettings: input, updatedAt: clock(deps) },
      });
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'scheduling.settings_changed',
      targetType: 'tenant',
      targetId: actor.tenantId,
      metadata: {},
    });
    return input;
  });
}

// ---- Technicians and their time ----

interface Technician {
  id: string;
  name: string;
  /** Services this person is marked as able to carry out. */
  serviceIds: string[];
}

/** Active team members who do visits: technicians, and anyone given a skill. */
async function loadTechnicians(tx: Tx, tenantId: string): Promise<Technician[]> {
  const members = await tx
    .select({ id: memberships.id, role: memberships.role, name: users.name })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .where(and(eq(memberships.tenantId, tenantId), eq(memberships.status, 'active')))
    .orderBy(asc(users.name), asc(memberships.id));
  const skills = await tx
    .select({ membershipId: memberServices.membershipId, serviceId: memberServices.serviceId })
    .from(memberServices)
    .where(eq(memberServices.tenantId, tenantId));
  return members
    .map((member) => ({
      id: member.id,
      name: member.name,
      role: member.role,
      serviceIds: skills
        .filter((skill) => skill.membershipId === member.id)
        .map((skill) => skill.serviceId),
    }))
    .filter((member) => member.role === 'technician' || member.serviceIds.length > 0)
    .map(({ id, name, serviceIds }) => ({ id, name, serviceIds }));
}

/** Scheduled visits of the given technicians that touch a span, widest buffer included. */
async function loadBusy(
  tx: Tx,
  tenantId: string,
  technicianIds: string[],
  span: BusySpan,
  exceptAppointmentId?: string,
): Promise<Map<string, BusySpan[]>> {
  const busy = new Map<string, BusySpan[]>(technicianIds.map((id) => [id, []]));
  if (technicianIds.length === 0) return busy;
  const rows = await tx
    .select({
      technician: appointments.technicianMembershipId,
      startsAt: appointments.startsAt,
      endsAt: appointments.endsAt,
    })
    .from(appointments)
    .where(
      and(
        eq(appointments.tenantId, tenantId),
        eq(appointments.status, 'scheduled'),
        inArray(appointments.technicianMembershipId, technicianIds),
        lt(appointments.startsAt, span.endsAt),
        gt(appointments.endsAt, span.startsAt),
        exceptAppointmentId ? ne(appointments.id, exceptAppointmentId) : undefined,
      ),
    );
  for (const row of rows) {
    if (row.technician)
      busy.get(row.technician)?.push({ startsAt: row.startsAt, endsAt: row.endsAt });
  }
  return busy;
}

const pad = (span: BusySpan, minutes: number): BusySpan => ({
  startsAt: new Date(span.startsAt.getTime() - minutes * MINUTE),
  endsAt: new Date(span.endsAt.getTime() + minutes * MINUTE),
});

// ---- Offering times ----

type SlotList = z.infer<typeof slotListSchema>;

export async function listSlots(
  deps: SchedulingDeps,
  actor: TenantActor,
  query: {
    serviceId?: string | undefined;
    from: string;
    days: number;
    technicianId?: string | undefined;
    durationMinutes?: number | undefined;
  },
): Promise<SlotList> {
  const now = clock(deps);
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    const profile = await readProfileRow(tx, actor.tenantId);
    const settings = parseSchedulingSettings(profile?.schedulingSettings);
    const schedule = await loadSchedule(tx, actor.tenantId);
    const [service] = query.serviceId
      ? await loadServices(tx, actor.tenantId, query.serviceId)
      : [];
    if (query.serviceId && !service) throw notFound('Service');
    const durationMinutes =
      query.durationMinutes ?? service?.durationMinutes ?? settings.defaultDurationMinutes;

    const everyone = await loadTechnicians(tx, actor.tenantId);
    const able = everyone.filter(
      (technician) =>
        (!service || technician.serviceIds.includes(service.id)) &&
        (!query.technicianId || technician.id === query.technicianId),
    );
    const technicians = able.map(({ id, name }) => ({ membershipId: id, name }));
    if (!schedule) return { timeZone: null, durationMinutes, slots: [], technicians };

    const toDate = addDays(query.from, query.days - 1);
    const rangeStart = zonedInstant(schedule.timeZone, query.from, 0) ?? now;
    const rangeEnd = new Date(
      (zonedInstant(schedule.timeZone, toDate, 0) ?? now).getTime() + 26 * 60 * MINUTE,
    );
    const busy = await loadBusy(
      tx,
      actor.tenantId,
      able.map((technician) => technician.id),
      pad({ startsAt: rangeStart, endsAt: rangeEnd }, settings.bufferMinutes),
    );
    const slots = availableSlots({
      schedule,
      fromDate: query.from,
      toDate,
      durationMinutes,
      slotMinutes: settings.slotMinutes,
      bufferMinutes: settings.bufferMinutes,
      earliest: new Date(now.getTime() + settings.minNoticeMinutes * MINUTE),
      latest: new Date(now.getTime() + settings.maxDaysAhead * 24 * 60 * MINUTE),
      technicians: able.map((technician) => ({
        id: technician.id,
        busy: busy.get(technician.id) ?? [],
      })),
    });
    return {
      timeZone: schedule.timeZone,
      durationMinutes,
      slots: slots.map((slot) => ({
        startsAt: slot.startsAt.toISOString(),
        endsAt: slot.endsAt.toISOString(),
        technicianIds: slot.technicianIds,
      })),
      technicians,
    };
  });
}

// ---- Reading appointments ----

function selectAppointments(tx: Tx, tenantId: string) {
  const technician = aliasedTable(memberships, 'technician');
  const technicianUser = aliasedTable(users, 'technician_user');
  return tx
    .select({
      appointment: appointments,
      contactName: contacts.name,
      serviceName: services.name,
      technicianName: technicianUser.name,
    })
    .from(appointments)
    .innerJoin(
      contacts,
      and(eq(contacts.tenantId, tenantId), eq(contacts.id, appointments.contactId)),
    )
    .leftJoin(
      services,
      and(eq(services.tenantId, tenantId), eq(services.id, appointments.serviceId)),
    )
    .leftJoin(
      technician,
      and(
        eq(technician.tenantId, tenantId),
        eq(technician.id, appointments.technicianMembershipId),
      ),
    )
    .leftJoin(technicianUser, eq(technicianUser.id, technician.userId));
}
type Row = Awaited<ReturnType<typeof selectAppointments>>[number];

const toAppointment = ({
  appointment,
  contactName,
  serviceName,
  technicianName,
}: Row): Appointment => ({
  id: appointment.id,
  status: appointment.status,
  leadId: appointment.leadId,
  contactId: appointment.contactId,
  contactName,
  serviceId: appointment.serviceId,
  serviceName,
  technicianMembershipId: appointment.technicianMembershipId,
  technicianName,
  startsAt: appointment.startsAt.toISOString(),
  endsAt: appointment.endsAt.toISOString(),
  timeZone: appointment.timeZone,
  address: appointment.address,
  postalCode: appointment.postalCode,
  notes: appointment.notes,
  isEmergency: appointment.isEmergency,
  policyReasons: appointment.policyReasons,
  syncStatus: appointment.syncStatus,
  cancelReason: appointment.cancelReason,
  createdAt: appointment.createdAt.toISOString(),
});

/** Whether the actor may see every appointment, or only their own visits. */
const seesAll = (_actor: TenantActor, canReadAll: boolean) => canReadAll;

async function readAppointment(
  tx: Tx,
  actor: TenantActor,
  appointmentId: string,
  canReadAll: boolean,
): Promise<Row> {
  const [row] = await selectAppointments(tx, actor.tenantId)
    .where(and(eq(appointments.tenantId, actor.tenantId), eq(appointments.id, appointmentId)))
    .limit(1);
  // Someone else's visit looks the same as one that does not exist.
  if (!row) throw notFound('Appointment');
  if (
    !seesAll(actor, canReadAll) &&
    row.appointment.technicianMembershipId !== actor.membershipId
  ) {
    throw notFound('Appointment');
  }
  return row;
}

export async function listAppointments(
  deps: SchedulingDeps,
  actor: TenantActor,
  query: {
    from: string;
    days: number;
    status?: AppointmentStatus | undefined;
    technicianId?: string | undefined;
  },
  canReadAll: boolean,
): Promise<Appointment[]> {
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    const profile = await readProfileRow(tx, actor.tenantId);
    const timeZone = profile?.timeZone ?? 'UTC';
    const start = zonedInstant(timeZone, query.from, 0) ?? new Date(`${query.from}T00:00:00Z`);
    const lastDay = addDays(query.from, query.days);
    const end = zonedInstant(timeZone, lastDay, 0) ?? new Date(`${lastDay}T00:00:00Z`);
    const technicianId = seesAll(actor, canReadAll) ? query.technicianId : actor.membershipId;
    const rows = await selectAppointments(tx, actor.tenantId)
      .where(
        and(
          eq(appointments.tenantId, actor.tenantId),
          lt(appointments.startsAt, end),
          gt(appointments.endsAt, start),
          query.status ? eq(appointments.status, query.status) : undefined,
          technicianId ? eq(appointments.technicianMembershipId, technicianId) : undefined,
        ),
      )
      .orderBy(asc(appointments.startsAt), asc(appointments.id))
      .limit(500);
    return rows.map(toAppointment);
  });
}

async function loadDetail(tx: Tx, tenantId: string, row: Row): Promise<AppointmentDetail> {
  const { appointment } = row;
  const identities = await tx
    .select({ kind: contactIdentities.kind, value: contactIdentities.value })
    .from(contactIdentities)
    .where(
      and(
        eq(contactIdentities.tenantId, tenantId),
        eq(contactIdentities.contactId, appointment.contactId),
      ),
    )
    .orderBy(asc(contactIdentities.createdAt));
  let request: string | null = null;
  let summary: string | null = null;
  let answers: Array<{ question: string; answer: string }> = [];
  if (appointment.leadId) {
    const [lead] = await tx
      .select({ message: leads.message })
      .from(leads)
      .where(and(eq(leads.tenantId, tenantId), eq(leads.id, appointment.leadId)))
      .limit(1);
    request = lead?.message ?? null;
    const [state] = await tx
      .select({ state: qualificationStates })
      .from(qualificationStates)
      .innerJoin(
        conversations,
        and(
          eq(conversations.tenantId, tenantId),
          eq(conversations.id, qualificationStates.conversationId),
        ),
      )
      .where(
        and(
          eq(qualificationStates.tenantId, tenantId),
          eq(conversations.leadId, appointment.leadId),
        ),
      )
      .limit(1);
    if (state) {
      const [service] = state.state.serviceId
        ? await loadServices(tx, tenantId, state.state.serviceId)
        : [];
      summary = state.state.summary;
      answers = buildBrief(state.state, service).answers;
    }
  }
  const visitNotes = await tx
    .select({
      id: timelineEvents.id,
      text: sql<string>`${timelineEvents.data}->>'text'`,
      authorName: users.name,
      createdAt: timelineEvents.createdAt,
    })
    .from(timelineEvents)
    .leftJoin(users, eq(users.id, timelineEvents.actorUserId))
    .where(
      and(
        eq(timelineEvents.tenantId, tenantId),
        eq(timelineEvents.contactId, appointment.contactId),
        eq(timelineEvents.type, 'note_added'),
        sql`${timelineEvents.data}->>'appointmentId' = ${appointment.id}`,
      ),
    )
    .orderBy(desc(timelineEvents.createdAt), desc(timelineEvents.id))
    .limit(100);
  return {
    appointment: toAppointment(row),
    visitNotes: visitNotes.map((item) => ({ ...item, createdAt: item.createdAt.toISOString() })),
    brief: {
      phone: identities.find((identity) => identity.kind === 'phone')?.value ?? null,
      email: identities.find((identity) => identity.kind === 'email')?.value ?? null,
      request,
      summary,
      answers,
    },
  };
}

export async function getAppointment(
  deps: SchedulingDeps,
  actor: TenantActor,
  appointmentId: string,
  canReadAll: boolean,
): Promise<AppointmentDetail> {
  return withTenant(deps.db, actor.tenantId, async (tx) =>
    loadDetail(tx, actor.tenantId, await readAppointment(tx, actor, appointmentId, canReadAll)),
  );
}

/**
 * Writes a note about a visit. It is listed with the visit and on the lead's timeline. A technician
 * can write one only for their own visits, and sees none of the lead's other notes.
 */
export async function addVisitNote(
  deps: SchedulingDeps,
  actor: TenantActor,
  appointmentId: string,
  text: string,
  canReadAll: boolean,
): Promise<AppointmentDetail> {
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    const row = await readAppointment(tx, actor, appointmentId, canReadAll);
    await tx.insert(timelineEvents).values({
      id: newId(),
      tenantId: actor.tenantId,
      contactId: row.appointment.contactId,
      leadId: row.appointment.leadId,
      type: 'note_added',
      actorUserId: actor.userId,
      data: { text, appointmentId },
      createdAt: clock(deps),
    });
    return loadDetail(tx, actor.tenantId, row);
  });
}

// ---- Rules ----

interface Proposal {
  startsAt: Date;
  endsAt: Date;
  serviceId: string | null;
  emergencyEligible: boolean;
  isEmergency: boolean;
  postalCode: string | null;
}

/** Everything about a requested time that is outside the business's rules. */
async function policyReasons(
  tx: Tx,
  tenantId: string,
  schedule: Schedule,
  settings: SchedulingSettings,
  proposal: Proposal,
  now: Date,
): Promise<PolicyReason[]> {
  const reasons: PolicyReason[] = [];
  // An emergency for a service marked for emergencies may be booked at any hour, at once.
  const urgent = proposal.isEmergency && proposal.emergencyEligible;
  if (!urgent && !withinOpeningHours(schedule, proposal.startsAt, proposal.endsAt)) {
    reasons.push('outside_hours');
  }
  if (!urgent && proposal.startsAt.getTime() < now.getTime() + settings.minNoticeMinutes * MINUTE) {
    reasons.push('short_notice');
  }
  if (proposal.startsAt.getTime() > now.getTime() + settings.maxDaysAhead * 24 * 60 * MINUTE) {
    reasons.push('too_far_ahead');
  }
  if (proposal.postalCode) {
    const area = await checkServiceAreaIn(tx, tenantId, { postalCode: proposal.postalCode });
    if (!area.covered && area.reason === 'outside') reasons.push('outside_area');
  }
  return reasons;
}

/**
 * Picks who does the visit and makes sure they are free. The technician's lock is held until the
 * transaction ends, so two requests for the same time are decided one after the other.
 */
async function claimTechnician(
  tx: Tx,
  tenantId: string,
  settings: SchedulingSettings,
  proposal: Proposal,
  wanted: string | null,
  exceptAppointmentId?: string,
): Promise<{ technicianId: string | null; skilled: boolean }> {
  const everyone = await loadTechnicians(tx, tenantId);
  const span = { startsAt: proposal.startsAt, endsAt: proposal.endsAt };
  const freeNow = async (id: string) => {
    await lockKey(tx, `technician:${id}`);
    const busy = await loadBusy(
      tx,
      tenantId,
      [id],
      pad(span, settings.bufferMinutes),
      exceptAppointmentId,
    );
    return isFree(busy.get(id) ?? [], span, settings.bufferMinutes);
  };
  const hasSkill = (technician: Technician) =>
    !proposal.serviceId || technician.serviceIds.includes(proposal.serviceId);

  if (wanted) {
    const technician = everyone.find((candidate) => candidate.id === wanted);
    if (!technician) throw notFound('Technician');
    if (!(await freeNow(technician.id))) {
      throw conflict(`${technician.name} already has a visit at that time`);
    }
    return { technicianId: technician.id, skilled: hasSkill(technician) };
  }
  const able = everyone.filter(hasSkill);
  if (able.length === 0) return { technicianId: null, skilled: false };
  for (const technician of able) {
    if (await freeNow(technician.id)) return { technicianId: technician.id, skilled: true };
  }
  throw conflict('No technician is free at that time');
}

/** The database's own refusal of a double booking, as the same answer the check gives. */
async function refusingOverlap<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    let cause: unknown = error;
    for (let depth = 0; depth < 4 && cause; depth += 1) {
      const { code, constraint } = cause as { code?: unknown; constraint?: unknown };
      if (code === '23P01' && constraint === 'appointments_no_double_booking') {
        throw conflict('That technician already has a visit at that time');
      }
      cause = (cause as { cause?: unknown }).cause;
    }
    throw error;
  }
}

const describeReasons = (reasons: PolicyReason[]) =>
  reasons.map((reason) => POLICY_REASON_LABELS[reason]).join(', ');

/** The date and time of a visit as the business's clock shows it, for messages to the customer. */
export function describeVisitTime(startsAt: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(startsAt);
}

// ---- After an appointment is scheduled, moved or cancelled ----

async function businessName(tx: Tx, tenantId: string): Promise<string> {
  const [tenant] = await tx
    .select({ name: schema.tenants.name })
    .from(schema.tenants)
    .where(eq(schema.tenants.id, tenantId));
  return tenant?.name ?? 'us';
}

/** Marks the appointment for the external calendar, when one is connected. */
async function queueSync(deps: SchedulingDeps, tx: Tx, tenantId: string, appointmentId: string) {
  const [connection] = await tx
    .select({ status: calendarConnections.status })
    .from(calendarConnections)
    .where(eq(calendarConnections.tenantId, tenantId))
    .limit(1);
  if (connection?.status !== 'connected') return;
  await tx
    .update(appointments)
    .set({ syncStatus: 'pending', syncAttempts: 0 })
    .where(and(eq(appointments.tenantId, tenantId), eq(appointments.id, appointmentId)));
  // In the same transaction as the change: the appointment and its calendar task exist together.
  await deps.jobs.enqueue(calendarSyncJob, { tenantId, appointmentId }, { tx });
}

async function announce(
  deps: SchedulingDeps,
  tx: Tx,
  tenantId: string,
  appointment: AppointmentRow,
  kind: 'booked' | 'moved' | 'on_hold' | 'cancelled',
  now: Date,
): Promise<void> {
  await queueSync(deps, tx, tenantId, appointment.id);
  if (!appointment.remindersConsent) return;
  const business = await businessName(tx, tenantId);
  const ends = kind === 'cancelled' || kind === 'on_hold';
  // What is called off is the time the customer knows, not one that was never confirmed to them.
  const startsAt = ends
    ? (appointment.announcedStartsAt ?? appointment.startsAt)
    : appointment.startsAt;
  const when = describeVisitTime(startsAt, appointment.timeZone);
  const body = {
    booked: `${business}: your appointment is booked for ${when}. Reply here if you need to change it.`,
    moved: `${business}: your appointment has moved to ${when}. Reply here if that does not suit you.`,
    on_hold: `${business}: your appointment on ${when} has to change. We will confirm the new time shortly. Reply here if you have questions.`,
    cancelled: `${business}: your appointment on ${when} has been cancelled. Reply here if you have questions.`,
  }[kind];
  // Numbered, so moving a visit back to an earlier time is still its own message.
  const announcements = appointment.announcements + 1;
  const sent = await textCustomer(deps, tx, tenantId, appointment.contactId, {
    body,
    idempotencyKey: `appointment:${appointment.id}:told:${announcements}`,
    now,
  });
  await tx
    .update(appointments)
    .set({
      announcements,
      ...(sent && sent.status !== 'blocked' && !ends ? { announcedStartsAt: startsAt } : {}),
    })
    .where(and(eq(appointments.tenantId, tenantId), eq(appointments.id, appointment.id)));
  if (ends) return;
  const settings = parseSchedulingSettings(
    (await readProfileRow(tx, tenantId))?.schedulingSettings,
  );
  for (const hoursBefore of settings.reminderHoursBefore) {
    const at = new Date(appointment.startsAt.getTime() - hoursBefore * 60 * MINUTE);
    // A reminder that would already be late is not sent: the confirmation just went out.
    if (at <= now) continue;
    await deps.jobs.enqueue(
      reminderJob,
      {
        tenantId,
        appointmentId: appointment.id,
        hoursBefore,
        startsAt: appointment.startsAt.toISOString(),
      },
      { tx, startAfter: at },
    );
  }
}

async function note(
  tx: Tx,
  actor: TenantActor,
  appointment: Pick<AppointmentRow, 'id' | 'contactId' | 'leadId'>,
  type:
    | 'appointment_booked'
    | 'appointment_changed'
    | 'appointment_cancelled'
    | 'appointment_completed'
    | 'appointment_no_show',
  data: Record<string, unknown>,
  now: Date,
): Promise<void> {
  await tx.insert(timelineEvents).values({
    id: newId(),
    tenantId: actor.tenantId,
    contactId: appointment.contactId,
    leadId: appointment.leadId,
    type,
    actorUserId: actor.userId,
    data,
    createdAt: now,
  });
  await recordAudit(tx, {
    tenantId: actor.tenantId,
    actorUserId: actor.userId,
    action: type.replace('appointment_', 'appointment.'),
    targetType: 'appointment',
    targetId: appointment.id,
    metadata: {},
  });
}

async function fetchRow(tx: Tx, tenantId: string, appointmentId: string): Promise<Row> {
  const [row] = await selectAppointments(tx, tenantId)
    .where(and(eq(appointments.tenantId, tenantId), eq(appointments.id, appointmentId)))
    .limit(1);
  if (!row) throw notFound('Appointment');
  return row;
}

// ---- Booking ----

/**
 * Books a visit for a lead. Everything is checked inside one transaction that holds the
 * technician's lock: of two requests for the same technician and time, exactly one succeeds.
 *
 * A time outside the business's rules is refused, or held for a person to approve, as the
 * business chose. A technician who is not free is always a refusal.
 */
export async function createAppointment(
  deps: SchedulingDeps,
  actor: TenantActor,
  input: CreateAppointmentRequest,
): Promise<{ appointment: Appointment; created: boolean }> {
  const now = clock(deps);
  return refusingOverlap(() =>
    withTenant(deps.db, actor.tenantId, async (tx) => {
      await lockKey(tx, `appointment-key:${actor.tenantId}:${input.idempotencyKey}`);
      const [existing] = await tx
        .select({ id: appointments.id })
        .from(appointments)
        .where(
          and(
            eq(appointments.tenantId, actor.tenantId),
            eq(appointments.idempotencyKey, input.idempotencyKey),
          ),
        )
        .limit(1);
      if (existing) {
        return {
          appointment: toAppointment(await fetchRow(tx, actor.tenantId, existing.id)),
          created: false,
        };
      }

      const [lead] = await tx
        .select({
          id: leads.id,
          contactId: leads.contactId,
          postalCode: leads.postalCode,
          status: leads.status,
        })
        .from(leads)
        .where(and(eq(leads.tenantId, actor.tenantId), eq(leads.id, input.leadId)))
        .limit(1);
      if (!lead) throw notFound('Lead');
      const schedule = await loadSchedule(tx, actor.tenantId);
      if (!schedule) {
        throw ruleViolation('Set the business time zone and opening hours before booking');
      }
      const settings = parseSchedulingSettings(
        (await readProfileRow(tx, actor.tenantId))?.schedulingSettings,
      );
      const [service] = input.serviceId
        ? await loadServices(tx, actor.tenantId, input.serviceId)
        : [];
      if (input.serviceId && !service?.active) throw notFound('Service');

      const startsAt = new Date(input.startsAt);
      if (startsAt <= now) throw ruleViolation('Choose a time in the future');
      const minutes =
        input.durationMinutes ?? service?.durationMinutes ?? settings.defaultDurationMinutes;
      const proposal: Proposal = {
        startsAt,
        endsAt: new Date(startsAt.getTime() + minutes * MINUTE),
        serviceId: service?.id ?? null,
        emergencyEligible: service?.emergencyEligible ?? false,
        isEmergency: input.isEmergency,
        postalCode: input.postalCode ?? lead.postalCode,
      };

      const reasons = await policyReasons(tx, actor.tenantId, schedule, settings, proposal, now);
      const claim = await claimTechnician(
        tx,
        actor.tenantId,
        settings,
        proposal,
        input.technicianMembershipId,
      );
      if (!claim.skilled) reasons.push('no_skilled_technician');
      if (reasons.length > 0 && settings.outOfPolicy === 'refuse') {
        throw ruleViolation(`This time is outside the booking rules: ${describeReasons(reasons)}`);
      }
      const status: AppointmentStatus = reasons.length > 0 ? 'pending_approval' : 'scheduled';

      const id = newId();
      const [created] = await tx
        .insert(appointments)
        .values({
          id,
          tenantId: actor.tenantId,
          contactId: lead.contactId,
          leadId: lead.id,
          serviceId: proposal.serviceId,
          technicianMembershipId: claim.technicianId,
          status,
          startsAt: proposal.startsAt,
          endsAt: proposal.endsAt,
          timeZone: schedule.timeZone,
          address: input.address,
          postalCode: proposal.postalCode,
          notes: input.notes,
          isEmergency: input.isEmergency,
          policyReasons: reasons,
          remindersConsent: input.remindersConsent,
          idempotencyKey: input.idempotencyKey,
          createdByUserId: actor.userId,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      if (!created) throw new Error('Appointment could not be created');

      if (input.remindersConsent) {
        await tx.insert(consentRecords).values({
          id: newId(),
          tenantId: actor.tenantId,
          contactId: lead.contactId,
          purpose: 'contact',
          granted: true,
          source: 'booking',
          wording: 'Agreed to text messages about this appointment, recorded by staff.',
          recordedByUserId: actor.userId,
          createdAt: now,
        });
      }
      await note(
        tx,
        actor,
        created,
        'appointment_booked',
        { pending: status !== 'scheduled' },
        now,
      );
      if (status === 'scheduled') {
        if (lead.status === 'new' || lead.status === 'contacted' || lead.status === 'qualified') {
          await tx
            .update(leads)
            .set({ status: 'booked', updatedAt: now })
            .where(and(eq(leads.tenantId, actor.tenantId), eq(leads.id, lead.id)));
        }
        await bookedEvent(tx, actor.tenantId, created, now);
        await announce(deps, tx, actor.tenantId, created, 'booked', now);
      }
      return { appointment: toAppointment(await fetchRow(tx, actor.tenantId, id)), created: true };
    }),
  );
}

/** Tells the business's own systems that a visit now holds a technician's time. */
const bookedEvent = (tx: Tx, tenantId: string, row: AppointmentRow, now: Date) =>
  recordOutboundEvent(tx, {
    tenantId,
    type: 'appointment.booked',
    entityId: row.id,
    data: {
      appointmentId: row.id,
      leadId: row.leadId,
      startsAt: row.startsAt.toISOString(),
      isEmergency: row.isEmergency,
    },
    now,
  });

/** Runs one change to an appointment under its lock and returns it afterwards. */
async function change(
  deps: SchedulingDeps,
  actor: TenantActor,
  appointmentId: string,
  apply: (tx: Tx, row: AppointmentRow, now: Date) => Promise<void>,
): Promise<Appointment> {
  return refusingOverlap(() =>
    withTenant(deps.db, actor.tenantId, async (tx) => {
      await lockKey(tx, `appointment:${appointmentId}`);
      const row = await fetchRow(tx, actor.tenantId, appointmentId);
      await apply(tx, row.appointment, clock(deps));
      return toAppointment(await fetchRow(tx, actor.tenantId, appointmentId));
    }),
  );
}

async function proposalFor(
  tx: Tx,
  tenantId: string,
  row: AppointmentRow,
  startsAt: Date,
): Promise<Proposal> {
  const [service] = row.serviceId ? await loadServices(tx, tenantId, row.serviceId) : [];
  return {
    startsAt,
    endsAt: new Date(startsAt.getTime() + (row.endsAt.getTime() - row.startsAt.getTime())),
    serviceId: row.serviceId,
    emergencyEligible: service?.emergencyEligible ?? false,
    isEmergency: row.isEmergency,
    postalCode: row.postalCode,
  };
}

/** Moves a visit to another time, or another technician. The same rules as a new booking apply. */
export async function rescheduleAppointment(
  deps: SchedulingDeps,
  actor: TenantActor,
  appointmentId: string,
  input: { startsAt: string; technicianMembershipId: string | null },
): Promise<Appointment> {
  return change(deps, actor, appointmentId, async (tx, row, now) => {
    if (row.status !== 'scheduled' && row.status !== 'pending_approval') {
      throw ruleViolation('Only an upcoming appointment can be moved');
    }
    const startsAt = new Date(input.startsAt);
    if (startsAt <= now) throw ruleViolation('Choose a time in the future');
    const schedule = await loadSchedule(tx, actor.tenantId);
    if (!schedule) throw ruleViolation('Set the business time zone and opening hours first');
    const settings = parseSchedulingSettings(
      (await readProfileRow(tx, actor.tenantId))?.schedulingSettings,
    );
    const proposal = await proposalFor(tx, actor.tenantId, row, startsAt);
    const reasons = await policyReasons(tx, actor.tenantId, schedule, settings, proposal, now);
    const claim = await claimTechnician(
      tx,
      actor.tenantId,
      settings,
      proposal,
      input.technicianMembershipId ?? row.technicianMembershipId,
      row.id,
    );
    if (!claim.skilled) reasons.push('no_skilled_technician');
    if (reasons.length > 0 && settings.outOfPolicy === 'refuse') {
      throw ruleViolation(`This time is outside the booking rules: ${describeReasons(reasons)}`);
    }
    const status: AppointmentStatus = reasons.length > 0 ? 'pending_approval' : 'scheduled';
    const [updated] = await tx
      .update(appointments)
      .set({
        startsAt: proposal.startsAt,
        endsAt: proposal.endsAt,
        technicianMembershipId: claim.technicianId,
        status,
        policyReasons: reasons,
        timeZone: schedule.timeZone,
        updatedAt: now,
      })
      .where(and(eq(appointments.tenantId, actor.tenantId), eq(appointments.id, row.id)))
      .returning();
    if (!updated) throw notFound('Appointment');
    await note(tx, actor, row, 'appointment_changed', {}, now);
    const known = row.announcedStartsAt?.getTime() === updated.startsAt.getTime();
    if (status === 'scheduled' && row.status === 'scheduled' && known) {
      // Only who does the visit changed. The customer already has the right time.
      await queueSync(deps, tx, actor.tenantId, row.id);
    } else if (status === 'scheduled') {
      await announce(deps, tx, actor.tenantId, updated, 'moved', now);
    } else if (row.status === 'scheduled') {
      // The time the customer was told no longer holds, and the new one waits for approval.
      await announce(deps, tx, actor.tenantId, updated, 'on_hold', now);
    }
  });
}

/** A person accepts a request that was outside the rules. Only a busy technician stops it. */
export async function approveAppointment(
  deps: SchedulingDeps,
  actor: TenantActor,
  appointmentId: string,
  technicianMembershipId: string | null,
): Promise<Appointment> {
  return change(deps, actor, appointmentId, async (tx, row, now) => {
    if (row.status !== 'pending_approval') {
      throw ruleViolation('This appointment is not waiting for approval');
    }
    if (row.startsAt <= now) throw ruleViolation('The requested time has passed. Move it first.');
    const wanted = technicianMembershipId ?? row.technicianMembershipId;
    if (!wanted) throw ruleViolation('Choose who will do the visit');
    const settings = parseSchedulingSettings(
      (await readProfileRow(tx, actor.tenantId))?.schedulingSettings,
    );
    const proposal = await proposalFor(tx, actor.tenantId, row, row.startsAt);
    const claim = await claimTechnician(tx, actor.tenantId, settings, proposal, wanted, row.id);
    const [updated] = await tx
      .update(appointments)
      .set({ status: 'scheduled', technicianMembershipId: claim.technicianId, updatedAt: now })
      .where(and(eq(appointments.tenantId, actor.tenantId), eq(appointments.id, row.id)))
      .returning();
    if (!updated) throw notFound('Appointment');
    if (row.leadId) {
      await tx
        .update(leads)
        .set({ status: 'booked', updatedAt: now })
        .where(
          and(
            eq(leads.tenantId, actor.tenantId),
            eq(leads.id, row.leadId),
            inArray(leads.status, ['new', 'contacted', 'qualified']),
          ),
        );
    }
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'appointment.approved',
      targetType: 'appointment',
      targetId: row.id,
      metadata: { reasons: row.policyReasons },
    });
    await bookedEvent(tx, actor.tenantId, updated, now);
    await announce(
      deps,
      tx,
      actor.tenantId,
      updated,
      row.announcedStartsAt ? 'moved' : 'booked',
      now,
    );
  });
}

export async function cancelAppointment(
  deps: SchedulingDeps,
  actor: TenantActor,
  appointmentId: string,
  reason: string,
): Promise<Appointment> {
  return change(deps, actor, appointmentId, async (tx, row, now) => {
    if (row.status === 'cancelled') return;
    if (row.status !== 'scheduled' && row.status !== 'pending_approval') {
      throw ruleViolation('A finished appointment cannot be cancelled');
    }
    const [updated] = await tx
      .update(appointments)
      .set({ status: 'cancelled', cancelReason: reason, updatedAt: now })
      .where(and(eq(appointments.tenantId, actor.tenantId), eq(appointments.id, row.id)))
      .returning();
    if (!updated) throw notFound('Appointment');
    await note(tx, actor, row, 'appointment_cancelled', { reason }, now);
    // A request the customer never heard about leaves nothing to take back.
    if (row.status === 'scheduled' || row.announcedStartsAt)
      await announce(deps, tx, actor.tenantId, updated, 'cancelled', now);
  });
}

/**
 * Records how a visit ended. A technician may record their own visits; nobody may record a visit
 * that has not started.
 */
export async function recordOutcome(
  deps: SchedulingDeps,
  actor: TenantActor,
  appointmentId: string,
  outcome: 'completed' | 'no_show',
  canWriteAll: boolean,
): Promise<Appointment> {
  return change(deps, actor, appointmentId, async (tx, row, now) => {
    if (!seesAll(actor, canWriteAll) && row.technicianMembershipId !== actor.membershipId) {
      throw notFound('Appointment');
    }
    if (row.status === outcome) return;
    if (row.status !== 'scheduled') throw ruleViolation('Only a scheduled visit can be closed');
    if (row.startsAt > now) throw ruleViolation('This visit has not started yet');
    await tx
      .update(appointments)
      .set({ status: outcome, updatedAt: now })
      .where(and(eq(appointments.tenantId, actor.tenantId), eq(appointments.id, row.id)));
    await note(
      tx,
      actor,
      row,
      outcome === 'completed' ? 'appointment_completed' : 'appointment_no_show',
      {},
      now,
    );
    if (outcome === 'completed') {
      const delayHours = parseReviewSettings(
        (await readProfileRow(tx, actor.tenantId))?.reviewSettings,
      ).delayHours;
      await deps.jobs.enqueue(
        reviewRequestJob,
        { tenantId: actor.tenantId, appointmentId: row.id },
        { tx, startAfter: new Date(now.getTime() + delayHours * 3_600_000) },
      );
    }
  });
}
