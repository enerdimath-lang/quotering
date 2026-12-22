import { and, asc, eq, newId, schema, withScope, withTenant, type Tx } from '@quotering/db';
import {
  CHANNELS,
  countryProfile,
  mayForwardTo,
  recoverySettingsSchema,
  type Channel,
  type PhoneNumber,
  type RecoverySettings,
} from '@quotering/shared';
import type { z } from 'zod';
import type {
  phoneNumberInputSchema,
  recoverySettingsResponseSchema,
  updatePhoneNumberSchema,
} from '@quotering/shared';
import type { ChannelSender } from '../channels/types';
import { conflict, foreignKeyViolation, notFound, ruleViolation } from '../errors';
import { recordAudit } from '../identity/audit';
import { uniqueViolation } from '../identity/auth';
import { clock, type IdentityDeps } from '../identity/context';
import type { TenantActor } from '../identity/tenants';
import type { JobQueue } from '../jobs';
import { readProfileRow } from '../setup/profile';

const { phoneNumbers, businessProfiles } = schema;

export interface MessagingDeps extends Pick<IdentityDeps, 'db' | 'now'> {
  jobs: Pick<JobQueue, 'enqueue'>;
  sender: ChannelSender;
  /** WhatsApp stays off until the business's sender and templates are approved by the provider. */
  whatsappEnabled: boolean;
}

const MAX_NUMBERS = 20;
type NumberRow = typeof phoneNumbers.$inferSelect;

const toNumber = (row: NumberRow): PhoneNumber => ({
  id: row.id,
  number: row.number,
  label: row.label,
  forwardTo: row.forwardTo,
  smsEnabled: row.smsEnabled,
  voiceEnabled: row.voiceEnabled,
  whatsappEnabled: row.whatsappEnabled,
  approved: row.approvedAt !== null,
  createdAt: row.createdAt.toISOString(),
});

/** Refuses a phone that calls to this business number may not ring. */
function assertForwardAllowed(number: string, forwardTo: string | null): void {
  if (forwardTo === null) return;
  if (forwardTo === number) {
    throw ruleViolation('Calls cannot be forwarded to the same number', [
      { path: 'body/forwardTo', message: 'Enter a different number' },
    ]);
  }
  if (!mayForwardTo(number, forwardTo)) {
    throw ruleViolation('Calls cannot be forwarded to that phone', [
      {
        path: 'body/forwardTo',
        message: 'Enter a normal phone number in the same country as the business number',
      },
    ]);
  }
}

// ---- Recovery settings ----

/** Stored settings completed with defaults. Anything that no longer validates becomes the default. */
export function parseRecoverySettings(stored: unknown): RecoverySettings {
  const parsed = recoverySettingsSchema.safeParse(stored ?? {});
  return parsed.success ? parsed.data : recoverySettingsSchema.parse({});
}

/** Channels automated messages may use for a business: the country's, minus what is switched off. */
export function availableChannels(country: string | null, whatsappEnabled: boolean): Channel[] {
  const allowed = countryProfile(country).channels;
  return CHANNELS.filter(
    (channel) => allowed.includes(channel) && (channel !== 'whatsapp' || whatsappEnabled),
  );
}

type RecoveryResponse = z.infer<typeof recoverySettingsResponseSchema>;

async function describeRecovery(
  deps: MessagingDeps,
  tx: Tx,
  tenantId: string,
): Promise<RecoveryResponse> {
  const profile = await readProfileRow(tx, tenantId);
  return {
    ...parseRecoverySettings(profile?.recoverySettings),
    quietHours: countryProfile(profile?.country ?? null).quietHours,
    availableChannels: availableChannels(profile?.country ?? null, deps.whatsappEnabled),
  };
}

export async function getRecoverySettings(
  deps: MessagingDeps,
  actor: TenantActor,
): Promise<RecoveryResponse> {
  return withTenant(deps.db, actor.tenantId, (tx) => describeRecovery(deps, tx, actor.tenantId));
}

export async function saveRecoverySettings(
  deps: MessagingDeps,
  actor: TenantActor,
  input: RecoverySettings,
): Promise<RecoveryResponse> {
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    await tx
      .insert(businessProfiles)
      .values({ tenantId: actor.tenantId, recoverySettings: input })
      .onConflictDoUpdate({
        target: businessProfiles.tenantId,
        set: { recoverySettings: input, updatedAt: clock(deps) },
      });
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'recovery_settings.updated',
      targetType: 'tenant',
      targetId: actor.tenantId,
      // No message text and no phone numbers.
      metadata: { enabled: input.enabled, replyAfterHours: input.replyAfterHours },
    });
    return describeRecovery(deps, tx, actor.tenantId);
  });
}

// ---- Phone numbers ----

export async function listPhoneNumbers(
  deps: MessagingDeps,
  actor: TenantActor,
): Promise<PhoneNumber[]> {
  const rows = await withTenant(deps.db, actor.tenantId, (tx) =>
    tx
      .select()
      .from(phoneNumbers)
      .where(eq(phoneNumbers.tenantId, actor.tenantId))
      .orderBy(asc(phoneNumbers.createdAt), asc(phoneNumbers.id)),
  );
  return rows.map(toNumber);
}

const IN_USE = 'This number is already registered. If it is yours, contact support.';

export async function addPhoneNumber(
  deps: MessagingDeps,
  actor: TenantActor,
  input: z.infer<typeof phoneNumberInputSchema>,
): Promise<PhoneNumber> {
  assertForwardAllowed(input.number, input.forwardTo);
  const now = clock(deps);
  try {
    return await withTenant(deps.db, actor.tenantId, async (tx) => {
      const existing = await tx
        .select({ id: phoneNumbers.id })
        .from(phoneNumbers)
        .where(eq(phoneNumbers.tenantId, actor.tenantId));
      if (existing.length >= MAX_NUMBERS) {
        throw ruleViolation(`A business can have at most ${MAX_NUMBERS} numbers`);
      }
      const [row] = await tx
        .insert(phoneNumbers)
        .values({
          id: newId(),
          tenantId: actor.tenantId,
          number: input.number,
          label: input.label,
          forwardTo: input.forwardTo,
          smsEnabled: input.smsEnabled,
          voiceEnabled: input.voiceEnabled,
          whatsappEnabled: input.whatsappEnabled,
          // All businesses share one provider account, so a number is used only after the platform
          // has confirmed whose it is. The stand-in provider reaches nobody and needs no check.
          approvedAt: deps.sender.provider === 'mock' ? now : null,
          createdAt: now,
        })
        .returning();
      if (!row) throw new Error('Insert returned no row');
      await recordAudit(tx, {
        tenantId: actor.tenantId,
        actorUserId: actor.userId,
        action: 'phone_number.added',
        targetType: 'phone_number',
        targetId: row.id,
      });
      return toNumber(row);
    });
  } catch (error) {
    // The same answer whether the number belongs to this business or to another one.
    if (uniqueViolation(error) === 'phone_numbers_number_unique') throw conflict(IN_USE);
    throw error;
  }
}

export async function updatePhoneNumber(
  deps: MessagingDeps,
  actor: TenantActor,
  numberId: string,
  input: z.infer<typeof updatePhoneNumberSchema>,
): Promise<PhoneNumber> {
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    const [current] = await tx
      .select()
      .from(phoneNumbers)
      .where(and(eq(phoneNumbers.tenantId, actor.tenantId), eq(phoneNumbers.id, numberId)))
      .limit(1);
    if (!current) throw notFound('Phone number');
    // A phone that was already set may stay, so other details can still be changed.
    if (input.forwardTo !== current.forwardTo) {
      assertForwardAllowed(current.number, input.forwardTo);
    }
    const [row] = await tx
      .update(phoneNumbers)
      .set({
        label: input.label,
        forwardTo: input.forwardTo,
        smsEnabled: input.smsEnabled,
        voiceEnabled: input.voiceEnabled,
        whatsappEnabled: input.whatsappEnabled,
      })
      .where(and(eq(phoneNumbers.tenantId, actor.tenantId), eq(phoneNumbers.id, numberId)))
      .returning();
    if (!row) throw notFound('Phone number');
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'phone_number.updated',
      targetType: 'phone_number',
      targetId: numberId,
    });
    return toNumber(row);
  });
}

export async function removePhoneNumber(
  deps: MessagingDeps,
  actor: TenantActor,
  numberId: string,
): Promise<void> {
  try {
    await withTenant(deps.db, actor.tenantId, async (tx) => {
      const removed = await tx
        .delete(phoneNumbers)
        .where(and(eq(phoneNumbers.tenantId, actor.tenantId), eq(phoneNumbers.id, numberId)))
        .returning({ id: phoneNumbers.id });
      if (removed.length === 0) throw notFound('Phone number');
      await recordAudit(tx, {
        tenantId: actor.tenantId,
        actorUserId: actor.userId,
        action: 'phone_number.removed',
        targetType: 'phone_number',
        targetId: numberId,
      });
    });
  } catch (error) {
    if (foreignKeyViolation(error)) {
      throw ruleViolation(
        'This number has calls or messages and cannot be removed. Switch its channels off instead.',
      );
    }
    throw error;
  }
}

/**
 * Finds the business a provider event belongs to, from the business number it was addressed to
 * and from nothing else. Nothing the sender controls can choose the tenant. A number that waits
 * for approval belongs to nobody yet.
 */
export async function findCalledNumber(
  deps: Pick<MessagingDeps, 'db'>,
  number: string,
): Promise<NumberRow | null> {
  const [row] = await withScope(deps.db, { calledNumber: number }, (tx) =>
    tx.select().from(phoneNumbers).where(eq(phoneNumbers.number, number)).limit(1),
  );
  return row?.approvedAt ? row : null;
}
