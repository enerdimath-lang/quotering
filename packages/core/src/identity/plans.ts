import {
  and,
  eq,
  gte,
  inArray,
  isNull,
  schema,
  sql,
  withPlatform,
  withTenant,
  type Tx,
} from '@quotering/db';
import {
  entitledFeatures,
  FEATURE_LABELS,
  featureOverridesSchema,
  monthStart,
  PLAN_DEFINITIONS,
  type Feature,
  type FeatureOverrides,
  type Plan,
  type PlanResponse,
} from '@quotering/shared';
import { AppError, notFound } from '../errors';
import { recordAudit } from './audit';
import { clock, type IdentityDeps } from './context';
import type { AuthenticatedUser } from './auth';
import { assertPlatformAdmin } from './platform';
import type { TenantActor } from './tenants';

const { invitations, memberships, messages, tenants } = schema;

export interface Entitlements {
  plan: Plan;
  features: ReadonlySet<Feature>;
  limits: (typeof PLAN_DEFINITIONS)[Plan]['limits'];
}

const parseOverrides = (stored: unknown): FeatureOverrides => {
  const parsed = featureOverridesSchema.safeParse(stored ?? {});
  return parsed.success ? parsed.data : {};
};

export function entitlementsOf(plan: Plan, overrides: unknown): Entitlements {
  return {
    plan,
    features: new Set(entitledFeatures(plan, parseOverrides(overrides))),
    limits: PLAN_DEFINITIONS[plan].limits,
  };
}

/** What a business may use, read in its own transaction. */
export async function readEntitlements(tx: Tx, tenantId: string): Promise<Entitlements> {
  const [row] = await tx
    .select({ plan: tenants.plan, overrides: tenants.featureOverrides })
    .from(tenants)
    .where(eq(tenants.id, tenantId));
  return entitlementsOf(row?.plan ?? 'trial', row?.overrides);
}

export const featureUnavailable = (feature: Feature) =>
  new AppError(
    'feature_unavailable',
    `${FEATURE_LABELS[feature]} is not part of this business's plan`,
  );

/** Refuses when the business's plan does not include the feature. */
export async function assertFeature(
  deps: Pick<IdentityDeps, 'db'>,
  tenantId: string,
  feature: Feature,
): Promise<void> {
  const entitlements = await withTenant(deps.db, tenantId, (tx) => readEntitlements(tx, tenantId));
  if (!entitlements.features.has(feature)) throw featureUnavailable(feature);
}

/** Messages sent, or on their way, to customers since the start of the month. */
export async function messagesThisMonth(tx: Tx, tenantId: string, now: Date): Promise<number> {
  const [row] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(messages)
    .where(
      and(
        eq(messages.tenantId, tenantId),
        eq(messages.direction, 'outbound'),
        inArray(messages.status, ['queued', 'sending', 'sent', 'delivered', 'unconfirmed']),
        gte(messages.createdAt, monthStart(now)),
      ),
    );
  return row?.n ?? 0;
}

/** Active members plus invitations still open. */
export async function seatsInUse(tx: Tx, tenantId: string, now: Date): Promise<number> {
  const [members] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(memberships)
    .where(and(eq(memberships.tenantId, tenantId), eq(memberships.status, 'active')));
  const [open] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(invitations)
    .where(
      and(
        eq(invitations.tenantId, tenantId),
        isNull(invitations.acceptedAt),
        isNull(invitations.revokedAt),
        sql`${invitations.expiresAt} > ${now.toISOString()}::timestamptz`,
      ),
    );
  return (members?.n ?? 0) + (open?.n ?? 0);
}

export async function getPlan(deps: IdentityDeps, actor: TenantActor): Promise<PlanResponse> {
  const now = clock(deps);
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    const entitlements = await readEntitlements(tx, actor.tenantId);
    return {
      plan: entitlements.plan,
      label: PLAN_DEFINITIONS[entitlements.plan].label,
      features: [...entitlements.features],
      limits: entitlements.limits,
      usage: {
        members: await seatsInUse(tx, actor.tenantId, now),
        messagesThisMonth: await messagesThisMonth(tx, actor.tenantId, now),
        monthStart: monthStart(now).toISOString(),
      },
    };
  });
}

/** The platform changes a business's plan and overrides. Recorded in the business's activity log. */
export async function setTenantPlan(
  deps: IdentityDeps,
  admin: AuthenticatedUser,
  tenantId: string,
  input: { plan: Plan; overrides: FeatureOverrides },
): Promise<void> {
  assertPlatformAdmin(admin);
  await withPlatform(deps.db, async (tx) => {
    const [before] = await tx
      .select({ plan: tenants.plan })
      .from(tenants)
      .where(eq(tenants.id, tenantId));
    if (!before) throw notFound('Business');
    await tx
      .update(tenants)
      .set({ plan: input.plan, featureOverrides: input.overrides, updatedAt: clock(deps) })
      .where(eq(tenants.id, tenantId));
    await recordAudit(tx, {
      tenantId,
      actorUserId: admin.id,
      action: 'platform.plan_changed',
      targetType: 'tenant',
      targetId: tenantId,
      metadata: { from: before.plan, to: input.plan, overrides: input.overrides },
    });
  });
}
