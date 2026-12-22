import { z } from 'zod';
import { localDateSchema } from './business';
import { localTimeIn, type Schedule } from './hours';
import { idSchema } from './identity';
import { idempotencyKeySchema } from './leads';

/**
 * Appointments: a visit by one technician to one customer, for a span of time.
 *
 * `pending_approval`: asked for, outside the business's rules, waiting for a person to decide.
 * It holds no time. `scheduled`: agreed, and holds the technician's time.
 */
export const APPOINTMENT_STATUSES = [
  'pending_approval',
  'scheduled',
  'completed',
  'cancelled',
  'no_show',
] as const;
export type AppointmentStatus = (typeof APPOINTMENT_STATUSES)[number];
export const APPOINTMENT_STATUS_LABELS: Record<AppointmentStatus, string> = {
  pending_approval: 'Waiting for approval',
  scheduled: 'Scheduled',
  completed: 'Completed',
  cancelled: 'Cancelled',
  no_show: 'Customer was not there',
};

/** Why a requested time is outside the business's rules. */
export const POLICY_REASONS = [
  'outside_hours',
  'outside_area',
  'no_skilled_technician',
  'short_notice',
  'too_far_ahead',
] as const;
export type PolicyReason = (typeof POLICY_REASONS)[number];
export const POLICY_REASON_LABELS: Record<PolicyReason, string> = {
  outside_hours: 'Outside opening hours',
  outside_area: 'Outside the service area',
  no_skilled_technician: 'No technician with this skill',
  short_notice: 'Less notice than the business asks for',
  too_far_ahead: 'Further ahead than the business books',
};

/**
 * Whether the appointment is in the connected external calendar. `not_needed`: no calendar is
 * connected. `pending`: a change is waiting to be written. `failed`: writing was given up after
 * retries; the appointment itself is unaffected and a person can retry.
 */
export const SYNC_STATUSES = ['not_needed', 'pending', 'synced', 'failed'] as const;
export type SyncStatus = (typeof SYNC_STATUSES)[number];
export const SYNC_STATUS_LABELS: Record<SyncStatus, string> = {
  not_needed: 'No calendar connected',
  pending: 'Waiting to reach the calendar',
  synced: 'In the calendar',
  failed: 'Could not reach the calendar',
};

export const CALENDAR_PROVIDERS = ['google'] as const;
export type CalendarProviderName = (typeof CALENDAR_PROVIDERS)[number];

// ---- Settings ----

export const SLOT_SIZES = [15, 30, 60] as const;
export const schedulingSettingsSchema = z.object({
  /** Offered start times are this far apart. */
  slotMinutes: z.union([z.literal(15), z.literal(30), z.literal(60)]).default(30),
  /** Length of a visit for a service without its own duration. */
  defaultDurationMinutes: z.number().int().min(15).max(480).default(60),
  /** Time kept free before and after each visit, for travel. */
  bufferMinutes: z.number().int().min(0).max(120).default(0),
  /** The earliest a visit may start, counted from now. */
  minNoticeMinutes: z.number().int().min(0).max(10_080).default(120),
  maxDaysAhead: z.number().int().min(1).max(180).default(30),
  /** What happens to a request outside the rules: refuse it, or hold it for a person. */
  outOfPolicy: z.enum(['refuse', 'approval']).default('approval'),
  /** Hours before a visit at which the customer is reminded. Empty for no reminders. */
  reminderHoursBefore: z
    .array(z.number().int().min(1).max(168))
    .max(3)
    .default([24])
    .refine((hours) => new Set(hours).size === hours.length, 'Use each reminder time once'),
});
export type SchedulingSettings = z.infer<typeof schedulingSettingsSchema>;
export const schedulingSettingsResponseSchema = z.object({
  slotMinutes: z.number().int(),
  defaultDurationMinutes: z.number().int(),
  bufferMinutes: z.number().int(),
  minNoticeMinutes: z.number().int(),
  maxDaysAhead: z.number().int(),
  outOfPolicy: z.enum(['refuse', 'approval']),
  reminderHoursBefore: z.array(z.number().int()),
});

// ---- Time zones ----

const MINUTE = 60_000;
const utcOf = (date: string, minutes: number): number => {
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  return Date.UTC(year, month - 1, day) + minutes * MINUTE;
};

/**
 * The instant at which a wall clock in `timeZone` shows `date` and `minutes` past midnight.
 *
 * Returns null for a time that does not exist there: the hour skipped when clocks go forward.
 * For a time that happens twice, when clocks go back, the first occurrence is returned.
 */
export function zonedInstant(timeZone: string, date: string, minutes: number): Date | null {
  const wanted = utcOf(date, minutes);
  const offsetAt = (instant: number) => {
    const local = localTimeIn(timeZone, new Date(instant));
    return utcOf(local.date, local.minutes) - instant;
  };
  // The offset just before the wanted time, then the offset at the candidate it gives.
  const candidates = [wanted - offsetAt(wanted - 24 * 60 * MINUTE), wanted - offsetAt(wanted)];
  const matches = candidates
    .map((candidate) => wanted - offsetAt(candidate))
    .concat(candidates)
    .filter((instant) => instant + offsetAt(instant) === wanted)
    .sort((a, b) => a - b);
  return matches.length > 0 ? new Date(matches[0]!) : null;
}

/** The local calendar date `days` after `date`. */
export function addDays(date: string, days: number): string {
  return new Date(utcOf(date, 0) + days * 24 * 60 * MINUTE).toISOString().slice(0, 10);
}

/** The spans a business is open on a local date. A holiday replaces the weekly hours. */
export function openIntervalsOn(
  schedule: Schedule,
  date: string,
): Array<{ opens: number; closes: number }> {
  const holiday = schedule.holidays.find(
    (period) => period.startDate <= date && date <= period.endDate,
  );
  if (holiday) return holiday.hours ? [holiday.hours] : [];
  const weekday = new Date(utcOf(date, 0)).getUTCDay();
  return schedule.intervals
    .filter((interval) => interval.weekday === weekday)
    .map(({ opens, closes }) => ({ opens, closes }))
    .sort((a, b) => a.opens - b.opens);
}

/** Whether a visit lies wholly inside one open span of the business's day. */
export function withinOpeningHours(schedule: Schedule, startsAt: Date, endsAt: Date): boolean {
  const start = localTimeIn(schedule.timeZone, startsAt);
  const lengthMinutes = Math.round((endsAt.getTime() - startsAt.getTime()) / MINUTE);
  return openIntervalsOn(schedule, start.date).some(
    (span) => start.minutes >= span.opens && start.minutes + lengthMinutes <= span.closes,
  );
}

// ---- Availability ----

export interface BusySpan {
  startsAt: Date;
  endsAt: Date;
}

export interface SlotQuery {
  schedule: Schedule;
  /** First and last local dates to look at, inclusive. */
  fromDate: string;
  toDate: string;
  durationMinutes: number;
  slotMinutes: number;
  bufferMinutes: number;
  /** No slot starts before this instant, or after `latest`. */
  earliest: Date;
  latest: Date;
  /** The technicians who could do the job, and what each already has. */
  technicians: ReadonlyArray<{ id: string; busy: readonly BusySpan[] }>;
}

export interface Slot {
  startsAt: Date;
  endsAt: Date;
  /** Technicians free for the whole visit, buffers included. */
  technicianIds: string[];
}

export const overlaps = (a: BusySpan, b: BusySpan): boolean =>
  a.startsAt < b.endsAt && b.startsAt < a.endsAt;

/** True when a technician has nothing within `bufferMinutes` of the span. */
export function isFree(busy: readonly BusySpan[], span: BusySpan, bufferMinutes: number): boolean {
  const padded = {
    startsAt: new Date(span.startsAt.getTime() - bufferMinutes * MINUTE),
    endsAt: new Date(span.endsAt.getTime() + bufferMinutes * MINUTE),
  };
  return !busy.some((other) => overlaps(other, padded));
}

/**
 * Every start time that can be offered: inside opening hours on the business's own clock, with
 * enough notice, and with at least one technician free. A visit lasts `durationMinutes` of real
 * time, so its end is right on days when the clocks change.
 */
export function availableSlots(query: SlotQuery): Slot[] {
  const slots: Slot[] = [];
  for (let date = query.fromDate; date <= query.toDate; date = addDays(date, 1)) {
    for (const span of openIntervalsOn(query.schedule, date)) {
      for (
        let minutes = span.opens;
        minutes + query.durationMinutes <= span.closes;
        minutes += query.slotMinutes
      ) {
        const startsAt = zonedInstant(query.schedule.timeZone, date, minutes);
        if (!startsAt || startsAt < query.earliest || startsAt > query.latest) continue;
        const endsAt = new Date(startsAt.getTime() + query.durationMinutes * MINUTE);
        const technicianIds = query.technicians
          .filter((technician) =>
            isFree(technician.busy, { startsAt, endsAt }, query.bufferMinutes),
          )
          .map((technician) => technician.id);
        if (technicianIds.length > 0) slots.push({ startsAt, endsAt, technicianIds });
      }
    }
  }
  return slots.sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
}

// ---- API shapes ----

const localDate = localDateSchema;
const optionalNote = (max: number) =>
  z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
    z.string().trim().max(max).nullable().default(null),
  );

export const slotQuerySchema = z.object({
  serviceId: idSchema.optional(),
  from: localDate,
  /** At most two weeks are computed per request. */
  days: z.coerce.number().int().min(1).max(14).default(7),
  technicianId: idSchema.optional(),
  /** Overrides the service's duration. */
  durationMinutes: z.coerce.number().int().min(15).max(480).optional(),
});
export const slotListSchema = z.object({
  /** Null when the business has no time zone or hours yet. */
  timeZone: z.string().nullable(),
  durationMinutes: z.number().int(),
  slots: z.array(
    z.object({
      startsAt: z.iso.datetime(),
      endsAt: z.iso.datetime(),
      technicianIds: z.array(idSchema),
    }),
  ),
  technicians: z.array(z.object({ membershipId: idSchema, name: z.string() })),
});

export const appointmentSchema = z.object({
  id: idSchema,
  status: z.enum(APPOINTMENT_STATUSES),
  leadId: idSchema.nullable(),
  contactId: idSchema,
  contactName: z.string(),
  serviceId: idSchema.nullable(),
  serviceName: z.string().nullable(),
  technicianMembershipId: idSchema.nullable(),
  technicianName: z.string().nullable(),
  startsAt: z.iso.datetime(),
  endsAt: z.iso.datetime(),
  /** The business's time zone when the appointment was made. Times are shown in it. */
  timeZone: z.string(),
  address: z.string().nullable(),
  postalCode: z.string().nullable(),
  notes: z.string().nullable(),
  isEmergency: z.boolean(),
  policyReasons: z.array(z.enum(POLICY_REASONS)),
  syncStatus: z.enum(SYNC_STATUSES),
  cancelReason: z.string().nullable(),
  createdAt: z.iso.datetime(),
});
export type Appointment = z.infer<typeof appointmentSchema>;
export const appointmentListSchema = z.object({ items: z.array(appointmentSchema) });

/** What a technician needs before the visit. */
export const appointmentDetailSchema = z.object({
  appointment: appointmentSchema,
  brief: z.object({
    phone: z.string().nullable(),
    email: z.string().nullable(),
    /** What the customer first wrote. */
    request: z.string().nullable(),
    summary: z.string().nullable(),
    answers: z.array(z.object({ question: z.string(), answer: z.string() })),
  }),
  /** What the team wrote down about this visit, newest first. */
  visitNotes: z.array(
    z.object({
      id: idSchema,
      text: z.string(),
      authorName: z.string().nullable(),
      createdAt: z.iso.datetime(),
    }),
  ),
});
export type AppointmentDetail = z.infer<typeof appointmentDetailSchema>;

export const appointmentListQuerySchema = z.object({
  from: localDate,
  days: z.coerce.number().int().min(1).max(42).default(7),
  status: z.enum(APPOINTMENT_STATUSES).optional(),
  technicianId: idSchema.optional(),
});

export const createAppointmentRequestSchema = z.object({
  leadId: idSchema,
  serviceId: idSchema.nullable().default(null),
  startsAt: z.iso.datetime(),
  /** Left out, the first free skilled technician is chosen. */
  technicianMembershipId: idSchema.nullable().default(null),
  durationMinutes: z.number().int().min(15).max(480).optional(),
  address: optionalNote(300),
  postalCode: optionalNote(12),
  notes: optionalNote(1000),
  isEmergency: z.boolean().default(false),
  /** The customer agreed to get the confirmation and reminders by text. */
  remindersConsent: z.boolean().default(false),
  idempotencyKey: idempotencyKeySchema,
});
export type CreateAppointmentRequest = z.infer<typeof createAppointmentRequestSchema>;

export const rescheduleAppointmentRequestSchema = z.object({
  startsAt: z.iso.datetime(),
  technicianMembershipId: idSchema.nullable().default(null),
});
export const cancelAppointmentRequestSchema = z.object({
  reason: z.string().trim().min(1, 'Say why it is cancelled').max(300),
});
export const appointmentOutcomeRequestSchema = z.object({
  outcome: z.enum(['completed', 'no_show']),
});

export const calendarConnectionSchema = z.object({
  /** False when the server has no Google credentials: connecting is not possible. */
  available: z.boolean(),
  connected: z.boolean(),
  provider: z.enum(CALENDAR_PROVIDERS).nullable(),
  account: z.string().nullable(),
  connectedAt: z.iso.datetime().nullable(),
  /** Appointments whose calendar entry is waiting or was given up on. */
  pending: z.number().int(),
  failed: z.number().int(),
});
export const calendarConnectResponseSchema = z.object({ url: z.string() });
