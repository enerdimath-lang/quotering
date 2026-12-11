import { and, asc, eq, inArray, newId, schema, withTenant, type Tx } from '@quotering/db';
import type {
  Currency,
  PriceItem,
  PriceItemInput,
  Service,
  ServiceQuestion,
  TemplateSummary,
} from '@quotering/shared';
import type { z } from 'zod';
import type {
  createServiceRequestSchema,
  putQuestionsRequestSchema,
  updateServiceRequestSchema,
} from '@quotering/shared';
import { conflict, notFound, ruleViolation } from '../errors';
import { recordAudit } from '../identity/audit';
import { uniqueViolation } from '../identity/auth';
import { clock } from '../identity/context';
import type { TenantActor } from '../identity/tenants';
import { readProfileRow, type SetupDeps } from './profile';
import { findTemplate, TEMPLATES } from './templates';

const { services, serviceQuestions, priceItems, tenantTemplates, memberServices, memberships } =
  schema;

const MAX_SERVICES = 200;
const MAX_PRICE_ITEMS = 1000;

/** `Water heater repair` to `water-heater-repair`. */
export function toKey(text: string): string {
  const key = text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50)
    .replace(/-+$/g, '');
  return key || 'item';
}

/** `key`, then `key-2`, `key-3`, and so on until one is free. */
function freeKey(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base;
  for (let n = 2; n < 1000; n += 1) {
    const candidate = `${base}-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base}-${newId().slice(-8)}`;
}

// ---- Services ----

const toQuestion = (row: typeof serviceQuestions.$inferSelect): ServiceQuestion => ({
  id: row.id,
  key: row.key,
  prompt: row.prompt,
  answerType: row.answerType,
  options: row.options,
  required: row.required,
});

export async function loadServices(
  tx: Tx,
  tenantId: string,
  serviceId?: string,
): Promise<Service[]> {
  const rows = await tx
    .select()
    .from(services)
    .where(
      serviceId
        ? and(eq(services.tenantId, tenantId), eq(services.id, serviceId))
        : eq(services.tenantId, tenantId),
    )
    .orderBy(asc(services.sortOrder), asc(services.name));
  if (rows.length === 0) return [];
  const questions = await tx
    .select()
    .from(serviceQuestions)
    .where(
      and(
        eq(serviceQuestions.tenantId, tenantId),
        inArray(
          serviceQuestions.serviceId,
          rows.map((row) => row.id),
        ),
      ),
    )
    .orderBy(asc(serviceQuestions.sortOrder));
  return rows.map((row) => ({
    id: row.id,
    key: row.key,
    name: row.name,
    description: row.description,
    category: row.category,
    durationMinutes: row.durationMinutes,
    emergencyEligible: row.emergencyEligible,
    active: row.active,
    templateKey: row.templateKey,
    questions: questions.filter((q) => q.serviceId === row.id).map(toQuestion),
  }));
}

export async function listServices(deps: SetupDeps, actor: TenantActor): Promise<Service[]> {
  return withTenant(deps.db, actor.tenantId, (tx) => loadServices(tx, actor.tenantId));
}

async function requireService(tx: Tx, tenantId: string, serviceId: string): Promise<Service> {
  const [service] = await loadServices(tx, tenantId, serviceId);
  if (!service) throw notFound('Service');
  return service;
}

export async function createService(
  deps: SetupDeps,
  actor: TenantActor,
  input: z.infer<typeof createServiceRequestSchema>,
): Promise<Service> {
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    const existing = await tx
      .select({ key: services.key, name: services.name })
      .from(services)
      .where(eq(services.tenantId, actor.tenantId));
    if (existing.length >= MAX_SERVICES) {
      throw ruleViolation(`A business can have at most ${MAX_SERVICES} services`);
    }
    if (existing.some((s) => s.name.toLowerCase() === input.name.toLowerCase())) {
      throw conflict('There is already a service with this name');
    }
    const id = newId();
    try {
      await tx.transaction((inner) =>
        inner.insert(services).values({
          id,
          tenantId: actor.tenantId,
          key: freeKey(toKey(input.name), new Set(existing.map((s) => s.key))),
          ...input,
          sortOrder: existing.length,
        }),
      );
    } catch (error) {
      // Two people adding the same service at the same moment.
      if (uniqueViolation(error)) throw conflict('There is already a service with this name');
      throw error;
    }
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'service.created',
      targetType: 'service',
      targetId: id,
    });
    return requireService(tx, actor.tenantId, id);
  });
}

export async function updateService(
  deps: SetupDeps,
  actor: TenantActor,
  serviceId: string,
  input: z.infer<typeof updateServiceRequestSchema>,
): Promise<Service> {
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    await requireService(tx, actor.tenantId, serviceId);
    if (input.name !== undefined) {
      const others = await tx
        .select({ id: services.id, name: services.name })
        .from(services)
        .where(eq(services.tenantId, actor.tenantId));
      const wanted = input.name.toLowerCase();
      if (others.some((s) => s.id !== serviceId && s.name.toLowerCase() === wanted)) {
        throw conflict('There is already a service with this name');
      }
    }
    // Only the fields that were sent. The key never changes, so past records keep their meaning.
    const changes = Object.fromEntries(
      Object.entries(input).filter(([, value]) => value !== undefined),
    );
    await tx
      .update(services)
      .set({ ...changes, updatedAt: clock(deps) })
      .where(and(eq(services.tenantId, actor.tenantId), eq(services.id, serviceId)));
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'service.updated',
      targetType: 'service',
      targetId: serviceId,
      metadata: { fields: Object.keys(changes) },
    });
    return requireService(tx, actor.tenantId, serviceId);
  });
}

/**
 * Replaces a service's questions with the given list, in the given order. A question sent with
 * its `id` keeps its identity and key; one without an id is new; any not mentioned is removed.
 */
export async function putServiceQuestions(
  deps: SetupDeps,
  actor: TenantActor,
  serviceId: string,
  input: z.infer<typeof putQuestionsRequestSchema>,
): Promise<Service> {
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    const service = await requireService(tx, actor.tenantId, serviceId);
    const current = new Map(service.questions.map((q) => [q.id, q]));
    const kept = new Set<string>();
    for (const question of input.questions) {
      if (question.id === undefined) continue;
      if (!current.has(question.id)) throw notFound('Question');
      if (kept.has(question.id)) throw ruleViolation('A question appears twice');
      kept.add(question.id);
    }

    const removed = [...current.keys()].filter((id) => !kept.has(id));
    if (removed.length > 0) {
      await tx
        .delete(serviceQuestions)
        .where(
          and(eq(serviceQuestions.tenantId, actor.tenantId), inArray(serviceQuestions.id, removed)),
        );
    }

    const takenKeys = new Set(service.questions.filter((q) => kept.has(q.id)).map((q) => q.key));
    const now = clock(deps);
    for (const [index, question] of input.questions.entries()) {
      const fields = {
        prompt: question.prompt,
        answerType: question.answerType,
        options: question.options,
        required: question.required,
        sortOrder: index,
      };
      if (question.id !== undefined) {
        await tx
          .update(serviceQuestions)
          .set({ ...fields, updatedAt: now })
          .where(
            and(
              eq(serviceQuestions.tenantId, actor.tenantId),
              eq(serviceQuestions.id, question.id),
            ),
          );
      } else {
        const key = freeKey(toKey(question.prompt), takenKeys);
        takenKeys.add(key);
        await tx
          .insert(serviceQuestions)
          .values({ id: newId(), tenantId: actor.tenantId, serviceId, key, ...fields });
      }
    }
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'service.questions_updated',
      targetType: 'service',
      targetId: serviceId,
      metadata: { count: input.questions.length, removed: removed.length },
    });
    return requireService(tx, actor.tenantId, serviceId);
  });
}

// ---- Templates ----

export async function listTemplates(
  deps: SetupDeps,
  actor: TenantActor,
): Promise<TemplateSummary[]> {
  const applied = await withTenant(deps.db, actor.tenantId, (tx) =>
    tx.select().from(tenantTemplates).where(eq(tenantTemplates.tenantId, actor.tenantId)),
  );
  const versions = new Map(applied.map((row) => [row.templateKey, row.version]));
  return TEMPLATES.map((template) => ({
    key: template.key,
    name: template.name,
    industry: template.industry,
    version: template.version,
    description: template.description,
    serviceCount: template.services.length,
    appliedVersion: versions.get(template.key) ?? null,
  }));
}

export interface ApplyTemplateResult {
  key: string;
  version: number;
  servicesAdded: number;
  questionsAdded: number;
}

/**
 * Adds a template's services and questions to the business.
 *
 * Safe to repeat: services are matched by key and questions by key within their service, so a
 * second run adds nothing, and a later template version adds only what is new. Nothing the
 * business has renamed, edited or switched off is touched, and nothing is ever removed.
 */
export async function applyTemplate(
  deps: SetupDeps,
  actor: TenantActor,
  key: string,
): Promise<ApplyTemplateResult> {
  const template = findTemplate(key);
  if (!template) throw notFound('Template');

  return withTenant(deps.db, actor.tenantId, async (tx) => {
    const existing = await tx
      .select({ id: services.id, key: services.key })
      .from(services)
      .where(eq(services.tenantId, actor.tenantId));
    const idByKey = new Map(existing.map((row) => [row.key, row.id]));
    let servicesAdded = 0;
    let questionsAdded = 0;

    for (const [index, service] of template.services.entries()) {
      let serviceId = idByKey.get(service.key);
      if (!serviceId) {
        const inserted = await tx
          .insert(services)
          .values({
            id: newId(),
            tenantId: actor.tenantId,
            key: service.key,
            name: service.name,
            description: service.description,
            category: service.category,
            durationMinutes: service.durationMinutes,
            emergencyEligible: service.emergencyEligible,
            templateKey: template.key,
            templateVersion: template.version,
            sortOrder: existing.length + index,
          })
          // A concurrent run of the same template may have inserted it first.
          .onConflictDoNothing({ target: [services.tenantId, services.key] })
          .returning({ id: services.id });
        if (inserted[0]) {
          serviceId = inserted[0].id;
          servicesAdded += 1;
        } else {
          const [row] = await tx
            .select({ id: services.id })
            .from(services)
            .where(and(eq(services.tenantId, actor.tenantId), eq(services.key, service.key)));
          serviceId = row?.id;
        }
      }
      if (!serviceId || service.questions.length === 0) continue;

      const added = await tx
        .insert(serviceQuestions)
        .values(
          service.questions.map((question, order) => ({
            id: newId(),
            tenantId: actor.tenantId,
            serviceId,
            key: question.key,
            prompt: question.prompt,
            answerType: question.answerType,
            options: question.options,
            required: question.required,
            sortOrder: 100 + order,
          })),
        )
        .onConflictDoNothing({ target: [serviceQuestions.serviceId, serviceQuestions.key] })
        .returning({ id: serviceQuestions.id });
      questionsAdded += added.length;
    }

    const now = clock(deps);
    await tx
      .insert(tenantTemplates)
      .values({
        tenantId: actor.tenantId,
        templateKey: template.key,
        version: template.version,
        appliedByUserId: actor.userId,
        appliedAt: now,
      })
      .onConflictDoUpdate({
        target: [tenantTemplates.tenantId, tenantTemplates.templateKey],
        set: { version: template.version, appliedByUserId: actor.userId, appliedAt: now },
      });
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'template.applied',
      targetType: 'template',
      targetId: template.key,
      metadata: { version: template.version, servicesAdded, questionsAdded },
    });
    return { key: template.key, version: template.version, servicesAdded, questionsAdded };
  });
}

// ---- Pricebook ----

const toPriceItem = (row: typeof priceItems.$inferSelect): PriceItem => ({
  id: row.id,
  serviceId: row.serviceId,
  name: row.name,
  kind: row.kind,
  amountCents: row.amountCents,
  maxAmountCents: row.maxAmountCents,
  unitLabel: row.unitLabel,
  taxable: row.taxable,
  active: row.active,
});

export async function listPriceItems(
  deps: SetupDeps,
  actor: TenantActor,
): Promise<{ items: PriceItem[]; currency: Currency | null }> {
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    const rows = await tx
      .select()
      .from(priceItems)
      .where(eq(priceItems.tenantId, actor.tenantId))
      .orderBy(asc(priceItems.name), asc(priceItems.id));
    const profile = await readProfileRow(tx, actor.tenantId);
    return { items: rows.map(toPriceItem), currency: profile?.currency ?? null };
  });
}

/** Prices have no meaning without a currency, so the business must choose one first. */
async function assertPricingReady(tx: Tx, tenantId: string, serviceId: string | null) {
  const profile = await readProfileRow(tx, tenantId);
  if (!profile?.currency) {
    throw ruleViolation('Save the business details, including the currency, before adding prices');
  }
  if (serviceId) {
    const [service] = await tx
      .select({ id: services.id })
      .from(services)
      .where(and(eq(services.tenantId, tenantId), eq(services.id, serviceId)));
    if (!service) throw notFound('Service');
  }
}

export async function createPriceItem(
  deps: SetupDeps,
  actor: TenantActor,
  input: PriceItemInput,
): Promise<PriceItem> {
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    await assertPricingReady(tx, actor.tenantId, input.serviceId);
    const count = await tx
      .select({ id: priceItems.id })
      .from(priceItems)
      .where(eq(priceItems.tenantId, actor.tenantId));
    if (count.length >= MAX_PRICE_ITEMS) {
      throw ruleViolation(`A pricebook can have at most ${MAX_PRICE_ITEMS} prices`);
    }
    const [row] = await tx
      .insert(priceItems)
      .values({ id: newId(), tenantId: actor.tenantId, ...input })
      .returning();
    if (!row) throw new Error('Price was not created');
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'price.created',
      targetType: 'price_item',
      targetId: row.id,
      metadata: {
        kind: row.kind,
        amountCents: row.amountCents,
        maxAmountCents: row.maxAmountCents,
      },
    });
    return toPriceItem(row);
  });
}

export async function updatePriceItem(
  deps: SetupDeps,
  actor: TenantActor,
  priceItemId: string,
  input: PriceItemInput,
): Promise<PriceItem> {
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    const [before] = await tx
      .select()
      .from(priceItems)
      .where(and(eq(priceItems.tenantId, actor.tenantId), eq(priceItems.id, priceItemId)));
    if (!before) throw notFound('Price');
    await assertPricingReady(tx, actor.tenantId, input.serviceId);
    const [row] = await tx
      .update(priceItems)
      .set({ ...input, updatedAt: clock(deps) })
      .where(and(eq(priceItems.tenantId, actor.tenantId), eq(priceItems.id, priceItemId)))
      .returning();
    if (!row) throw notFound('Price');
    // Price changes are recorded with before and after, so a disputed quote can be explained.
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'price.updated',
      targetType: 'price_item',
      targetId: row.id,
      metadata: {
        before: {
          kind: before.kind,
          amountCents: before.amountCents,
          maxAmountCents: before.maxAmountCents,
        },
        after: { kind: row.kind, amountCents: row.amountCents, maxAmountCents: row.maxAmountCents },
      },
    });
    return toPriceItem(row);
  });
}

export async function deletePriceItem(
  deps: SetupDeps,
  actor: TenantActor,
  priceItemId: string,
): Promise<void> {
  await withTenant(deps.db, actor.tenantId, async (tx) => {
    const [removed] = await tx
      .delete(priceItems)
      .where(and(eq(priceItems.tenantId, actor.tenantId), eq(priceItems.id, priceItemId)))
      .returning();
    if (!removed) throw notFound('Price');
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'price.deleted',
      targetType: 'price_item',
      targetId: priceItemId,
      metadata: { kind: removed.kind, amountCents: removed.amountCents },
    });
  });
}

// ---- Team skills ----

export async function listTeamSkills(
  deps: SetupDeps,
  actor: TenantActor,
): Promise<Array<{ membershipId: string; serviceIds: string[] }>> {
  const rows = await withTenant(deps.db, actor.tenantId, (tx) =>
    tx.select().from(memberServices).where(eq(memberServices.tenantId, actor.tenantId)),
  );
  const byMember = new Map<string, string[]>();
  for (const row of rows) {
    byMember.set(row.membershipId, [...(byMember.get(row.membershipId) ?? []), row.serviceId]);
  }
  return [...byMember.entries()].map(([membershipId, serviceIds]) => ({
    membershipId,
    serviceIds,
  }));
}

/** Sets the services a team member can carry out. Both must belong to this business. */
export async function setMemberSkills(
  deps: SetupDeps,
  actor: TenantActor,
  membershipId: string,
  serviceIds: string[],
): Promise<string[]> {
  const wanted = [...new Set(serviceIds)];
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    const [member] = await tx
      .select({ id: memberships.id })
      .from(memberships)
      .where(and(eq(memberships.tenantId, actor.tenantId), eq(memberships.id, membershipId)));
    if (!member) throw notFound('Team member');
    if (wanted.length > 0) {
      const found = await tx
        .select({ id: services.id })
        .from(services)
        .where(and(eq(services.tenantId, actor.tenantId), inArray(services.id, wanted)));
      if (found.length !== wanted.length) throw notFound('Service');
    }
    await tx
      .delete(memberServices)
      .where(
        and(
          eq(memberServices.tenantId, actor.tenantId),
          eq(memberServices.membershipId, membershipId),
        ),
      );
    if (wanted.length > 0) {
      await tx
        .insert(memberServices)
        .values(wanted.map((serviceId) => ({ tenantId: actor.tenantId, membershipId, serviceId })));
    }
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'member.skills_updated',
      targetType: 'membership',
      targetId: membershipId,
      metadata: { count: wanted.length },
    });
    return wanted;
  });
}
