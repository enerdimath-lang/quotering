import { and, asc, eq, newId, ne, schema, sql, withTenant, type Tx } from '@quotering/db';
import {
  dateRangesOverlap,
  formatTimeOfDay,
  matchServiceArea,
  normaliseCity,
  normalisePostalCode,
  normalisePostalPrefix,
  openStatusAt,
  parseTimeOfDay,
  type AreaMatch,
  type Holiday,
  type HolidayInput,
  type HoursResponse,
  type OpenStatus,
  type Schedule,
  type ServiceArea,
  type ServiceAreaKind,
  type ServiceAreaRule,
  type Weekday,
} from '@quotering/shared';
import { AppError, conflict, notFound, ruleViolation } from '../errors';
import { recordAudit } from '../identity/audit';
import { clock } from '../identity/context';
import type { TenantActor } from '../identity/tenants';
import { readProfileRow, type SetupDeps } from './profile';

const { serviceAreas, businessHours, holidays } = schema;

// ---- Service areas ----

export async function listServiceAreas(
  deps: SetupDeps,
  actor: TenantActor,
): Promise<ServiceArea[]> {
  return withTenant(deps.db, actor.tenantId, (tx) =>
    tx
      .select({ id: serviceAreas.id, kind: serviceAreas.kind, value: serviceAreas.value })
      .from(serviceAreas)
      .where(eq(serviceAreas.tenantId, actor.tenantId))
      .orderBy(asc(serviceAreas.kind), asc(serviceAreas.value)),
  );
}

/**
 * Replaces the whole service area. Every entry is validated for the business's country first; if
 * any is malformed nothing is saved and each bad entry is reported by its position.
 */
export async function putServiceAreas(
  deps: SetupDeps,
  actor: TenantActor,
  areas: ReadonlyArray<{ kind: ServiceAreaKind; value: string }>,
): Promise<ServiceArea[]> {
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    const profile = await readProfileRow(tx, actor.tenantId);
    const country = profile?.country;
    if (!country) {
      throw ruleViolation(
        'Save the business details, including the country, before setting the service area',
      );
    }

    const problems: Array<{ path: string; message: string }> = [];
    const normalised = new Map<string, ServiceAreaRule>();
    areas.forEach((area, index) => {
      const value =
        area.kind === 'postal_code'
          ? normalisePostalCode(country, area.value)
          : area.kind === 'postal_prefix'
            ? normalisePostalPrefix(country, area.value)
            : normaliseCity(area.value) || null;
      if (!value) {
        problems.push({
          path: `body/areas/${index}/value`,
          message:
            area.kind === 'city'
              ? 'Enter a city name'
              : `"${area.value.slice(0, 20)}" is not a valid postal code for your country`,
        });
        return;
      }
      // Duplicates in the request collapse to one entry.
      normalised.set(`${area.kind}:${value}`, { kind: area.kind, value });
    });
    if (problems.length > 0) {
      throw new AppError('validation_failed', 'Some entries are not valid', problems.slice(0, 50));
    }

    await tx.delete(serviceAreas).where(eq(serviceAreas.tenantId, actor.tenantId));
    const rows = [...normalised.values()].map((rule) => ({
      id: newId(),
      tenantId: actor.tenantId,
      ...rule,
    }));
    // Inserted in batches to stay well under the statement parameter limit.
    for (let start = 0; start < rows.length; start += 500) {
      await tx.insert(serviceAreas).values(rows.slice(start, start + 500));
    }
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'service_area.updated',
      targetType: 'tenant',
      targetId: actor.tenantId,
      metadata: { count: rows.length },
    });
    return rows
      .map(({ id, kind, value }) => ({ id, kind, value }))
      .sort((a, b) => a.kind.localeCompare(b.kind) || a.value.localeCompare(b.value));
  });
}

/** Whether an address is covered. Loads the rules for one tenant inside an open transaction. */
export async function checkServiceAreaIn(
  tx: Tx,
  tenantId: string,
  place: { postalCode?: string | undefined; city?: string | undefined },
): Promise<AreaMatch> {
  const profile = await readProfileRow(tx, tenantId);
  if (!profile?.country) return { covered: false, reason: 'not_configured' };
  const rules = await tx
    .select({ kind: serviceAreas.kind, value: serviceAreas.value })
    .from(serviceAreas)
    .where(eq(serviceAreas.tenantId, tenantId));
  return matchServiceArea(profile.country, rules, place);
}

export async function checkServiceArea(
  deps: SetupDeps,
  actor: TenantActor,
  place: { postalCode?: string | undefined; city?: string | undefined },
): Promise<AreaMatch> {
  return withTenant(deps.db, actor.tenantId, (tx) => checkServiceAreaIn(tx, actor.tenantId, place));
}

// ---- Weekly hours ----

async function readIntervals(tx: Tx, tenantId: string) {
  return tx
    .select({
      weekday: businessHours.weekday,
      opens: businessHours.opensMinute,
      closes: businessHours.closesMinute,
    })
    .from(businessHours)
    .where(eq(businessHours.tenantId, tenantId))
    .orderBy(asc(businessHours.weekday), asc(businessHours.opensMinute));
}

export async function getHours(deps: SetupDeps, actor: TenantActor): Promise<HoursResponse> {
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    const profile = await readProfileRow(tx, actor.tenantId);
    const rows = await readIntervals(tx, actor.tenantId);
    return {
      timeZone: profile?.timeZone ?? null,
      intervals: rows.map((row) => ({
        weekday: row.weekday,
        opens: formatTimeOfDay(row.opens),
        closes: formatTimeOfDay(row.closes),
      })),
    };
  });
}

/** Replaces the weekly hours. The request schema has already rejected reversed or overlapping spans. */
export async function putHours(
  deps: SetupDeps,
  actor: TenantActor,
  intervals: ReadonlyArray<{ weekday: Weekday; opens: string; closes: string }>,
): Promise<HoursResponse> {
  await withTenant(deps.db, actor.tenantId, async (tx) => {
    await tx.delete(businessHours).where(eq(businessHours.tenantId, actor.tenantId));
    if (intervals.length > 0) {
      await tx.insert(businessHours).values(
        intervals.map((interval) => ({
          id: newId(),
          tenantId: actor.tenantId,
          weekday: interval.weekday,
          opensMinute: parseTimeOfDay(interval.opens) ?? 0,
          closesMinute: parseTimeOfDay(interval.closes) ?? 0,
        })),
      );
    }
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'hours.updated',
      targetType: 'tenant',
      targetId: actor.tenantId,
      metadata: { intervals: intervals.length },
    });
  });
  return getHours(deps, actor);
}

// ---- Holidays ----

const toHoliday = (row: typeof holidays.$inferSelect): Holiday => ({
  id: row.id,
  name: row.name,
  startDate: row.startDate,
  endDate: row.endDate,
  opens: row.opensMinute === null ? null : formatTimeOfDay(row.opensMinute),
  closes: row.closesMinute === null ? null : formatTimeOfDay(row.closesMinute),
});

export async function listHolidays(deps: SetupDeps, actor: TenantActor): Promise<Holiday[]> {
  const rows = await withTenant(deps.db, actor.tenantId, (tx) =>
    tx
      .select()
      .from(holidays)
      .where(eq(holidays.tenantId, actor.tenantId))
      .orderBy(asc(holidays.startDate)),
  );
  return rows.map(toHoliday);
}

const MAX_HOLIDAYS = 366;

async function writeHoliday(
  deps: SetupDeps,
  actor: TenantActor,
  input: HolidayInput,
  holidayId: string | null,
): Promise<Holiday> {
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    // Serialises holiday changes for this business, so two overlapping periods saved at the same
    // moment cannot both pass the overlap check.
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`holidays:${actor.tenantId}`}, 0))`,
    );
    const others = await tx
      .select()
      .from(holidays)
      .where(
        holidayId
          ? and(eq(holidays.tenantId, actor.tenantId), ne(holidays.id, holidayId))
          : eq(holidays.tenantId, actor.tenantId),
      );
    if (!holidayId && others.length >= MAX_HOLIDAYS) {
      throw ruleViolation(`A business can have at most ${MAX_HOLIDAYS} dated exceptions`);
    }
    const clash = others.find((other) => dateRangesOverlap(other, input));
    if (clash) {
      throw conflict(`These dates overlap with "${clash.name}"`);
    }
    const values = {
      name: input.name,
      startDate: input.startDate,
      endDate: input.endDate,
      opensMinute: input.opens === null ? null : parseTimeOfDay(input.opens),
      closesMinute: input.closes === null ? null : parseTimeOfDay(input.closes),
    };
    const [row] = holidayId
      ? await tx
          .update(holidays)
          .set(values)
          .where(and(eq(holidays.tenantId, actor.tenantId), eq(holidays.id, holidayId)))
          .returning()
      : await tx
          .insert(holidays)
          .values({ id: newId(), tenantId: actor.tenantId, ...values })
          .returning();
    if (!row) throw notFound('Holiday');
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: holidayId ? 'holiday.updated' : 'holiday.created',
      targetType: 'holiday',
      targetId: row.id,
      metadata: { startDate: row.startDate, endDate: row.endDate },
    });
    return toHoliday(row);
  });
}

export const createHoliday = (deps: SetupDeps, actor: TenantActor, input: HolidayInput) =>
  writeHoliday(deps, actor, input, null);

export const updateHoliday = (
  deps: SetupDeps,
  actor: TenantActor,
  holidayId: string,
  input: HolidayInput,
) => writeHoliday(deps, actor, input, holidayId);

export async function deleteHoliday(
  deps: SetupDeps,
  actor: TenantActor,
  holidayId: string,
): Promise<void> {
  await withTenant(deps.db, actor.tenantId, async (tx) => {
    const [removed] = await tx
      .delete(holidays)
      .where(and(eq(holidays.tenantId, actor.tenantId), eq(holidays.id, holidayId)))
      .returning({ id: holidays.id });
    if (!removed) throw notFound('Holiday');
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'holiday.deleted',
      targetType: 'holiday',
      targetId: holidayId,
    });
  });
}

// ---- Open or closed ----

/** The business's schedule, or null when it has no time zone yet. */
export async function loadSchedule(tx: Tx, tenantId: string): Promise<Schedule | null> {
  const profile = await readProfileRow(tx, tenantId);
  if (!profile?.timeZone) return null;
  const intervals = await readIntervals(tx, tenantId);
  const periods = await tx.select().from(holidays).where(eq(holidays.tenantId, tenantId));
  return {
    timeZone: profile.timeZone,
    intervals: intervals.map((row) => ({
      weekday: row.weekday as Weekday,
      opens: row.opens,
      closes: row.closes,
    })),
    holidays: periods.map((period) => ({
      startDate: period.startDate,
      endDate: period.endDate,
      hours:
        period.opensMinute === null || period.closesMinute === null
          ? null
          : { opens: period.opensMinute, closes: period.closesMinute },
    })),
  };
}

export interface OpenAnswer {
  status: OpenStatus | null;
  at: Date;
  timeZone: string | null;
}

/** Whether the business is open at `at` (now by default). `status` is null without a time zone. */
export async function getOpenStatus(
  deps: SetupDeps,
  actor: TenantActor,
  at?: Date,
): Promise<OpenAnswer> {
  const instant = at ?? clock(deps);
  const schedule = await withTenant(deps.db, actor.tenantId, (tx) =>
    loadSchedule(tx, actor.tenantId),
  );
  return {
    status: schedule ? openStatusAt(schedule, instant) : null,
    at: instant,
    timeZone: schedule?.timeZone ?? null,
  };
}
