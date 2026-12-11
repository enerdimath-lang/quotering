import { z } from 'zod';
import {
  isValidLocalDate,
  isValidTimeZone,
  MINUTES_PER_DAY,
  parseTimeOfDay,
  weeklyHoursProblems,
  type HoursInterval,
  type Weekday,
} from './hours';
import { idSchema } from './identity';
import { SERVICE_AREA_KINDS } from './postal';

// ---- Shared field rules ----

export const INDUSTRIES = [
  'roofing',
  'hvac',
  'plumbing',
  'cleaning',
  'electrical',
  'landscaping',
  'pest_control',
  'general_contracting',
  'other',
] as const;
export type Industry = (typeof INDUSTRIES)[number];
export const INDUSTRY_LABELS: Record<Industry, string> = {
  roofing: 'Roofing',
  hvac: 'Heating and cooling',
  plumbing: 'Plumbing',
  cleaning: 'Cleaning',
  electrical: 'Electrical',
  landscaping: 'Landscaping',
  pest_control: 'Pest control',
  general_contracting: 'General contracting',
  other: 'Other home service',
};

export const CURRENCIES = ['USD', 'CAD', 'GBP', 'AUD', 'EUR', 'INR'] as const;
export type Currency = (typeof CURRENCIES)[number];

export const COUNTRIES = ['US', 'CA', 'GB', 'AU', 'IN'] as const;
export const COUNTRY_LABELS: Record<(typeof COUNTRIES)[number], string> = {
  US: 'United States',
  CA: 'Canada',
  GB: 'United Kingdom',
  AU: 'Australia',
  IN: 'India',
};
export const countrySchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z]{2}$/, 'Use a two-letter country code');

/** E.164: a plus sign, country code and number, digits only. */
export const phoneSchema = z
  .string()
  .trim()
  .transform((value) => value.replace(/[\s().-]/g, ''))
  .pipe(
    z
      .string()
      .regex(
        /^\+[1-9]\d{6,14}$/,
        'Enter the number with its country code, for example +14155550123',
      ),
  );

export const timeZoneSchema = z.string().trim().refine(isValidTimeZone, 'Choose a valid time zone');

export const localDateSchema = z
  .string()
  .refine(isValidLocalDate, 'Enter a real date as YYYY-MM-DD');

/** `HH:MM`, 24-hour. `24:00` means the end of the day. */
export const timeOfDaySchema = z
  .string()
  .refine((value) => parseTimeOfDay(value) !== null, 'Enter a time as HH:MM');

/** Money is always a whole number of the smallest unit (cents). Never a float. */
export const MAX_AMOUNT_CENTS = 100_000_000_00;
export const amountCentsSchema = z
  .number()
  .int('Use whole cents')
  .min(0, 'A price cannot be negative')
  .max(MAX_AMOUNT_CENTS, 'This amount is too large');

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((value) => (value === '' ? null : value))
    .nullable();

// ---- Business profile ----

export const businessProfileInputSchema = z.object({
  legalName: optionalText(160),
  phone: phoneSchema.nullable(),
  email: z
    .string()
    .trim()
    .toLowerCase()
    .max(254)
    .pipe(z.email('Enter a valid email address'))
    .nullable(),
  website: z
    .string()
    .trim()
    .max(300)
    .pipe(
      z.url({ protocol: /^https?$/, message: 'Enter a full web address, starting with https://' }),
    )
    .nullable(),
  industry: z.enum(INDUSTRIES),
  country: countrySchema,
  timeZone: timeZoneSchema,
  currency: z.enum(CURRENCIES),
});
export type BusinessProfileInput = z.infer<typeof businessProfileInputSchema>;

export const businessProfileSchema = z.object({
  legalName: z.string().nullable(),
  phone: z.string().nullable(),
  email: z.string().nullable(),
  website: z.string().nullable(),
  industry: z.enum(INDUSTRIES).nullable(),
  country: z.string().nullable(),
  timeZone: z.string().nullable(),
  currency: z.enum(CURRENCIES).nullable(),
  mode: z.enum(['test', 'live']),
  activatedAt: z.iso.datetime().nullable(),
});
export type BusinessProfile = z.infer<typeof businessProfileSchema>;

// ---- Locations ----

export const locationInputSchema = z.object({
  name: z.string().trim().min(1, 'Name this location').max(80),
  line1: z.string().trim().min(1, 'Enter the street address').max(160),
  line2: optionalText(160),
  city: z.string().trim().min(1, 'Enter the city').max(80),
  region: optionalText(80),
  postalCode: z.string().trim().min(1, 'Enter the postal code').max(12),
  isPrimary: z.boolean().default(false),
});
export type LocationInput = z.infer<typeof locationInputSchema>;

export const locationSchema = z.object({
  id: idSchema,
  name: z.string(),
  line1: z.string(),
  line2: z.string().nullable(),
  city: z.string(),
  region: z.string().nullable(),
  postalCode: z.string(),
  country: z.string(),
  isPrimary: z.boolean(),
});
export const locationListSchema = z.object({ items: z.array(locationSchema) });
export type Location = z.infer<typeof locationSchema>;

// ---- Services and intake questions ----

export const ANSWER_TYPES = [
  'text',
  'number',
  'yes_no',
  'single_choice',
  'multi_choice',
  'photo',
] as const;
export type AnswerType = (typeof ANSWER_TYPES)[number];
export const ANSWER_TYPE_LABELS: Record<AnswerType, string> = {
  text: 'Short answer',
  number: 'Number',
  yes_no: 'Yes or no',
  single_choice: 'Choose one',
  multi_choice: 'Choose any',
  photo: 'Photo',
};
const CHOICE_TYPES: readonly AnswerType[] = ['single_choice', 'multi_choice'];

export const MAX_QUESTIONS_PER_SERVICE = 20;

export const serviceQuestionInputSchema = z
  .object({
    /** Present when changing an existing question, so its identity and past answers are kept. */
    id: idSchema.optional(),
    prompt: z.string().trim().min(3, 'Write the question').max(300),
    answerType: z.enum(ANSWER_TYPES),
    options: z.array(z.string().trim().min(1).max(80)).max(12).default([]),
    required: z.boolean().default(false),
  })
  .superRefine((question, context) => {
    const isChoice = CHOICE_TYPES.includes(question.answerType);
    if (isChoice && question.options.length < 2) {
      context.addIssue({ code: 'custom', path: ['options'], message: 'Give at least two choices' });
    }
    if (!isChoice && question.options.length > 0) {
      context.addIssue({
        code: 'custom',
        path: ['options'],
        message: 'Only choice questions have options',
      });
    }
    if (new Set(question.options.map((o) => o.toLowerCase())).size !== question.options.length) {
      context.addIssue({ code: 'custom', path: ['options'], message: 'Choices must be different' });
    }
  });

export const putQuestionsRequestSchema = z.object({
  questions: z.array(serviceQuestionInputSchema).max(MAX_QUESTIONS_PER_SERVICE),
});

export const serviceQuestionSchema = z.object({
  id: idSchema,
  key: z.string(),
  prompt: z.string(),
  answerType: z.enum(ANSWER_TYPES),
  options: z.array(z.string()),
  required: z.boolean(),
});
export type ServiceQuestion = z.infer<typeof serviceQuestionSchema>;

const durationSchema = z
  .number()
  .int()
  .min(15, 'Use at least 15 minutes')
  .max(MINUTES_PER_DAY, 'Use at most one day')
  .nullable();

export const createServiceRequestSchema = z.object({
  name: z.string().trim().min(2, 'Name the service').max(80),
  description: optionalText(500).default(null),
  category: optionalText(60).default(null),
  durationMinutes: durationSchema.default(null),
  emergencyEligible: z.boolean().default(false),
});

export const updateServiceRequestSchema = z
  .object({
    name: z.string().trim().min(2, 'Name the service').max(80),
    description: optionalText(500),
    category: optionalText(60),
    durationMinutes: durationSchema,
    emergencyEligible: z.boolean(),
    active: z.boolean(),
  })
  .partial()
  .refine((value) => Object.keys(value).length > 0, { message: 'Nothing to change' });

export const serviceSchema = z.object({
  id: idSchema,
  key: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  category: z.string().nullable(),
  durationMinutes: z.number().int().nullable(),
  emergencyEligible: z.boolean(),
  active: z.boolean(),
  /** The template this service came from, if any. */
  templateKey: z.string().nullable(),
  questions: z.array(serviceQuestionSchema),
});
export const serviceListSchema = z.object({ items: z.array(serviceSchema) });
export type Service = z.infer<typeof serviceSchema>;

// ---- Templates ----

export const templateSummarySchema = z.object({
  key: z.string(),
  name: z.string(),
  industry: z.enum(INDUSTRIES),
  version: z.number().int(),
  description: z.string(),
  serviceCount: z.number().int(),
  /** The version this business last applied, or null. */
  appliedVersion: z.number().int().nullable(),
});
export const templateListSchema = z.object({ items: z.array(templateSummarySchema) });
export type TemplateSummary = z.infer<typeof templateSummarySchema>;

export const applyTemplateRequestSchema = z.object({ key: z.string().trim().min(1).max(40) });
export const applyTemplateResponseSchema = z.object({
  key: z.string(),
  version: z.number().int(),
  servicesAdded: z.number().int(),
  questionsAdded: z.number().int(),
});

// ---- Pricebook ----

export const PRICE_KINDS = [
  'fixed',
  'starting_at',
  'range',
  'hourly',
  'per_unit',
  'quote_required',
] as const;
export type PriceKind = (typeof PRICE_KINDS)[number];
export const PRICE_KIND_LABELS: Record<PriceKind, string> = {
  fixed: 'Fixed price',
  starting_at: 'Starting at',
  range: 'Price range',
  hourly: 'Per hour',
  per_unit: 'Per unit',
  quote_required: 'Quote after inspection',
};

const priceItemShape = z.object({
  serviceId: idSchema.nullable().default(null),
  name: z.string().trim().min(2, 'Name this price').max(120),
  kind: z.enum(PRICE_KINDS),
  amountCents: amountCentsSchema.nullable().default(null),
  maxAmountCents: amountCentsSchema.nullable().default(null),
  /** What one unit is, for example "square foot" or "window". */
  unitLabel: optionalText(40).default(null),
  taxable: z.boolean().default(true),
  active: z.boolean().default(true),
});

/** The amounts a price needs depend on its kind. Checked here so the pricing engine can rely on it. */
function checkPrice(
  price: {
    kind: PriceKind;
    amountCents: number | null;
    maxAmountCents: number | null;
    unitLabel: string | null;
  },
  context: z.RefinementCtx,
): void {
  const issue = (path: string, message: string) =>
    context.addIssue({ code: 'custom', path: [path], message });
  if (price.kind === 'quote_required') {
    if (price.amountCents !== null || price.maxAmountCents !== null) {
      issue('amountCents', 'A price quoted after inspection has no amount');
    }
    return;
  }
  if (price.amountCents === null) issue('amountCents', 'Enter the amount');
  if (price.kind === 'range') {
    if (price.maxAmountCents === null) {
      issue('maxAmountCents', 'Enter the top of the range');
    } else if (price.amountCents !== null && price.maxAmountCents <= price.amountCents) {
      issue('maxAmountCents', 'The top of the range must be higher than the bottom');
    }
  } else if (price.maxAmountCents !== null) {
    issue('maxAmountCents', 'Only a price range has a second amount');
  }
  if (price.kind === 'per_unit' && !price.unitLabel) issue('unitLabel', 'Say what one unit is');
}

export const priceItemInputSchema = priceItemShape.superRefine(checkPrice);
export type PriceItemInput = z.infer<typeof priceItemInputSchema>;

export const priceItemSchema = z.object({
  id: idSchema,
  serviceId: idSchema.nullable(),
  name: z.string(),
  kind: z.enum(PRICE_KINDS),
  amountCents: z.number().int().nullable(),
  maxAmountCents: z.number().int().nullable(),
  unitLabel: z.string().nullable(),
  taxable: z.boolean(),
  active: z.boolean(),
});
export const priceItemListSchema = z.object({
  items: z.array(priceItemSchema),
  currency: z.enum(CURRENCIES).nullable(),
});
export type PriceItem = z.infer<typeof priceItemSchema>;

// ---- Service areas ----

export const MAX_SERVICE_AREAS = 2000;
export const serviceAreaInputSchema = z.object({
  kind: z.enum(SERVICE_AREA_KINDS),
  value: z.string().trim().min(1).max(80),
});
export const putServiceAreasRequestSchema = z.object({
  areas: z.array(serviceAreaInputSchema).max(MAX_SERVICE_AREAS),
});
export const serviceAreaSchema = z.object({
  id: idSchema,
  kind: z.enum(SERVICE_AREA_KINDS),
  value: z.string(),
});
export const serviceAreaListSchema = z.object({ items: z.array(serviceAreaSchema) });
export type ServiceArea = z.infer<typeof serviceAreaSchema>;

export const areaCheckQuerySchema = z
  .object({
    postalCode: z.string().trim().min(1).max(12).optional(),
    city: z.string().trim().min(1).max(80).optional(),
  })
  .refine((value) => value.postalCode !== undefined || value.city !== undefined, {
    message: 'Give a postal code or a city',
  });
export const areaCheckResponseSchema = z.object({
  covered: z.boolean(),
  reason: z.enum(['matched', 'outside', 'not_configured', 'unrecognised']),
  matchedBy: z.object({ kind: z.enum(SERVICE_AREA_KINDS), value: z.string() }).nullable(),
});

// ---- Hours and holidays ----

const weekdaySchema = z
  .number()
  .int()
  .min(0)
  .max(6)
  .transform((value) => value as Weekday);

export const hoursIntervalInputSchema = z.object({
  weekday: weekdaySchema,
  opens: timeOfDaySchema,
  closes: timeOfDaySchema,
});

export const toMinutes = (interval: {
  weekday: Weekday;
  opens: string;
  closes: string;
}): HoursInterval => ({
  weekday: interval.weekday,
  opens: parseTimeOfDay(interval.opens) ?? -1,
  closes: parseTimeOfDay(interval.closes) ?? -1,
});

export const putHoursRequestSchema = z
  .object({ intervals: z.array(hoursIntervalInputSchema).max(21) })
  .superRefine((value, context) => {
    for (const problem of weeklyHoursProblems(value.intervals.map(toMinutes))) {
      context.addIssue({ code: 'custom', path: ['intervals'], message: problem });
    }
  });

export const hoursResponseSchema = z.object({
  timeZone: z.string().nullable(),
  intervals: z.array(
    z.object({ weekday: z.number().int(), opens: z.string(), closes: z.string() }),
  ),
});
export type HoursResponse = z.infer<typeof hoursResponseSchema>;

export const holidayInputSchema = z
  .object({
    name: z.string().trim().min(1, 'Name this date').max(80),
    startDate: localDateSchema,
    endDate: localDateSchema,
    /** Leave both empty when closed all day. */
    opens: timeOfDaySchema.nullable().default(null),
    closes: timeOfDaySchema.nullable().default(null),
  })
  .superRefine((value, context) => {
    if (value.endDate < value.startDate) {
      context.addIssue({
        code: 'custom',
        path: ['endDate'],
        message: 'The last day cannot be before the first day',
      });
    }
    if ((value.opens === null) !== (value.closes === null)) {
      context.addIssue({
        code: 'custom',
        path: ['closes'],
        message: 'Give both an opening and a closing time, or neither',
      });
    } else if (value.opens !== null && value.closes !== null) {
      const opens = parseTimeOfDay(value.opens) ?? 0;
      const closes = parseTimeOfDay(value.closes) ?? 0;
      if (opens >= closes) {
        context.addIssue({
          code: 'custom',
          path: ['closes'],
          message: 'Closing time must be after opening time',
        });
      }
    }
  });
export type HolidayInput = z.infer<typeof holidayInputSchema>;

export const holidaySchema = z.object({
  id: idSchema,
  name: z.string(),
  startDate: z.string(),
  endDate: z.string(),
  opens: z.string().nullable(),
  closes: z.string().nullable(),
});
export const holidayListSchema = z.object({ items: z.array(holidaySchema) });
export type Holiday = z.infer<typeof holidaySchema>;

export const openStatusQuerySchema = z.object({ at: z.iso.datetime({ offset: true }).optional() });
export const openStatusResponseSchema = z.object({
  open: z.boolean(),
  reason: z.enum(['open', 'closed', 'holiday_closed', 'holiday_hours', 'not_configured']),
  at: z.iso.datetime(),
  localDate: z.string().nullable(),
  localTime: z.string().nullable(),
  timeZone: z.string().nullable(),
});

// ---- AI assistant settings ----

export const AI_TONES = ['friendly', 'professional', 'concise'] as const;
export const AI_LANGUAGES = ['en', 'es', 'fr'] as const;
export const AFTER_HOURS_BEHAVIOURS = [
  'take_message',
  'offer_booking',
  'emergencies_only',
] as const;

/**
 * What a business may tune about the assistant. These are fields with fixed options and length
 * limits, never instructions: the assistant treats `businessFacts` as information to quote, and
 * nothing here can switch off AI disclosure, safety escalation or the pricing and booking rules.
 */
export const aiSettingsSchema = z.object({
  /** Let the assistant answer customers. Off until the business switches it on. */
  enabled: z.boolean().default(false),
  /** Hours of silence after which the assistant sends one reminder. Null for never. */
  followUpAfterHours: z.number().int().min(1).max(72).nullable().default(null),
  assistantName: z.string().trim().min(1).max(40).default('Assistant'),
  tone: z.enum(AI_TONES).default('friendly'),
  greeting: optionalText(300).default(null),
  languages: z.array(z.enum(AI_LANGUAGES)).min(1).max(3).default(['en']),
  maySharePrices: z.boolean().default(false),
  mayOfferBooking: z.boolean().default(false),
  afterHours: z.enum(AFTER_HOURS_BEHAVIOURS).default('take_message'),
  /** Hand over to a person after this many misunderstandings in a row. */
  handoffAfterMisunderstandings: z.number().int().min(1).max(5).default(2),
  /** Jobs estimated above this amount go to a person. Null means no threshold. */
  highValueThresholdCents: amountCentsSchema.nullable().default(null),
  businessFacts: z.string().trim().max(1500).default(''),
});
export type AiSettings = z.infer<typeof aiSettingsSchema>;

/**
 * The stored form, for responses. Input schemas normalise what people type (trimming, blank to
 * null, phone formatting); those one-way steps cannot describe a response, so each settings
 * document has a plain counterpart here.
 */
export const aiSettingsResponseSchema = z.object({
  enabled: z.boolean(),
  followUpAfterHours: z.number().int().nullable(),
  assistantName: z.string(),
  tone: z.enum(AI_TONES),
  greeting: z.string().nullable(),
  languages: z.array(z.enum(AI_LANGUAGES)),
  maySharePrices: z.boolean(),
  mayOfferBooking: z.boolean(),
  afterHours: z.enum(AFTER_HOURS_BEHAVIOURS),
  handoffAfterMisunderstandings: z.number().int(),
  highValueThresholdCents: z.number().int().nullable(),
  businessFacts: z.string(),
});

// ---- Emergencies ----

export const emergencySettingsSchema = z
  .object({
    enabled: z.boolean().default(false),
    /** People to reach, in order. */
    contacts: z
      .array(z.object({ name: z.string().trim().min(1).max(80), phone: phoneSchema }))
      .max(5)
      .default([]),
    /** Minutes to wait for one contact to respond before trying the next. */
    escalateAfterMinutes: z.number().int().min(1).max(60).default(5),
    /** Extra words that mark a request as an emergency for this trade, in addition to the built-in safety list. */
    keywords: z.array(z.string().trim().toLowerCase().min(2).max(40)).max(30).default([]),
    customerMessage: optionalText(300).default(null),
  })
  .superRefine((value, context) => {
    if (value.enabled && value.contacts.length === 0) {
      context.addIssue({
        code: 'custom',
        path: ['contacts'],
        message: 'Add at least one person to contact in an emergency',
      });
    }
    const phones = value.contacts.map((contact) => contact.phone);
    if (new Set(phones).size !== phones.length) {
      context.addIssue({
        code: 'custom',
        path: ['contacts'],
        message: 'Each contact needs a different number',
      });
    }
  });
export type EmergencySettings = z.infer<typeof emergencySettingsSchema>;

export const emergencySettingsResponseSchema = z.object({
  enabled: z.boolean(),
  contacts: z.array(z.object({ name: z.string(), phone: z.string() })),
  escalateAfterMinutes: z.number().int(),
  keywords: z.array(z.string()),
  customerMessage: z.string().nullable(),
});

// ---- Notifications ----

export const NOTIFICATION_EVENTS = [
  'new_lead',
  'missed_call',
  'emergency',
  'appointment_booked',
  'quote_accepted',
  'needs_human',
] as const;
export type NotificationEvent = (typeof NOTIFICATION_EVENTS)[number];
export const NOTIFICATION_EVENT_LABELS: Record<NotificationEvent, string> = {
  new_lead: 'New lead',
  missed_call: 'Missed call',
  emergency: 'Emergency',
  appointment_booked: 'Appointment booked',
  quote_accepted: 'Quote accepted',
  needs_human: 'Conversation needs a person',
};

const channelsSchema = z.object({ email: z.boolean(), sms: z.boolean() });
const channelDefaults: Record<NotificationEvent, { email: boolean; sms: boolean }> = {
  new_lead: { email: true, sms: false },
  missed_call: { email: true, sms: false },
  emergency: { email: true, sms: true },
  appointment_booked: { email: true, sms: false },
  quote_accepted: { email: true, sms: false },
  needs_human: { email: true, sms: false },
};

export const notificationSettingsSchema = z.object({
  recipients: z.enum(['owners', 'owners_and_managers', 'office']).default('owners_and_managers'),
  events: z
    .object(
      Object.fromEntries(
        NOTIFICATION_EVENTS.map((event) => [event, channelsSchema.default(channelDefaults[event])]),
      ) as Record<NotificationEvent, z.ZodDefault<typeof channelsSchema>>,
    )
    .default(channelDefaults),
});
export type NotificationSettings = z.infer<typeof notificationSettingsSchema>;

const channelsResponse = z.object({ email: z.boolean(), sms: z.boolean() });
export const notificationSettingsResponseSchema = z.object({
  recipients: z.enum(['owners', 'owners_and_managers', 'office']),
  events: z.object(
    Object.fromEntries(NOTIFICATION_EVENTS.map((event) => [event, channelsResponse])) as Record<
      NotificationEvent,
      typeof channelsResponse
    >,
  ),
});

// ---- Team skills ----

export const memberSkillsSchema = z.object({ serviceIds: z.array(idSchema).max(200) });
export const teamSkillsSchema = z.object({
  items: z.array(z.object({ membershipId: idSchema, serviceIds: z.array(idSchema) })),
});

// ---- Setup checklist and activation ----

export const CHECKLIST_ITEMS = [
  'profile',
  'location',
  'services',
  'hours',
  'service_area',
  'pricing',
  'emergency',
  'ai',
] as const;
export type ChecklistItemKey = (typeof CHECKLIST_ITEMS)[number];

export const onboardingSchema = z.object({
  mode: z.enum(['test', 'live']),
  activatedAt: z.iso.datetime().nullable(),
  items: z.array(
    z.object({
      key: z.enum(CHECKLIST_ITEMS),
      done: z.boolean(),
      /** Required items must be done before the business can go live. */
      required: z.boolean(),
    }),
  ),
  readyToActivate: z.boolean(),
});
export type Onboarding = z.infer<typeof onboardingSchema>;

export const setModeRequestSchema = z.object({ mode: z.enum(['test', 'live']) });
