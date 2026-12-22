import { z } from 'zod';
import { amountCentsSchema, CURRENCIES, MAX_AMOUNT_CENTS, type PRICE_KINDS } from './business';
import { idSchema } from './identity';
import { idempotencyKeySchema } from './leads';

/**
 * Pricing: the rules a business sets, the calculation that turns them into an indicative range,
 * and quotes.
 *
 * The calculation is plain arithmetic on whole cents. Nothing in it reads a clock, a random
 * number or a model, so the same inputs and the same rules always give the same answer. Rules are
 * stored as numbered versions; an estimate keeps the version it was made with.
 */

// ---- Rules ----

export const COMPLEXITY_LEVELS = ['simple', 'standard', 'complex'] as const;
export type Complexity = (typeof COMPLEXITY_LEVELS)[number];
export const COMPLEXITY_LABELS: Record<Complexity, string> = {
  simple: 'Simple',
  standard: 'Standard',
  complex: 'Complex',
};

export const MAX_ZONES = 20;
const percent = (min: number, max: number) => z.number().int().min(min).max(max);

/** The start of a postal code, compared without spaces and in upper case. */
const compactPostal = (value: string): string => value.replace(/\s+/g, '').toUpperCase();

const zoneSchema = z.object({
  name: z.string().trim().min(1, 'Name this zone').max(60),
  /** Postal codes that start with any of these are in the zone. */
  prefixes: z
    .array(
      z
        .string()
        .transform(compactPostal)
        .pipe(z.string().regex(/^[A-Z0-9]{1,10}$/, 'Use letters and digits only')),
    )
    .min(1, 'Add at least one postal code start')
    .max(50),
  /** Added to or taken off the price of the work, in percent. */
  adjustmentPercent: percent(-50, 200),
});
export type PricingZone = z.infer<typeof zoneSchema>;

export const pricingRulesSchema = z
  .object({
    /** Price of one hour of work. Null when labour is not charged by the hour. */
    laborRateCents: amountCentsSchema.nullable().default(null),
    /** Charged once per visit, before anything else. */
    calloutFeeCents: amountCentsSchema.default(0),
    /** The least a job costs before tax. */
    minimumChargeCents: amountCentsSchema.default(0),
    /** What the work costs at each level of difficulty, as a percentage of the standard price. */
    complexityPercent: z
      .object({
        simple: percent(50, 400).default(100),
        standard: percent(50, 400).default(100),
        complex: percent(50, 400).default(125),
      })
      .default({ simple: 100, standard: 100, complex: 125 }),
    zones: z.array(zoneSchema).max(MAX_ZONES).default([]),
    /** A postal code outside every zone: use the plain price, or ask for an inspection. */
    unknownZone: z.enum(['base', 'needs_inspection']).default('base'),
    /** Added for an emergency, in percent. */
    emergencyPercent: percent(0, 200).default(0),
    /** Tax in hundredths of a percent: 825 is 8.25%. */
    taxRateBps: z.number().int().min(0).max(3000).default(0),
    /** How far above a "starting at" price the top of the range sits, in percent. */
    startingAtSpreadPercent: percent(0, 100).default(25),
    /** A quote above this total needs approval before it is sent. Null for no limit. */
    approvalThresholdCents: amountCentsSchema.nullable().default(null),
    quoteValidDays: z.number().int().min(1).max(180).default(30),
    /** Days after sending at which the customer is reminded once. Null for no reminder. */
    followUpAfterDays: z.number().int().min(1).max(30).nullable().default(3),
  })
  .superRefine((rules, context) => {
    const seen = new Map<string, number>();
    rules.zones.forEach((zone, index) => {
      for (const prefix of zone.prefixes) {
        const other = seen.get(prefix);
        if (other !== undefined && other !== index) {
          context.addIssue({
            code: 'custom',
            path: ['zones', index, 'prefixes'],
            message: `${prefix} is already in another zone`,
          });
        }
        seen.set(prefix, index);
      }
    });
  });
export type PricingRules = z.infer<typeof pricingRulesSchema>;

/** The rules of a business that has not set any. */
export const defaultPricingRules = (): PricingRules => pricingRulesSchema.parse({});

/** The same shape, for responses: no defaults, no transforms. */
export const pricingRulesResponseSchema = z.object({
  laborRateCents: z.number().int().nullable(),
  calloutFeeCents: z.number().int(),
  minimumChargeCents: z.number().int(),
  complexityPercent: z.object({
    simple: z.number().int(),
    standard: z.number().int(),
    complex: z.number().int(),
  }),
  zones: z.array(
    z.object({
      name: z.string(),
      prefixes: z.array(z.string()),
      adjustmentPercent: z.number().int(),
    }),
  ),
  unknownZone: z.enum(['base', 'needs_inspection']),
  emergencyPercent: z.number().int(),
  taxRateBps: z.number().int(),
  startingAtSpreadPercent: z.number().int(),
  approvalThresholdCents: z.number().int().nullable(),
  quoteValidDays: z.number().int(),
  followUpAfterDays: z.number().int().nullable(),
});
export const pricingRulesVersionSchema = z.object({
  /** 0 when the business has saved no rules and the defaults apply. */
  version: z.number().int(),
  rules: pricingRulesResponseSchema,
  currency: z.enum(CURRENCIES).nullable(),
  savedAt: z.iso.datetime().nullable(),
  savedByName: z.string().nullable(),
});
export type PricingRulesVersion = z.infer<typeof pricingRulesVersionSchema>;
export const pricingRulesHistorySchema = z.object({
  items: z.array(
    z.object({
      version: z.number().int(),
      savedAt: z.iso.datetime(),
      savedByName: z.string().nullable(),
    }),
  ),
});

// ---- The calculation ----

/** A quantity with at most two decimals, held as hundredths so the arithmetic stays whole. */
export const quantitySchema = z
  .number()
  .min(0, 'A quantity cannot be negative')
  .max(100_000, 'This quantity is too large')
  .refine(
    (value) => Math.abs(value * 100 - Math.round(value * 100)) < 1e-6,
    'Use at most two decimals',
  );
export const toHundredths = (quantity: number): number => Math.round(quantity * 100);

export const ESTIMATE_REASONS = [
  'quote_required_item',
  'missing_answers',
  'unknown_zone',
  'nothing_priced',
] as const;
export type EstimateReason = (typeof ESTIMATE_REASONS)[number];
export const ESTIMATE_REASON_LABELS: Record<EstimateReason, string> = {
  quote_required_item: 'A chosen item is priced only after an inspection',
  missing_answers: 'Required questions about the job are not answered yet',
  unknown_zone: 'The postal code is outside the pricing zones',
  nothing_priced: 'Nothing with a price was chosen',
};

export interface EngineLine {
  name: string;
  kind: (typeof PRICE_KINDS)[number];
  amountCents: number | null;
  maxAmountCents: number | null;
  taxable: boolean;
  /** Units, or hours for an hourly price, in hundredths. */
  quantityHundredths: number;
}

export interface EngineInput {
  rules: PricingRules;
  lines: readonly EngineLine[];
  laborMinutes: number;
  materialsCents: number;
  complexity: Complexity;
  postalCode: string | null;
  isEmergency: boolean;
  /** Required intake questions that have no answer. */
  missingAnswers: readonly string[];
}

export interface BreakdownLine {
  label: string;
  lowCents: number;
  highCents: number;
}

export type EngineResult =
  | {
      outcome: 'needs_inspection';
      reasons: EstimateReason[];
      zone: string | null;
    }
  | {
      outcome: 'range';
      reasons: [];
      zone: string | null;
      /** Before tax. */
      lowCents: number;
      highCents: number;
      taxLowCents: number;
      taxHighCents: number;
      totalLowCents: number;
      totalHighCents: number;
      minimumApplied: boolean;
      breakdown: BreakdownLine[];
    };

/** Half away from zero, on whole numbers only. */
const scale = (cents: number, numerator: number, denominator: number): number =>
  Math.round((cents * numerator) / denominator);

/**
 * The zone a postal code falls in: the one with the longest matching start. Null when the code is
 * missing or matches none.
 */
export function zoneFor(rules: PricingRules, postalCode: string | null): PricingZone | null {
  if (!postalCode) return null;
  const code = compactPostal(postalCode);
  let best: { zone: PricingZone; length: number } | null = null;
  for (const zone of rules.zones) {
    for (const prefix of zone.prefixes) {
      if (code.startsWith(prefix) && (!best || prefix.length > best.length)) {
        best = { zone, length: prefix.length };
      }
    }
  }
  return best?.zone ?? null;
}

interface Part {
  label: string;
  low: number;
  high: number;
  taxable: boolean;
  /** Work is scaled by difficulty. Materials and the call-out fee are not. */
  work: boolean;
  /** Everything but materials is scaled by zone and emergency. */
  located: boolean;
}

/**
 * Works out an indicative price range, or says that the job needs an inspection and why.
 *
 * Order of the calculation: each line at its quantity; work scaled by difficulty; work and the
 * call-out fee scaled by zone, then by the emergency surcharge; lifted to the minimum charge;
 * tax on the taxable part. Every step rounds to whole cents.
 */
export function computeEstimate(input: EngineInput): EngineResult {
  const { rules } = input;
  const zone = zoneFor(rules, input.postalCode);
  const reasons: EstimateReason[] = [];
  if (input.lines.some((line) => line.kind === 'quote_required' || line.amountCents === null)) {
    reasons.push('quote_required_item');
  }
  if (input.missingAnswers.length > 0) reasons.push('missing_answers');
  if (rules.zones.length > 0 && !zone && rules.unknownZone === 'needs_inspection') {
    reasons.push('unknown_zone');
  }

  const parts: Part[] = [];
  for (const line of input.lines) {
    if (line.amountCents === null) continue;
    const unitHigh =
      line.kind === 'range' && line.maxAmountCents !== null
        ? line.maxAmountCents
        : line.kind === 'starting_at'
          ? scale(line.amountCents, 100 + rules.startingAtSpreadPercent, 100)
          : line.amountCents;
    parts.push({
      label: line.name,
      low: scale(line.amountCents, line.quantityHundredths, 100),
      high: scale(unitHigh, line.quantityHundredths, 100),
      taxable: line.taxable,
      work: true,
      located: true,
    });
  }
  if (rules.laborRateCents !== null && input.laborMinutes > 0) {
    const labor = scale(rules.laborRateCents, input.laborMinutes, 60);
    parts.push({
      label: 'Labour',
      low: labor,
      high: labor,
      taxable: true,
      work: true,
      located: true,
    });
  }
  if (rules.calloutFeeCents > 0) {
    parts.push({
      label: 'Call-out fee',
      low: rules.calloutFeeCents,
      high: rules.calloutFeeCents,
      taxable: true,
      work: false,
      located: true,
    });
  }
  if (input.materialsCents > 0) {
    parts.push({
      label: 'Materials',
      low: input.materialsCents,
      high: input.materialsCents,
      taxable: true,
      work: false,
      located: false,
    });
  }

  const priced = parts.some((part) => part.high > 0) || rules.minimumChargeCents > 0;
  if (!priced && reasons.length === 0) reasons.push('nothing_priced');
  if (reasons.length > 0) return { outcome: 'needs_inspection', reasons, zone: zone?.name ?? null };

  const difficulty = rules.complexityPercent[input.complexity];
  const location = 100 + (zone?.adjustmentPercent ?? 0);
  const urgency = 100 + (input.isEmergency ? rules.emergencyPercent : 0);
  const adjust = (cents: number, part: Part): number => {
    let value = cents;
    if (part.work) value = scale(value, difficulty, 100);
    if (part.located) {
      value = scale(value, location, 100);
      value = scale(value, urgency, 100);
    }
    return value;
  };

  let low = 0;
  let high = 0;
  let taxableLow = 0;
  let taxableHigh = 0;
  const breakdown: BreakdownLine[] = [];
  for (const part of parts) {
    const partLow = adjust(part.low, part);
    const partHigh = adjust(part.high, part);
    low += partLow;
    high += partHigh;
    if (part.taxable) {
      taxableLow += partLow;
      taxableHigh += partHigh;
    }
    breakdown.push({ label: part.label, lowCents: partLow, highCents: partHigh });
  }

  // The minimum is a price for coming out at all, so the difference is taxed like the work.
  const minimum = rules.minimumChargeCents;
  const minimumApplied = low < minimum;
  if (minimumApplied) {
    const liftLow = minimum - low;
    const liftHigh = Math.max(0, minimum - high);
    breakdown.push({ label: 'Up to the minimum charge', lowCents: liftLow, highCents: liftHigh });
    low += liftLow;
    high += liftHigh;
    taxableLow += liftLow;
    taxableHigh += liftHigh;
  }

  const taxLow = scale(taxableLow, rules.taxRateBps, 10_000);
  const taxHigh = scale(taxableHigh, rules.taxRateBps, 10_000);
  return {
    outcome: 'range',
    reasons: [],
    zone: zone?.name ?? null,
    lowCents: low,
    highCents: high,
    taxLowCents: taxLow,
    taxHighCents: taxHigh,
    totalLowCents: low + taxLow,
    totalHighCents: high + taxHigh,
    minimumApplied,
    breakdown,
  };
}

/** Shown with every estimate, wherever a customer or a member of staff can see it. */
export const INDICATIVE_NOTICE =
  'Indicative price. It can change after an inspection; the price is fixed only in a written quote.';

// ---- Estimates over the API ----

export const estimateRequestSchema = z.object({
  leadId: idSchema,
  lines: z
    .array(z.object({ priceItemId: idSchema, quantity: quantitySchema }))
    .max(30)
    .default([])
    .refine(
      (lines) => new Set(lines.map((line) => line.priceItemId)).size === lines.length,
      'Use each price once',
    ),
  laborMinutes: z.number().int().min(0).max(6000).default(0),
  materialsCents: amountCentsSchema.default(0),
  complexity: z.enum(COMPLEXITY_LEVELS).default('standard'),
  isEmergency: z.boolean().default(false),
  /** Set by a person who knows the job, to price it although intake questions are open. */
  ignoreMissingAnswers: z.boolean().default(false),
});
export type EstimateRequest = z.infer<typeof estimateRequestSchema>;

const breakdownSchema = z.array(
  z.object({ label: z.string(), lowCents: z.number().int(), highCents: z.number().int() }),
);
export const estimateSchema = z.object({
  id: idSchema,
  leadId: idSchema,
  /** Always true: an estimate is never a firm price. */
  indicative: z.literal(true),
  notice: z.string(),
  outcome: z.enum(['range', 'needs_inspection']),
  reasons: z.array(z.enum(ESTIMATE_REASONS)),
  rulesVersion: z.number().int(),
  currency: z.enum(CURRENCIES).nullable(),
  zone: z.string().nullable(),
  lowCents: z.number().int().nullable(),
  highCents: z.number().int().nullable(),
  taxLowCents: z.number().int().nullable(),
  taxHighCents: z.number().int().nullable(),
  totalLowCents: z.number().int().nullable(),
  totalHighCents: z.number().int().nullable(),
  minimumApplied: z.boolean(),
  breakdown: breakdownSchema,
  createdAt: z.iso.datetime(),
  createdByName: z.string().nullable(),
});
export type Estimate = z.infer<typeof estimateSchema>;
export const estimateListSchema = z.object({ items: z.array(estimateSchema) });

// ---- Quotes ----

export const QUOTE_STATUSES = [
  'draft',
  'pending_approval',
  'approved',
  'sent',
  'accepted',
  'rejected',
  'expired',
] as const;
export type QuoteStatus = (typeof QUOTE_STATUSES)[number];
export const QUOTE_STATUS_LABELS: Record<QuoteStatus, string> = {
  draft: 'Draft',
  pending_approval: 'Waiting for approval',
  approved: 'Approved',
  sent: 'Sent',
  accepted: 'Accepted',
  rejected: 'Declined',
  expired: 'Expired',
};
/** What is stored. `expired` is worked out from the date when a quote is read. */
export type StoredQuoteStatus = Exclude<QuoteStatus, 'expired'>;

export const MAX_QUOTE_LINES = 40;
export const quoteLineInputSchema = z.object({
  description: z.string().trim().min(2, 'Describe this line').max(200),
  quantity: quantitySchema.refine((value) => value > 0, 'Use a quantity above zero'),
  unitAmountCents: amountCentsSchema,
  taxable: z.boolean().default(true),
});
export type QuoteLineInput = z.infer<typeof quoteLineInputSchema>;

const quoteBody = {
  lines: z.array(quoteLineInputSchema).min(1, 'Add at least one line').max(MAX_QUOTE_LINES),
  /** Shown to the customer under the lines. */
  notes: z
    .string()
    .trim()
    .max(1000)
    .nullable()
    .default(null)
    .transform((value) => (value === '' ? null : value)),
};
export const createQuoteRequestSchema = z.object({
  leadId: idSchema,
  ...quoteBody,
  /** The estimate this quote was started from, if any. */
  estimateId: idSchema.nullable().default(null),
  idempotencyKey: idempotencyKeySchema,
});
export type CreateQuoteRequest = z.infer<typeof createQuoteRequestSchema>;
export const reviseQuoteRequestSchema = z.object(quoteBody);
export type ReviseQuoteRequest = z.infer<typeof reviseQuoteRequestSchema>;

export interface QuoteTotals {
  lines: Array<QuoteLineInput & { totalCents: number }>;
  subtotalCents: number;
  taxCents: number;
  totalCents: number;
}

/** A quote's amounts. A quote is a firm price, so there is one figure, not a range. */
export function quoteTotals(lines: readonly QuoteLineInput[], taxRateBps: number): QuoteTotals {
  let subtotal = 0;
  let taxable = 0;
  const priced = lines.map((line) => {
    const totalCents = scale(line.unitAmountCents, toHundredths(line.quantity), 100);
    subtotal += totalCents;
    if (line.taxable) taxable += totalCents;
    return { ...line, totalCents };
  });
  const taxCents = scale(taxable, taxRateBps, 10_000);
  return { lines: priced, subtotalCents: subtotal, taxCents, totalCents: subtotal + taxCents };
}

/** The largest total a quote may have, so sums stay exact. */
export const MAX_QUOTE_TOTAL_CENTS = MAX_AMOUNT_CENTS * 10;

const quoteLineSchema = z.object({
  description: z.string(),
  quantity: z.number(),
  unitAmountCents: z.number().int(),
  taxable: z.boolean(),
  totalCents: z.number().int(),
});
export const quoteVersionSchema = z.object({
  version: z.number().int(),
  lines: z.array(quoteLineSchema),
  notes: z.string().nullable(),
  subtotalCents: z.number().int(),
  taxRateBps: z.number().int(),
  taxCents: z.number().int(),
  totalCents: z.number().int(),
  rulesVersion: z.number().int(),
  createdAt: z.iso.datetime(),
  createdByName: z.string().nullable(),
});
export type QuoteVersion = z.infer<typeof quoteVersionSchema>;

export const quoteSchema = z.object({
  id: idSchema,
  /** Counts up per business, for people to refer to. */
  number: z.number().int(),
  status: z.enum(QUOTE_STATUSES),
  leadId: idSchema,
  contactId: idSchema,
  contactName: z.string(),
  currency: z.enum(CURRENCIES).nullable(),
  version: z.number().int(),
  totalCents: z.number().int(),
  /** True while the total is above the business's limit and nobody has approved this version. */
  needsApproval: z.boolean(),
  approvedByName: z.string().nullable(),
  sentAt: z.iso.datetime().nullable(),
  validUntil: z.iso.datetime().nullable(),
  decidedAt: z.iso.datetime().nullable(),
  declineReason: z.string().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type Quote = z.infer<typeof quoteSchema>;
export const quoteListSchema = z.object({
  items: z.array(quoteSchema),
  nextCursor: z.string().nullable().default(null),
});
export const quoteListQuerySchema = z.object({
  status: z.enum(QUOTE_STATUSES).optional(),
  leadId: idSchema.optional(),
  q: z.string().trim().max(80).optional(),
  cursor: z.string().max(300).optional(),
});
export const quoteDetailSchema = z.object({
  quote: quoteSchema,
  /** Newest first. The first is the current one. */
  versions: z.array(quoteVersionSchema),
});
export type QuoteDetail = z.infer<typeof quoteDetailSchema>;

export const QUOTE_DELIVERIES = ['queued', 'blocked', 'no_channel'] as const;
export const sendQuoteResponseSchema = z.object({
  quote: quoteSchema,
  /**
   * The customer's page for this quote. Returned once, when the quote is sent, so staff can pass
   * it on by hand; only a hash of it is stored.
   */
  link: z.string(),
  /** Whether a text with the link is on its way, was held back, or could not be sent at all. */
  delivery: z.enum(QUOTE_DELIVERIES),
  blockedReason: z.string().nullable(),
});
export type SendQuoteResponse = z.infer<typeof sendQuoteResponseSchema>;

// ---- The customer's page ----

export const publicTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{32,64}$/);
export const publicQuoteSchema = z.object({
  businessName: z.string(),
  number: z.number().int(),
  status: z.enum(['sent', 'accepted', 'rejected', 'expired']),
  customerName: z.string(),
  currency: z.enum(CURRENCIES).nullable(),
  lines: z.array(quoteLineSchema),
  notes: z.string().nullable(),
  subtotalCents: z.number().int(),
  taxCents: z.number().int(),
  totalCents: z.number().int(),
  validUntil: z.iso.datetime().nullable(),
});
export type PublicQuote = z.infer<typeof publicQuoteSchema>;
export const quoteDecisionRequestSchema = z.object({
  decision: z.enum(['accept', 'reject']),
  reason: z
    .string()
    .trim()
    .max(300)
    .nullable()
    .default(null)
    .transform((value) => (value === '' ? null : value)),
});
