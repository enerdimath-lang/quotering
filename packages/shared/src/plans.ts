import { z } from 'zod';

/**
 * Plans and features. What a business may use is its plan's features, changed by any override the
 * platform set for it. The API refuses a feature the business does not have; the screens only hide
 * it.
 */

export const FEATURES = [
  'assistant',
  'campaigns',
  'integrations',
  'payments',
  'reports_export',
] as const;
export type Feature = (typeof FEATURES)[number];
export const FEATURE_LABELS: Record<Feature, string> = {
  assistant: 'Assistant that answers customers',
  campaigns: 'Campaigns',
  integrations: 'Integrations, webhooks and API keys',
  payments: 'Payments',
  reports_export: 'Report downloads',
};

export const PLANS = ['trial', 'starter', 'pro'] as const;
export type Plan = (typeof PLANS)[number];

export interface PlanDefinition {
  label: string;
  features: readonly Feature[];
  limits: {
    /** Active members and open invitations together. */
    members: number;
    /** Messages sent to customers in one calendar month (UTC). Null for no limit. */
    messagesPerMonth: number | null;
  };
}

export const PLAN_DEFINITIONS: Record<Plan, PlanDefinition> = {
  trial: {
    label: 'Trial',
    features: FEATURES,
    limits: { members: 25, messagesPerMonth: 500 },
  },
  starter: {
    label: 'Starter',
    features: ['assistant', 'reports_export'],
    limits: { members: 5, messagesPerMonth: 1000 },
  },
  pro: {
    label: 'Pro',
    features: FEATURES,
    limits: { members: 50, messagesPerMonth: null },
  },
};

export const featureOverridesSchema = z.partialRecord(z.enum(FEATURES), z.boolean());
export type FeatureOverrides = z.infer<typeof featureOverridesSchema>;

/** The features a business has: its plan's, with each override applied. */
export function entitledFeatures(plan: Plan, overrides: FeatureOverrides): Feature[] {
  const included = new Set<Feature>(PLAN_DEFINITIONS[plan].features);
  for (const feature of FEATURES) {
    const override = overrides[feature];
    if (override === true) included.add(feature);
    if (override === false) included.delete(feature);
  }
  return FEATURES.filter((feature) => included.has(feature));
}

/** The first moment of the calendar month (UTC) an instant falls in. */
export function monthStart(instant: Date): Date {
  return new Date(Date.UTC(instant.getUTCFullYear(), instant.getUTCMonth(), 1));
}

export const planResponseSchema = z.object({
  plan: z.enum(PLANS),
  label: z.string(),
  features: z.array(z.enum(FEATURES)),
  limits: z.object({ members: z.number().int(), messagesPerMonth: z.number().int().nullable() }),
  usage: z.object({
    members: z.number().int(),
    messagesThisMonth: z.number().int(),
    monthStart: z.iso.datetime(),
  }),
});
export type PlanResponse = z.infer<typeof planResponseSchema>;

export const setPlanRequestSchema = z.object({
  plan: z.enum(PLANS),
  overrides: featureOverridesSchema.default({}),
});
