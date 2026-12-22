import { and, eq, schema, sql, withTenant, type Tx } from '@quotering/db';
import type { ChecklistItemKey, Onboarding } from '@quotering/shared';
import { AppError } from '../errors';
import { recordAudit } from '../identity/audit';
import { clock } from '../identity/context';
import { assertEmailConfirmed, type TenantActor } from '../identity/tenants';
import { parseAiSettings, parseEmergencySettings, readProfileRow, type SetupDeps } from './profile';

const { businessProfiles, locations, services, serviceAreas, businessHours, priceItems } = schema;

/**
 * The setup checklist. Each item is answered from what is actually stored, never from a flag
 * someone ticked, so it cannot drift from the real configuration.
 *
 * Required items gate going live. Later phases add their own (for example a phone number).
 */
const REQUIRED: Record<ChecklistItemKey, boolean> = {
  profile: true,
  location: true,
  services: true,
  hours: true,
  service_area: true,
  pricing: true,
  emergency: false,
  ai: false,
};

const exists = async (tx: Tx, query: ReturnType<typeof sql>): Promise<boolean> => {
  const result = await tx.execute<{ found: boolean }>(sql`select exists (${query}) as found`);
  return result.rows[0]?.found === true;
};

async function readChecklist(tx: Tx, tenantId: string): Promise<Onboarding> {
  const profile = await readProfileRow(tx, tenantId);
  const emergency = parseEmergencySettings(profile?.emergencySettings);
  const ai = parseAiSettings(profile?.aiSettings);

  const done: Record<ChecklistItemKey, boolean> = {
    profile: Boolean(
      profile?.phone && profile.industry && profile.country && profile.timeZone && profile.currency,
    ),
    location: await exists(
      tx,
      sql`select 1 from ${locations} where ${locations.tenantId} = ${tenantId}`,
    ),
    services: await exists(
      tx,
      sql`select 1 from ${services} where ${services.tenantId} = ${tenantId} and ${services.active}`,
    ),
    hours: await exists(
      tx,
      sql`select 1 from ${businessHours} where ${businessHours.tenantId} = ${tenantId}`,
    ),
    service_area: await exists(
      tx,
      sql`select 1 from ${serviceAreas} where ${serviceAreas.tenantId} = ${tenantId}`,
    ),
    pricing: await exists(
      tx,
      sql`select 1 from ${priceItems} where ${priceItems.tenantId} = ${tenantId} and ${priceItems.active}`,
    ),
    emergency: emergency.enabled && emergency.contacts.length > 0,
    // Counted as reviewed once the business has saved the assistant settings at least once.
    ai: Object.keys(profile?.aiSettings ?? {}).length > 0 && ai.assistantName.length > 0,
  };

  const items = (Object.keys(REQUIRED) as ChecklistItemKey[]).map((key) => ({
    key,
    done: done[key],
    required: REQUIRED[key],
  }));
  return {
    mode: profile?.mode ?? 'test',
    activatedAt: profile?.activatedAt?.toISOString() ?? null,
    items,
    readyToActivate: items.every((item) => item.done || !item.required),
  };
}

export async function getOnboarding(deps: SetupDeps, actor: TenantActor): Promise<Onboarding> {
  return withTenant(deps.db, actor.tenantId, (tx) => readChecklist(tx, actor.tenantId));
}

/**
 * Switches between test and live.
 *
 * Going live is refused until every required checklist item is done. The check and the switch
 * happen in one transaction on a locked profile row, so the configuration cannot be taken apart
 * between the two. Returning to test mode is always allowed.
 */
export async function setMode(
  deps: SetupDeps,
  actor: TenantActor,
  mode: 'test' | 'live',
): Promise<Onboarding> {
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    await tx
      .insert(businessProfiles)
      .values({ tenantId: actor.tenantId })
      .onConflictDoNothing({ target: businessProfiles.tenantId });
    const [locked] = await tx
      .select({ mode: businessProfiles.mode })
      .from(businessProfiles)
      .where(eq(businessProfiles.tenantId, actor.tenantId))
      .for('update');
    const current = await readChecklist(tx, actor.tenantId);
    if (locked?.mode === mode) return current;

    if (mode === 'live' && !current.readyToActivate) {
      const missing = current.items.filter((item) => item.required && !item.done);
      throw new AppError(
        'rule_violation',
        'Finish the setup checklist before going live',
        missing.map((item) => ({ path: `checklist/${item.key}`, message: 'Not finished' })),
      );
    }

    if (mode === 'live') await assertEmailConfirmed(tx, actor, 'go live');

    const now = clock(deps);
    await tx
      .update(businessProfiles)
      .set({ mode, activatedAt: mode === 'live' ? now : null, updatedAt: now })
      .where(and(eq(businessProfiles.tenantId, actor.tenantId)));
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: mode === 'live' ? 'tenant.activated' : 'tenant.returned_to_test',
      targetType: 'tenant',
      targetId: actor.tenantId,
    });
    return readChecklist(tx, actor.tenantId);
  });
}

/** True when the business is live. Later phases call this before anything reaches a real customer. */
export async function isLive(tx: Tx, tenantId: string): Promise<boolean> {
  return (await readProfileRow(tx, tenantId))?.mode === 'live';
}
