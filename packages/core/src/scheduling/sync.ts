import {
  and,
  eq,
  gte,
  isNotNull,
  lt,
  or,
  schema,
  sql,
  withPlatform,
  withTenant,
} from '@quotering/db';
import type { z } from 'zod';
import type { calendarConnectionSchema } from '@quotering/shared';
import { badRequest, notFound, ruleViolation } from '../errors';
import { recordAudit } from '../identity/audit';
import { clock } from '../identity/context';
import type { TenantActor } from '../identity/tenants';
import { generateToken, hashToken } from '../identity/tokens';
import { calendarSyncJob } from '../jobRegistry';
import { lockKey } from '../leads/intake';
import { describeVisitTime, type SchedulingDeps } from './appointments';
import { CalendarError, decryptSecret, encryptSecret, type CalendarEvent } from './calendar';
import { textCustomer } from './notify';

const { appointments, calendarConnections, contacts, services, tenants } = schema;

const STATE_MINUTES = 10;
const PRIMARY_CALENDAR = 'primary';
/** A change that has waited this long without reaching the calendar is picked up again. */
export const SYNC_STALE_MINUTES = 15;

type Connection = z.infer<typeof calendarConnectionSchema>;

// ---- Connecting a calendar ----

export async function getCalendarConnection(
  deps: SchedulingDeps,
  actor: TenantActor,
): Promise<Connection> {
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    const [connection] = await tx
      .select()
      .from(calendarConnections)
      .where(eq(calendarConnections.tenantId, actor.tenantId))
      .limit(1);
    const [counts] = await tx
      .select({
        pending: sql<number>`count(*) filter (where ${appointments.syncStatus} = 'pending')::int`,
        failed: sql<number>`count(*) filter (where ${appointments.syncStatus} = 'failed')::int`,
      })
      .from(appointments)
      .where(eq(appointments.tenantId, actor.tenantId));
    const connected = connection?.status === 'connected';
    return {
      available: deps.calendar !== null,
      connected,
      provider: connected ? connection.provider : null,
      account: connected ? connection.account : null,
      connectedAt: connected ? (connection.connectedAt?.toISOString() ?? null) : null,
      pending: counts?.pending ?? 0,
      failed: counts?.failed ?? 0,
    };
  });
}

/**
 * Starts connecting a calendar. Returns the address to send the person to. The `state` it carries
 * names the business and holds a one-time value; only the value's hash is stored.
 */
export async function startCalendarConnection(
  deps: SchedulingDeps,
  actor: TenantActor,
): Promise<{ url: string }> {
  const calendar = deps.calendar;
  if (!calendar) throw ruleViolation('Calendar connections are not set up on this server');
  const secret = generateToken();
  const now = clock(deps);
  await withTenant(deps.db, actor.tenantId, async (tx) => {
    const [existing] = await tx
      .select({ status: calendarConnections.status })
      .from(calendarConnections)
      .where(eq(calendarConnections.tenantId, actor.tenantId))
      .limit(1);
    if (existing?.status === 'connected') {
      throw ruleViolation('A calendar is already connected. Disconnect it first.');
    }
    const pending = {
      provider: calendar.name,
      status: 'connecting' as const,
      stateHash: hashToken(secret),
      stateExpiresAt: new Date(now.getTime() + STATE_MINUTES * 60_000),
      connectedByUserId: actor.userId,
      updatedAt: now,
    };
    await tx
      .insert(calendarConnections)
      .values({ tenantId: actor.tenantId, ...pending, createdAt: now })
      .onConflictDoUpdate({ target: calendarConnections.tenantId, set: pending });
  });
  return { url: calendar.authUrl(`${actor.tenantId}.${secret}`) };
}

/** The business a returning `state` claims to be for. Nothing is trusted until it is checked. */
export function tenantOfState(state: string): string | null {
  const match = /^([0-9a-f-]{36})\.[A-Za-z0-9_-]{20,}$/i.exec(state);
  return match?.[1] ?? null;
}

/**
 * Finishes connecting: checks the one-time value, exchanges the code and stores the credential
 * encrypted. The value works once and for ten minutes.
 */
export async function completeCalendarConnection(
  deps: SchedulingDeps,
  actor: TenantActor,
  input: { state: string; code: string },
): Promise<void> {
  const { calendar, credentialsKey } = deps;
  if (!calendar || !credentialsKey) {
    throw ruleViolation('Calendar connections are not set up on this server');
  }
  if (tenantOfState(input.state) !== actor.tenantId) throw badRequest('This link is not valid');
  const stateHash = hashToken(input.state.slice(input.state.indexOf('.') + 1));
  const now = clock(deps);

  // Spend the one-time value first, so a replayed link does nothing.
  const claimed = await withTenant(deps.db, actor.tenantId, (tx) =>
    tx
      .update(calendarConnections)
      .set({ stateHash: null, stateExpiresAt: null, updatedAt: now })
      .where(
        and(
          eq(calendarConnections.tenantId, actor.tenantId),
          eq(calendarConnections.status, 'connecting'),
          eq(calendarConnections.stateHash, stateHash),
          sql`${calendarConnections.stateExpiresAt} > ${now.toISOString()}::timestamptz`,
        ),
      )
      .returning({ tenantId: calendarConnections.tenantId }),
  );
  if (claimed.length === 0) throw badRequest('This link has expired or was already used');

  let granted: { refreshToken: string; account: string | null };
  try {
    granted = await calendar.connect(input.code);
  } catch (error) {
    if (error instanceof CalendarError) {
      throw ruleViolation('The calendar did not give access. Please try connecting again.');
    }
    throw error;
  }
  await withTenant(deps.db, actor.tenantId, async (tx) => {
    await tx
      .update(calendarConnections)
      .set({
        status: 'connected',
        account: granted.account,
        calendarId: PRIMARY_CALENDAR,
        encryptedRefreshToken: encryptSecret(credentialsKey, granted.refreshToken),
        connectedByUserId: actor.userId,
        connectedAt: now,
        updatedAt: now,
      })
      .where(eq(calendarConnections.tenantId, actor.tenantId));
    // Visits booked before the calendar was connected are copied too. One cancelled while it was
    // disconnected may still have an entry there, which is removed.
    const upcoming = await tx
      .update(appointments)
      .set({ syncStatus: 'pending', syncAttempts: 0 })
      .where(
        and(
          eq(appointments.tenantId, actor.tenantId),
          gte(appointments.endsAt, now),
          or(eq(appointments.status, 'scheduled'), isNotNull(appointments.externalEventId)),
        ),
      )
      .returning({ id: appointments.id });
    for (const { id } of upcoming) {
      await deps.jobs.enqueue(
        calendarSyncJob,
        { tenantId: actor.tenantId, appointmentId: id },
        { tx },
      );
    }
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'calendar.connected',
      targetType: 'tenant',
      targetId: actor.tenantId,
      metadata: { provider: calendar.name },
    });
  });
}

/** Removes the stored credential. Entries already in the calendar stay there. */
export async function disconnectCalendar(deps: SchedulingDeps, actor: TenantActor): Promise<void> {
  await withTenant(deps.db, actor.tenantId, async (tx) => {
    const removed = await tx
      .delete(calendarConnections)
      .where(eq(calendarConnections.tenantId, actor.tenantId))
      .returning({ tenantId: calendarConnections.tenantId });
    if (removed.length === 0) return;
    await tx
      .update(appointments)
      .set({ syncStatus: 'not_needed' })
      .where(
        and(eq(appointments.tenantId, actor.tenantId), eq(appointments.syncStatus, 'pending')),
      );
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'calendar.disconnected',
      targetType: 'tenant',
      targetId: actor.tenantId,
      metadata: {},
    });
  });
}

// ---- Writing appointments to the calendar ----

export type SyncOutcome = 'synced' | 'removed' | 'skipped' | 'failed';

/**
 * Writes one appointment to the connected calendar, or removes its entry when the appointment no
 * longer holds time. Safe to run again: the entry's id is stored, so a repeat changes the same
 * entry.
 *
 * The appointment is the record. A calendar that cannot be reached leaves it "waiting", the job is
 * retried, and after the last attempt it is marked "could not reach the calendar" for a person.
 * It is never dropped silently and never blocks the booking.
 */
export async function syncAppointment(
  deps: SchedulingDeps,
  job: { tenantId: string; appointmentId: string },
  context: { lastAttempt?: boolean } = {},
): Promise<SyncOutcome> {
  const { tenantId, appointmentId } = job;
  const { calendar, credentialsKey } = deps;

  const loaded = await withTenant(deps.db, tenantId, async (tx) => {
    const [row] = await tx
      .select({ appointment: appointments, contactName: contacts.name, serviceName: services.name })
      .from(appointments)
      .innerJoin(
        contacts,
        and(eq(contacts.tenantId, tenantId), eq(contacts.id, appointments.contactId)),
      )
      .leftJoin(
        services,
        and(eq(services.tenantId, tenantId), eq(services.id, appointments.serviceId)),
      )
      .where(and(eq(appointments.tenantId, tenantId), eq(appointments.id, appointmentId)))
      .limit(1);
    const [connection] = await tx
      .select()
      .from(calendarConnections)
      .where(eq(calendarConnections.tenantId, tenantId))
      .limit(1);
    return { row, connection };
  });
  const { row, connection } = loaded;
  if (!row || row.appointment.syncStatus !== 'pending') return 'skipped';

  const finish = (values: Partial<typeof appointments.$inferInsert>) =>
    withTenant(deps.db, tenantId, (tx) =>
      tx
        .update(appointments)
        .set(values)
        .where(and(eq(appointments.tenantId, tenantId), eq(appointments.id, appointmentId))),
    );
  if (
    !calendar ||
    !credentialsKey ||
    connection?.status !== 'connected' ||
    !connection.encryptedRefreshToken
  ) {
    await finish({ syncStatus: 'not_needed' });
    return 'skipped';
  }

  const { appointment } = row;
  const credential = {
    refreshToken: decryptSecret(credentialsKey, connection.encryptedRefreshToken),
    calendarId: connection.calendarId ?? PRIMARY_CALENDAR,
  };
  try {
    if (appointment.status !== 'scheduled') {
      if (appointment.externalEventId)
        await calendar.remove(credential, appointment.externalEventId);
      await finish({ syncStatus: 'synced', externalEventId: null });
      return 'removed';
    }
    const event: CalendarEvent = {
      title: `${row.serviceName ?? 'Visit'}: ${row.contactName}`,
      // The customer's phone number and notes stay in QuoteRing; the entry points back to it.
      description: 'Booked in QuoteRing. Open the appointment there for details.',
      location: [appointment.address, appointment.postalCode].filter(Boolean).join(', ') || null,
      startsAt: appointment.startsAt,
      endsAt: appointment.endsAt,
      timeZone: appointment.timeZone,
    };
    const externalEventId = await calendar.upsert(credential, event, appointment.externalEventId);
    // The appointment may have changed while the calendar was being written. If it did, its new
    // state is still "waiting" with its own task, and this result must not mark it done.
    const written = await withTenant(deps.db, tenantId, (tx) =>
      tx
        .update(appointments)
        .set({ syncStatus: 'synced', externalEventId })
        .where(
          and(
            eq(appointments.tenantId, tenantId),
            eq(appointments.id, appointmentId),
            eq(appointments.updatedAt, appointment.updatedAt),
          ),
        )
        .returning({ id: appointments.id }),
    );
    if (written.length === 0) await finish({ externalEventId });
    return 'synced';
  } catch (error) {
    const retryable = error instanceof CalendarError ? error.retryable : true;
    if (retryable && !context.lastAttempt) {
      await finish({ syncAttempts: appointment.syncAttempts + 1 });
      throw error;
    }
    await finish({ syncStatus: 'failed', syncAttempts: appointment.syncAttempts + 1 });
    return 'failed';
  }
}

/** A person asks for another try after the calendar could not be reached. */
export async function retryCalendarSync(
  deps: SchedulingDeps,
  actor: TenantActor,
  appointmentId: string,
): Promise<void> {
  await withTenant(deps.db, actor.tenantId, async (tx) => {
    const updated = await tx
      .update(appointments)
      .set({ syncStatus: 'pending', syncAttempts: 0 })
      .where(
        and(
          eq(appointments.tenantId, actor.tenantId),
          eq(appointments.id, appointmentId),
          eq(appointments.syncStatus, 'failed'),
        ),
      )
      .returning({ id: appointments.id });
    if (updated.length === 0) throw notFound('Appointment');
    await deps.jobs.enqueue(calendarSyncJob, { tenantId: actor.tenantId, appointmentId }, { tx });
  });
}

/**
 * Finds appointments that have waited too long for the calendar, in every business, and queues
 * them again. Covers a task that was lost, for example when a worker stopped mid-way.
 */
export async function reconcileCalendar(deps: SchedulingDeps): Promise<number> {
  const active = await withPlatform(deps.db, (tx) =>
    tx.select({ id: tenants.id }).from(tenants).where(eq(tenants.status, 'active')),
  );
  const before = new Date(clock(deps).getTime() - SYNC_STALE_MINUTES * 60_000);
  let queued = 0;
  for (const tenant of active) {
    queued += await withTenant(deps.db, tenant.id, async (tx) => {
      const stale = await tx
        .select({ id: appointments.id })
        .from(appointments)
        .where(
          and(
            eq(appointments.tenantId, tenant.id),
            eq(appointments.syncStatus, 'pending'),
            lt(appointments.updatedAt, before),
          ),
        )
        .limit(200);
      for (const appointment of stale) {
        await deps.jobs.enqueue(
          calendarSyncJob,
          { tenantId: tenant.id, appointmentId: appointment.id },
          { tx, singletonKey: `calendar-sync:${appointment.id}` },
        );
      }
      return stale.length;
    });
  }
  return queued;
}

// ---- Reminders ----

/**
 * Reminds a customer of a visit. Sent only if the appointment is still scheduled for the time the
 * reminder was planned for; a moved appointment has its own reminders.
 */
export async function sendReminder(
  deps: SchedulingDeps,
  job: { tenantId: string; appointmentId: string; hoursBefore: number; startsAt: string },
): Promise<'sent' | 'blocked' | 'skipped'> {
  const { tenantId, appointmentId } = job;
  return withTenant(deps.db, tenantId, async (tx) => {
    await lockKey(tx, `appointment:${appointmentId}`);
    const now = clock(deps);
    const [appointment] = await tx
      .select()
      .from(appointments)
      .where(and(eq(appointments.tenantId, tenantId), eq(appointments.id, appointmentId)))
      .limit(1);
    if (
      !appointment ||
      appointment.status !== 'scheduled' ||
      !appointment.remindersConsent ||
      appointment.startsAt.toISOString() !== job.startsAt ||
      appointment.startsAt <= now
    ) {
      return 'skipped';
    }
    const [tenant] = await tx
      .select({ name: tenants.name })
      .from(tenants)
      .where(eq(tenants.id, tenantId));
    const result = await textCustomer(deps, tx, tenantId, appointment.contactId, {
      body: `${tenant?.name ?? 'Reminder'}: a reminder of your appointment on ${describeVisitTime(appointment.startsAt, appointment.timeZone)}. Reply here if you need to change it.`,
      idempotencyKey: `appointment:${appointmentId}:reminder:${job.hoursBefore}:${job.startsAt}`,
      now,
    });
    if (!result) return 'skipped';
    return result.status === 'blocked' ? 'blocked' : 'sent';
  });
}
