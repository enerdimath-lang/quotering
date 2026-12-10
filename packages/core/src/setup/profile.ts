import { and, eq, ne, newId, schema, withTenant, type Tx } from '@quotering/db';
import {
  aiSettingsSchema,
  emergencySettingsSchema,
  normalisePostalCode,
  notificationSettingsSchema,
  type AiSettings,
  type BusinessProfile,
  type BusinessProfileInput,
  type EmergencySettings,
  type Location,
  type LocationInput,
  type NotificationSettings,
} from '@quotering/shared';
import { AppError, notFound, ruleViolation } from '../errors';
import { recordAudit } from '../identity/audit';
import { clock, type IdentityDeps } from '../identity/context';
import type { TenantActor } from '../identity/tenants';

const { businessProfiles, locations } = schema;

/** What the setup services need: a database and, in tests, a clock. */
export type SetupDeps = Pick<IdentityDeps, 'db' | 'now'>;

type ProfileRow = typeof businessProfiles.$inferSelect;

/** The profile row inside an open transaction, or null before the business has saved one. */
export async function readProfileRow(tx: Tx, tenantId: string): Promise<ProfileRow | null> {
  const [row] = await tx
    .select()
    .from(businessProfiles)
    .where(eq(businessProfiles.tenantId, tenantId));
  return row ?? null;
}

const toProfile = (row: ProfileRow | null): BusinessProfile => ({
  legalName: row?.legalName ?? null,
  phone: row?.phone ?? null,
  email: row?.email ?? null,
  website: row?.website ?? null,
  industry: row?.industry ?? null,
  country: row?.country ?? null,
  timeZone: row?.timeZone ?? null,
  currency: row?.currency ?? null,
  mode: row?.mode ?? 'test',
  activatedAt: row?.activatedAt?.toISOString() ?? null,
});

export async function getProfile(deps: SetupDeps, actor: TenantActor): Promise<BusinessProfile> {
  return withTenant(deps.db, actor.tenantId, async (tx) =>
    toProfile(await readProfileRow(tx, actor.tenantId)),
  );
}

export async function saveProfile(
  deps: SetupDeps,
  actor: TenantActor,
  input: BusinessProfileInput,
): Promise<BusinessProfile> {
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    const now = clock(deps);
    const [row] = await tx
      .insert(businessProfiles)
      .values({ tenantId: actor.tenantId, ...input })
      .onConflictDoUpdate({
        target: businessProfiles.tenantId,
        set: { ...input, updatedAt: now },
      })
      .returning();
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'profile.updated',
      targetType: 'tenant',
      targetId: actor.tenantId,
      metadata: { fields: Object.keys(input) },
    });
    return toProfile(row ?? null);
  });
}

// ---- Settings stored as validated documents ----

type SettingsColumn = 'aiSettings' | 'emergencySettings' | 'notificationSettings';

async function saveSettings(
  deps: SetupDeps,
  actor: TenantActor,
  column: SettingsColumn,
  value: object,
  action: string,
): Promise<void> {
  await withTenant(deps.db, actor.tenantId, async (tx) => {
    await tx
      .insert(businessProfiles)
      .values({ tenantId: actor.tenantId, [column]: value })
      .onConflictDoUpdate({
        target: businessProfiles.tenantId,
        set: { [column]: value, updatedAt: clock(deps) },
      });
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action,
      targetType: 'tenant',
      targetId: actor.tenantId,
      // Field names only: settings can hold phone numbers and free text.
      metadata: { fields: Object.keys(value) },
    });
  });
}

/**
 * Stored settings are parsed again on the way out. A document written before a field existed is
 * completed with that field's default, and anything that no longer validates falls back to the
 * defaults instead of reaching the assistant.
 */
function parseStored<T>(
  schemaFor: { safeParse: (value: unknown) => { success: boolean; data?: T } },
  stored: unknown,
): T {
  const parsed = schemaFor.safeParse(stored ?? {});
  if (parsed.success && parsed.data !== undefined) return parsed.data;
  const fallback = schemaFor.safeParse({});
  if (!fallback.success || fallback.data === undefined) {
    throw new Error('Settings schema has no valid default');
  }
  return fallback.data;
}

export const parseAiSettings = (stored: unknown): AiSettings =>
  parseStored<AiSettings>(aiSettingsSchema, stored);
export const parseEmergencySettings = (stored: unknown): EmergencySettings =>
  parseStored<EmergencySettings>(emergencySettingsSchema, stored);
export const parseNotificationSettings = (stored: unknown): NotificationSettings =>
  parseStored<NotificationSettings>(notificationSettingsSchema, stored);

export async function getAiSettings(deps: SetupDeps, actor: TenantActor): Promise<AiSettings> {
  return withTenant(deps.db, actor.tenantId, async (tx) =>
    parseAiSettings((await readProfileRow(tx, actor.tenantId))?.aiSettings),
  );
}

export async function saveAiSettings(
  deps: SetupDeps,
  actor: TenantActor,
  input: AiSettings,
): Promise<AiSettings> {
  await saveSettings(deps, actor, 'aiSettings', input, 'ai_settings.updated');
  return input;
}

export async function getEmergencySettings(
  deps: SetupDeps,
  actor: TenantActor,
): Promise<EmergencySettings> {
  return withTenant(deps.db, actor.tenantId, async (tx) =>
    parseEmergencySettings((await readProfileRow(tx, actor.tenantId))?.emergencySettings),
  );
}

export async function saveEmergencySettings(
  deps: SetupDeps,
  actor: TenantActor,
  input: EmergencySettings,
): Promise<EmergencySettings> {
  await saveSettings(deps, actor, 'emergencySettings', input, 'emergency_settings.updated');
  return input;
}

export async function getNotificationSettings(
  deps: SetupDeps,
  actor: TenantActor,
): Promise<NotificationSettings> {
  return withTenant(deps.db, actor.tenantId, async (tx) =>
    parseNotificationSettings((await readProfileRow(tx, actor.tenantId))?.notificationSettings),
  );
}

export async function saveNotificationSettings(
  deps: SetupDeps,
  actor: TenantActor,
  input: NotificationSettings,
): Promise<NotificationSettings> {
  await saveSettings(deps, actor, 'notificationSettings', input, 'notification_settings.updated');
  return input;
}

// ---- Locations ----

const MAX_LOCATIONS = 50;

const toLocation = (row: typeof locations.$inferSelect): Location => ({
  id: row.id,
  name: row.name,
  line1: row.line1,
  line2: row.line2,
  city: row.city,
  region: row.region,
  postalCode: row.postalCode,
  country: row.country,
  isPrimary: row.isPrimary,
});

export async function listLocations(deps: SetupDeps, actor: TenantActor): Promise<Location[]> {
  const rows = await withTenant(deps.db, actor.tenantId, (tx) =>
    tx
      .select()
      .from(locations)
      .where(eq(locations.tenantId, actor.tenantId))
      .orderBy(locations.createdAt),
  );
  return rows.map(toLocation);
}

/** A location's country is the business's country, and its postal code must be valid there. */
async function resolveAddress(tx: Tx, tenantId: string, input: LocationInput) {
  const profile = await readProfileRow(tx, tenantId);
  if (!profile?.country) {
    throw ruleViolation(
      'Save the business details, including the country, before adding a location',
    );
  }
  const postalCode = normalisePostalCode(profile.country, input.postalCode);
  if (!postalCode) {
    throw new AppError('validation_failed', 'Check the postal code', [
      { path: 'body/postalCode', message: 'This is not a valid postal code for your country' },
    ]);
  }
  return { country: profile.country, postalCode };
}

export async function createLocation(
  deps: SetupDeps,
  actor: TenantActor,
  input: LocationInput,
): Promise<Location> {
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    const { country, postalCode } = await resolveAddress(tx, actor.tenantId, input);
    const existing = await tx
      .select({ id: locations.id })
      .from(locations)
      .where(eq(locations.tenantId, actor.tenantId));
    if (existing.length >= MAX_LOCATIONS) {
      throw ruleViolation(`A business can have at most ${MAX_LOCATIONS} locations`);
    }
    // The first location is the primary one. A new primary replaces the old.
    const isPrimary = input.isPrimary || existing.length === 0;
    if (isPrimary) {
      await tx
        .update(locations)
        .set({ isPrimary: false })
        .where(eq(locations.tenantId, actor.tenantId));
    }
    const [row] = await tx
      .insert(locations)
      .values({ id: newId(), tenantId: actor.tenantId, ...input, postalCode, country, isPrimary })
      .returning();
    if (!row) throw new Error('Location was not created');
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'location.created',
      targetType: 'location',
      targetId: row.id,
    });
    return toLocation(row);
  });
}

export async function updateLocation(
  deps: SetupDeps,
  actor: TenantActor,
  locationId: string,
  input: LocationInput,
): Promise<Location> {
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    const [current] = await tx
      .select()
      .from(locations)
      .where(and(eq(locations.tenantId, actor.tenantId), eq(locations.id, locationId)));
    if (!current) throw notFound('Location');
    const { country, postalCode } = await resolveAddress(tx, actor.tenantId, input);
    if (current.isPrimary && !input.isPrimary) {
      throw ruleViolation('Choose another location as the main one first');
    }
    if (input.isPrimary && !current.isPrimary) {
      await tx
        .update(locations)
        .set({ isPrimary: false })
        .where(and(eq(locations.tenantId, actor.tenantId), ne(locations.id, locationId)));
    }
    const [row] = await tx
      .update(locations)
      .set({ ...input, postalCode, country, updatedAt: clock(deps) })
      .where(and(eq(locations.tenantId, actor.tenantId), eq(locations.id, locationId)))
      .returning();
    if (!row) throw notFound('Location');
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'location.updated',
      targetType: 'location',
      targetId: row.id,
    });
    return toLocation(row);
  });
}

export async function deleteLocation(
  deps: SetupDeps,
  actor: TenantActor,
  locationId: string,
): Promise<void> {
  await withTenant(deps.db, actor.tenantId, async (tx) => {
    const [removed] = await tx
      .delete(locations)
      .where(and(eq(locations.tenantId, actor.tenantId), eq(locations.id, locationId)))
      .returning({ id: locations.id, isPrimary: locations.isPrimary });
    if (!removed) throw notFound('Location');
    if (removed.isPrimary) {
      // Keep exactly one primary while any location remains.
      const [next] = await tx
        .select({ id: locations.id })
        .from(locations)
        .where(eq(locations.tenantId, actor.tenantId))
        .orderBy(locations.createdAt)
        .limit(1);
      if (next) {
        await tx.update(locations).set({ isPrimary: true }).where(eq(locations.id, next.id));
      }
    }
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'location.deleted',
      targetType: 'location',
      targetId: locationId,
    });
  });
}
