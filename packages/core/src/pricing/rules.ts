import { and, desc, eq, inArray, newId, schema, withTenant, type Tx } from '@quotering/db';
import {
  computeEstimate,
  defaultPricingRules,
  INDICATIVE_NOTICE,
  pricingRulesSchema,
  toHundredths,
  type Estimate,
  type EstimateRequest,
  type PricingRules,
  type PricingRulesVersion,
} from '@quotering/shared';
import { buildBrief } from '../ai/turn';
import { notFound } from '../errors';
import { recordAudit } from '../identity/audit';
import { clock, type IdentityDeps } from '../identity/context';
import type { TenantActor } from '../identity/tenants';
import { lockKey } from '../leads/intake';
import { loadServices } from '../setup/catalogue';
import { readProfileRow } from '../setup/profile';

const {
  conversations,
  estimates,
  leads,
  priceItems,
  pricingRuleVersions,
  qualificationStates,
  users,
} = schema;

export type PricingDeps = Pick<IdentityDeps, 'db' | 'now'>;

const parseRules = (stored: unknown): PricingRules => {
  const parsed = pricingRulesSchema.safeParse(stored);
  return parsed.success ? parsed.data : defaultPricingRules();
};

async function latestRules(tx: Tx, tenantId: string) {
  const [row] = await tx
    .select({
      version: pricingRuleVersions.version,
      rules: pricingRuleVersions.rules,
      createdAt: pricingRuleVersions.createdAt,
      savedByName: users.name,
    })
    .from(pricingRuleVersions)
    .leftJoin(users, eq(users.id, pricingRuleVersions.createdByUserId))
    .where(eq(pricingRuleVersions.tenantId, tenantId))
    .orderBy(desc(pricingRuleVersions.version))
    .limit(1);
  return row ?? null;
}

/**
 * The rules in force, as a stored version. A business that never saved rules gets version 1 with
 * the defaults written now, so everything priced from here on can name the version it used.
 */
export async function ensureRules(
  tx: Tx,
  tenantId: string,
  now: Date,
): Promise<{ version: number; rules: PricingRules }> {
  const current = await latestRules(tx, tenantId);
  if (current) return { version: current.version, rules: parseRules(current.rules) };
  await lockKey(tx, `pricing-rules:${tenantId}`);
  const again = await latestRules(tx, tenantId);
  if (again) return { version: again.version, rules: parseRules(again.rules) };
  const rules = defaultPricingRules();
  await tx
    .insert(pricingRuleVersions)
    .values({ id: newId(), tenantId, version: 1, rules, createdAt: now });
  return { version: 1, rules };
}

export async function getPricingRules(
  deps: PricingDeps,
  actor: TenantActor,
): Promise<PricingRulesVersion> {
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    const current = await latestRules(tx, actor.tenantId);
    const currency = (await readProfileRow(tx, actor.tenantId))?.currency ?? null;
    if (!current) {
      return {
        version: 0,
        rules: defaultPricingRules(),
        currency,
        savedAt: null,
        savedByName: null,
      };
    }
    return {
      version: current.version,
      rules: parseRules(current.rules),
      currency,
      savedAt: current.createdAt.toISOString(),
      savedByName: current.savedByName,
    };
  });
}

/**
 * Saves rules as the next version. Earlier versions stay as they were, and so does everything
 * that was priced with them. Saving rules identical to the current ones adds nothing.
 */
export async function savePricingRules(
  deps: PricingDeps,
  actor: TenantActor,
  input: PricingRules,
): Promise<PricingRulesVersion> {
  const now = clock(deps);
  await withTenant(deps.db, actor.tenantId, async (tx) => {
    await lockKey(tx, `pricing-rules:${actor.tenantId}`);
    const current = await latestRules(tx, actor.tenantId);
    if (current && JSON.stringify(parseRules(current.rules)) === JSON.stringify(input)) return;
    const version = (current?.version ?? 0) + 1;
    await tx.insert(pricingRuleVersions).values({
      id: newId(),
      tenantId: actor.tenantId,
      version,
      rules: input,
      createdByUserId: actor.userId,
      createdAt: now,
    });
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'pricing.rules_changed',
      targetType: 'tenant',
      targetId: actor.tenantId,
      metadata: { version },
    });
  });
  return getPricingRules(deps, actor);
}

export async function listPricingRuleVersions(deps: PricingDeps, actor: TenantActor) {
  const rows = await withTenant(deps.db, actor.tenantId, (tx) =>
    tx
      .select({
        version: pricingRuleVersions.version,
        createdAt: pricingRuleVersions.createdAt,
        savedByName: users.name,
      })
      .from(pricingRuleVersions)
      .leftJoin(users, eq(users.id, pricingRuleVersions.createdByUserId))
      .where(eq(pricingRuleVersions.tenantId, actor.tenantId))
      .orderBy(desc(pricingRuleVersions.version))
      .limit(100),
  );
  return {
    items: rows.map((row) => ({
      version: row.version,
      savedAt: row.createdAt.toISOString(),
      savedByName: row.savedByName,
    })),
  };
}

// ---- Estimates ----

type EstimateRow = typeof estimates.$inferSelect;

function toEstimate(row: EstimateRow, createdByName: string | null): Estimate {
  const { result } = row;
  const range = result.outcome === 'range' ? result : null;
  return {
    id: row.id,
    leadId: row.leadId,
    indicative: true,
    notice: INDICATIVE_NOTICE,
    outcome: result.outcome,
    reasons: [...result.reasons],
    rulesVersion: row.rulesVersion,
    currency: row.currency,
    zone: result.zone,
    lowCents: range?.lowCents ?? null,
    highCents: range?.highCents ?? null,
    taxLowCents: range?.taxLowCents ?? null,
    taxHighCents: range?.taxHighCents ?? null,
    totalLowCents: range?.totalLowCents ?? null,
    totalHighCents: range?.totalHighCents ?? null,
    minimumApplied: range?.minimumApplied ?? false,
    breakdown: range?.breakdown ?? [],
    createdAt: row.createdAt.toISOString(),
    createdByName,
  };
}

/** Required intake questions the customer has not answered, from the lead's latest conversation. */
async function openQuestions(
  tx: Tx,
  tenantId: string,
  lead: { id: string; serviceId: string | null },
): Promise<string[]> {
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
    .where(and(eq(qualificationStates.tenantId, tenantId), eq(conversations.leadId, lead.id)))
    .orderBy(desc(qualificationStates.updatedAt))
    .limit(1);
  // No conversation means a person took the details. They decide what is known.
  if (!state) return [];
  const serviceId = state.state.serviceId ?? lead.serviceId;
  if (!serviceId) return [];
  const [service] = await loadServices(tx, tenantId, serviceId);
  if (!service) return [];
  const prompts = new Set(service.questions.map((question) => question.prompt));
  return buildBrief(state.state, service).missing.filter((item) => prompts.has(item));
}

/**
 * Works out an indicative price for a lead and stores it with the rule version used. The answer
 * is a range, or "needs an inspection" with the reasons. It is never a firm price.
 */
export async function createEstimate(
  deps: PricingDeps,
  actor: TenantActor,
  input: EstimateRequest,
): Promise<Estimate> {
  const now = clock(deps);
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    const [lead] = await tx
      .select({
        id: leads.id,
        contactId: leads.contactId,
        serviceId: leads.serviceId,
        postalCode: leads.postalCode,
      })
      .from(leads)
      .where(and(eq(leads.tenantId, actor.tenantId), eq(leads.id, input.leadId)))
      .limit(1);
    if (!lead) throw notFound('Lead');

    const ids = input.lines.map((line) => line.priceItemId);
    const prices =
      ids.length === 0
        ? []
        : await tx
            .select()
            .from(priceItems)
            .where(
              and(
                eq(priceItems.tenantId, actor.tenantId),
                eq(priceItems.active, true),
                inArray(priceItems.id, ids),
              ),
            );
    const byId = new Map(prices.map((price) => [price.id, price]));
    if (byId.size !== ids.length) throw notFound('Price');

    const { version, rules } = await ensureRules(tx, actor.tenantId, now);
    const missingAnswers = input.ignoreMissingAnswers
      ? []
      : await openQuestions(tx, actor.tenantId, lead);
    const result = computeEstimate({
      rules,
      lines: input.lines.map((line) => {
        const price = byId.get(line.priceItemId);
        if (!price) throw notFound('Price');
        return {
          name: price.name,
          kind: price.kind,
          amountCents: price.amountCents,
          maxAmountCents: price.maxAmountCents,
          taxable: price.taxable,
          quantityHundredths: toHundredths(line.quantity),
        };
      }),
      laborMinutes: input.laborMinutes,
      materialsCents: input.materialsCents,
      complexity: input.complexity,
      postalCode: lead.postalCode,
      isEmergency: input.isEmergency,
      missingAnswers,
    });
    const currency = (await readProfileRow(tx, actor.tenantId))?.currency ?? null;
    const [row] = await tx
      .insert(estimates)
      .values({
        id: newId(),
        tenantId: actor.tenantId,
        leadId: lead.id,
        contactId: lead.contactId,
        rulesVersion: version,
        currency,
        input,
        result,
        outcome: result.outcome,
        createdByUserId: actor.userId,
        createdAt: now,
      })
      .returning();
    if (!row) throw new Error('The estimate was not stored');
    const [author] = await tx
      .select({ name: users.name })
      .from(users)
      .where(eq(users.id, actor.userId));
    return toEstimate(row, author?.name ?? null);
  });
}

export async function listEstimates(
  deps: PricingDeps,
  actor: TenantActor,
  leadId: string,
): Promise<{ items: Estimate[] }> {
  const rows = await withTenant(deps.db, actor.tenantId, (tx) =>
    tx
      .select({ estimate: estimates, createdByName: users.name })
      .from(estimates)
      .leftJoin(users, eq(users.id, estimates.createdByUserId))
      .where(and(eq(estimates.tenantId, actor.tenantId), eq(estimates.leadId, leadId)))
      .orderBy(desc(estimates.createdAt))
      .limit(50),
  );
  return { items: rows.map((row) => toEstimate(row.estimate, row.createdByName)) };
}
