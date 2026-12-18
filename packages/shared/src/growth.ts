import { z } from 'zod';
import { CURRENCIES } from './business';
import { idSchema } from './identity';

/**
 * Growth: payments for accepted quotes, review requests and feedback, and campaigns to past
 * customers.
 *
 * Three rules hold throughout: a payment is paid only when the payment provider says so in a
 * verified notification, never because a browser came back; a review request goes to every
 * eligible customer whatever they think of the work, and asking for feedback never decides who
 * is asked for a review; a campaign reaches only customers who agreed to marketing, have not opted
 * out and have not heard from a campaign recently.
 */

// ---- Payments ----

export const PAYMENT_PROVIDERS = ['stripe'] as const;
export type PaymentProviderName = (typeof PAYMENT_PROVIDERS)[number];
export const PAYMENT_STATUSES = ['pending', 'paid', 'expired', 'cancelled'] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];
export const PAYMENT_STATUS_LABELS: Record<PaymentStatus, string> = {
  pending: 'Waiting for payment',
  paid: 'Paid',
  expired: 'Link expired',
  cancelled: 'Cancelled',
};

/** A business's own Stripe account. The key and secret are never returned. */
export const paymentConnectionSchema = z.object({
  /** False when the server cannot store credentials. */
  available: z.boolean(),
  connected: z.boolean(),
  /** The key's kind and last four characters. */
  keyHint: z.string().nullable(),
  liveMode: z.boolean(),
  connectedAt: z.iso.datetime().nullable(),
  /** The address to enter in Stripe's dashboard as the notification endpoint. */
  webhookUrl: z.string(),
});
export type PaymentConnection = z.infer<typeof paymentConnectionSchema>;
export const savePaymentConnectionSchema = z.object({
  secretKey: z.string().trim().min(10).max(200),
  webhookSecret: z.string().trim().min(10).max(200),
});

export const paymentSchema = z.object({
  id: idSchema,
  quoteId: idSchema,
  quoteNumber: z.number().int(),
  contactName: z.string(),
  amountCents: z.number().int(),
  currency: z.enum(CURRENCIES),
  status: z.enum(PAYMENT_STATUSES),
  /** The payment page. Present while the payment is waiting. */
  url: z.string().nullable(),
  createdAt: z.iso.datetime(),
  paidAt: z.iso.datetime().nullable(),
});
export type Payment = z.infer<typeof paymentSchema>;
export const paymentListSchema = z.object({ items: z.array(paymentSchema) });
export const paymentListQuerySchema = z.object({
  quoteId: idSchema.optional(),
  status: z.enum(PAYMENT_STATUSES).optional(),
});

export const requestPaymentSchema = z.object({
  quoteId: idSchema,
  /** Text the link to the customer, when the send rules allow. */
  notify: z.boolean().default(true),
});
export const requestPaymentResponseSchema = z.object({
  payment: paymentSchema,
  delivery: z.enum(['queued', 'blocked', 'no_channel', 'not_sent']),
  blockedReason: z.string().nullable(),
});

// ---- Reviews and feedback ----

export const reviewSettingsSchema = z.object({
  enabled: z.boolean().default(false),
  /** Where customers leave a review, for example the business's Google review link. */
  reviewUrl: z
    .string()
    .trim()
    .max(500)
    .nullable()
    .default(null)
    .transform((value) => (value === '' ? null : value))
    .refine((value) => {
      if (value === null) return true;
      try {
        return new URL(value).protocol === 'https:';
      } catch {
        return false;
      }
    }, 'Use an https address'),
  /** Hours after a completed visit before the request is sent. */
  delayHours: z.number().int().min(1).max(72).default(2),
});
export type ReviewSettings = z.infer<typeof reviewSettingsSchema>;
export const reviewSettingsResponseSchema = z.object({
  enabled: z.boolean(),
  reviewUrl: z.string().nullable(),
  delayHours: z.number().int(),
});

/** A customer is asked for a review at most once in this many days. */
export const REVIEW_REQUEST_GAP_DAYS = 90;

export const feedbackRequestSchema = z.object({
  rating: z.number().int().min(1).max(5),
  comment: z
    .string()
    .trim()
    .max(1000)
    .nullable()
    .default(null)
    .transform((value) => (value === '' ? null : value)),
});
export const publicFeedbackPageSchema = z.object({
  businessName: z.string(),
  /** Shown to everyone, before and after they give feedback, whatever their rating. */
  reviewUrl: z.string().nullable(),
  answered: z.boolean(),
});
export const reviewRequestSchema = z.object({
  id: idSchema,
  contactName: z.string(),
  appointmentId: idSchema,
  status: z.enum(['sent', 'blocked', 'no_channel']),
  blockedReason: z.string().nullable(),
  rating: z.number().int().nullable(),
  comment: z.string().nullable(),
  createdAt: z.iso.datetime(),
  answeredAt: z.iso.datetime().nullable(),
});
export type ReviewRequest = z.infer<typeof reviewRequestSchema>;
export const reviewRequestListSchema = z.object({ items: z.array(reviewRequestSchema) });

// ---- Campaigns ----

export const CAMPAIGN_KINDS = ['reactivation', 'seasonal', 'estimate_follow_up'] as const;
export type CampaignKind = (typeof CAMPAIGN_KINDS)[number];
export const CAMPAIGN_KIND_LABELS: Record<CampaignKind, string> = {
  reactivation: 'Customers not seen for a while',
  seasonal: 'Past customers of a service',
  estimate_follow_up: 'Quotes that were never answered',
};
/** A customer receives at most one campaign message in this many days. */
export const CAMPAIGN_GAP_DAYS = 30;
export const MAX_CAMPAIGN_RECIPIENTS = 2000;

export const campaignAudienceSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('reactivation'),
    /** Last completed visit at least this many months ago. */
    monthsSinceVisit: z.number().int().min(3).max(36),
  }),
  z.object({
    kind: z.literal('seasonal'),
    /** Customers with a completed visit for this service, or for any service when null. */
    serviceId: idSchema.nullable(),
  }),
  z.object({
    kind: z.literal('estimate_follow_up'),
    /** Quotes sent at least this many days ago with no answer. */
    daysSinceSent: z.number().int().min(3).max(180),
  }),
]);
export type CampaignAudience = z.infer<typeof campaignAudienceSchema>;

export const campaignRequestSchema = z.object({
  name: z.string().trim().min(2, 'Name this campaign').max(80),
  audience: campaignAudienceSchema,
  message: z
    .string()
    .trim()
    .min(10, 'Write the message')
    .max(300, 'Keep it to 300 characters')
    .refine((value) => !/https?:\/\/(?!\S*\.\S)/i.test(value), 'Check the address in the message'),
  /** What the campaign cost, for cost per booked job. Optional. */
  costCents: z.number().int().min(0).max(100_000_000).nullable().default(null),
});
export type CampaignRequest = z.infer<typeof campaignRequestSchema>;

export const AUDIENCE_EXCLUSIONS = [
  'no_marketing_consent',
  'opted_out',
  'recently_contacted',
  'no_phone',
] as const;
export type AudienceExclusion = (typeof AUDIENCE_EXCLUSIONS)[number];
export const AUDIENCE_EXCLUSION_LABELS: Record<AudienceExclusion, string> = {
  no_marketing_consent: 'Did not agree to marketing',
  opted_out: 'Opted out',
  recently_contacted: `Heard from a campaign in the last ${CAMPAIGN_GAP_DAYS} days`,
  no_phone: 'No phone number',
};
export const audiencePreviewSchema = z.object({
  matching: z.number().int(),
  eligible: z.number().int(),
  excluded: z.record(z.enum(AUDIENCE_EXCLUSIONS), z.number().int()),
});
export type AudiencePreview = z.infer<typeof audiencePreviewSchema>;

export const campaignSchema = z.object({
  id: idSchema,
  name: z.string(),
  kind: z.enum(CAMPAIGN_KINDS),
  audience: z.record(z.string(), z.unknown()),
  message: z.string(),
  costCents: z.number().int().nullable(),
  status: z.enum(['draft', 'sent']),
  createdAt: z.iso.datetime(),
  sentAt: z.iso.datetime().nullable(),
  createdByName: z.string().nullable(),
});
export type Campaign = z.infer<typeof campaignSchema>;
export const campaignListSchema = z.object({ items: z.array(campaignSchema) });

export const campaignResultsSchema = z.object({
  campaign: campaignSchema,
  recipients: z.number().int(),
  /** Messages that went out. */
  sent: z.number().int(),
  /** Held back by the send rules, with the count per reason. */
  blocked: z.record(z.string(), z.number().int()),
  /** Recipients who wrote back within 14 days. */
  replied: z.number().int(),
  /** Recipients with a visit booked within 30 days. */
  booked: z.number().int(),
  /** Payments confirmed for recipients within 60 days. Null when payments are not set up. */
  paidCents: z.number().int().nullable(),
  /** costCents / booked. Null unless the cost was entered and at least one visit was booked. */
  costPerBookedCents: z.number().int().nullable(),
});
export type CampaignResults = z.infer<typeof campaignResultsSchema>;

/** Cost per booked job: only when there is a cost and something was booked. Rounded to cents. */
export function costPerBooked(costCents: number | null, booked: number): number | null {
  if (costCents === null || booked <= 0) return null;
  return Math.round(costCents / booked);
}

/** Every first message of a campaign ends with this, so customers know how to stop them. */
export const CAMPAIGN_OPT_OUT = 'Reply STOP to opt out.';
