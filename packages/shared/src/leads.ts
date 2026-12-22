import { z } from 'zod';
import { phoneSchema } from './business';
import { emailSchema, idSchema } from './identity';
import { MAX_PAGE_SIZE, pageOf } from './pagination';

// ---- Vocabulary ----

export const LEAD_STATUSES = ['new', 'contacted', 'qualified', 'booked', 'won', 'lost'] as const;
export type LeadStatus = (typeof LEAD_STATUSES)[number];
export const LEAD_STATUS_LABELS: Record<LeadStatus, string> = {
  new: 'New',
  contacted: 'Contacted',
  qualified: 'Qualified',
  booked: 'Booked',
  won: 'Won',
  lost: 'Lost',
};
/** Statuses that still need someone's attention. */
export const OPEN_LEAD_STATUSES: readonly LeadStatus[] = ['new', 'contacted', 'qualified'];

export const LEAD_SOURCES = [
  'web_form',
  'phone',
  'sms',
  'whatsapp',
  'email',
  'chat',
  'referral',
  'walk_in',
  'facebook',
  'google',
  'other',
] as const;
export type LeadSource = (typeof LEAD_SOURCES)[number];
export const LEAD_SOURCE_LABELS: Record<LeadSource, string> = {
  web_form: 'Website form',
  phone: 'Phone call',
  sms: 'Text message',
  whatsapp: 'WhatsApp',
  email: 'Email',
  chat: 'Website chat',
  referral: 'Referral',
  walk_in: 'Walk-in',
  facebook: 'Facebook or Instagram',
  google: 'Google',
  other: 'Other',
};
/** Sources a team member may choose when adding a lead by hand. */
export const MANUAL_LEAD_SOURCES = [
  'phone',
  'referral',
  'walk_in',
  'email',
  'other',
] as const satisfies readonly LeadSource[];

export const IDENTITY_KINDS = ['phone', 'email'] as const;
export type IdentityKind = (typeof IDENTITY_KINDS)[number];

export const CONSENT_PURPOSES = ['contact', 'marketing'] as const;
export type ConsentPurpose = (typeof CONSENT_PURPOSES)[number];

export const TIMELINE_EVENT_TYPES = [
  'lead_created',
  'status_changed',
  'assigned',
  'note_added',
  'contacts_merged',
  'call_missed',
  'call_answered',
  'message_sent',
  'message_received',
  'opted_out',
  'opted_in',
  'lead_qualified',
  'handed_to_person',
  'person_took_over',
  'appointment_booked',
  'appointment_changed',
  'appointment_cancelled',
  'appointment_completed',
  'appointment_no_show',
  'evidence_requested',
  'evidence_added',
  'quote_sent',
  'quote_accepted',
  'quote_rejected',
  'payment_received',
  'consent_recorded',
] as const;
export type TimelineEventType = (typeof TIMELINE_EVENT_TYPES)[number];

/** How a customer told the business whether it may text them. */
export const CONSENT_METHODS = ['phone', 'in_person', 'in_writing'] as const;
export type ConsentMethod = (typeof CONSENT_METHODS)[number];
export const CONSENT_METHOD_LABELS: Record<ConsentMethod, string> = {
  phone: 'On the phone',
  in_person: 'In person',
  in_writing: 'In writing, for example by text or email',
};
/** Staff record a customer's answer about messages on their enquiry. Never for offers and news. */
export const recordConsentRequestSchema = z.object({
  granted: z.boolean(),
  method: z.enum(CONSENT_METHODS),
});

export const DUPLICATE_REASONS = [
  'same_email_different_phone',
  'phone_and_email_disagree',
  'same_name_and_postal_code',
] as const;
export type DuplicateReason = (typeof DUPLICATE_REASONS)[number];
export const DUPLICATE_REASON_LABELS: Record<DuplicateReason, string> = {
  same_email_different_phone: 'Same email address, different phone number',
  phone_and_email_disagree: 'The phone number and the email address belong to different customers',
  same_name_and_postal_code: 'Same name and postal code',
};

// ---- Field rules ----

const text = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((value) => (value === '' ? null : value))
    .nullable()
    .default(null);

/** A person's name as typed. Control characters are removed; nothing else is assumed about names. */
export const contactNameSchema = z
  .string()
  .transform((value) =>
    value
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  )
  .pipe(z.string().min(1, 'Enter a name').max(120));

/** The form of a name used to compare two people: case, accents and spacing removed. */
export function nameKey(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/**
 * Campaign tracking values as they arrived on the link. Stored as text for reporting; never
 * interpreted. Anything that is not short plain text is dropped rather than refused, so a mangled
 * link cannot stop a customer from sending a request.
 */
const utmValue = z
  .unknown()
  .transform((value) => (typeof value === 'string' ? value.trim().slice(0, 120) : ''))
  .transform((value) => (value === '' ? null : value));
export const utmSchema = z
  .object({
    source: utmValue,
    medium: utmValue,
    campaign: utmValue,
    term: utmValue,
    content: utmValue,
  })
  .partial()
  .transform((value) => ({
    source: value.source ?? null,
    medium: value.medium ?? null,
    campaign: value.campaign ?? null,
    term: value.term ?? null,
    content: value.content ?? null,
  }));
export const utmResponseSchema = z.object({
  source: z.string().nullable(),
  medium: z.string().nullable(),
  campaign: z.string().nullable(),
  term: z.string().nullable(),
  content: z.string().nullable(),
});
export type Utm = z.infer<typeof utmResponseSchema>;
export const EMPTY_UTM: Utm = {
  source: null,
  medium: null,
  campaign: null,
  term: null,
  content: null,
};

const optionalPhone = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
  phoneSchema.nullable().default(null),
);
const optionalEmail = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
  emailSchema.nullable().default(null),
);

const needsOneWayToReply = <T extends { phone: string | null; email: string | null }>(
  value: T,
  context: z.RefinementCtx,
) => {
  if (value.phone === null && value.email === null) {
    context.addIssue({
      code: 'custom',
      path: ['phone'],
      message: 'Give a phone number or an email address so the business can reply',
    });
  }
};

// ---- Public request form ----

/** The least time a person plausibly needs to fill in the form. Faster submissions are bots. */
export const MIN_FORM_FILL_MS = 2500;
/** The honeypot field. Hidden from people; bots that fill every field reveal themselves. */
export const HONEYPOT_FIELD = 'companyWebsite';

export const idempotencyKeySchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{16,64}$/, 'The request key is not valid');

export const publicRequestFormSchema = z.object({
  businessName: z.string(),
  country: z.string().nullable(),
  services: z.array(z.object({ key: z.string(), name: z.string() })),
  /** The exact consent sentence shown to the customer. It is stored with their answer. */
  consentText: z.string(),
  marketingConsentText: z.string(),
});
export type PublicRequestForm = z.infer<typeof publicRequestFormSchema>;

export const publicLeadRequestSchema = z
  .object({
    name: contactNameSchema,
    phone: optionalPhone,
    email: optionalEmail,
    serviceKey: text(64),
    message: text(2000),
    postalCode: text(12),
    /** The customer agreed to be contacted about this request. Required. */
    consent: z.literal(true, { error: 'Please agree to be contacted about your request' }),
    marketingConsent: z.boolean().default(false),
    referredBy: text(120),
    utm: utmSchema.default(EMPTY_UTM),
    referrer: text(500),
    landingPage: text(500),
    idempotencyKey: idempotencyKeySchema,
    /** Milliseconds between the form being shown and being sent. */
    elapsedMs: z.number().int().min(0).max(86_400_000),
    [HONEYPOT_FIELD]: z.string().max(500).default(''),
  })
  .superRefine(needsOneWayToReply);
export type PublicLeadRequest = z.infer<typeof publicLeadRequestSchema>;

/** The same answer whether the request was stored, repeated or discarded as a bot. */
export const publicLeadResponseSchema = z.object({ received: z.literal(true) });

// ---- Leads inside the business ----

export const createLeadRequestSchema = z
  .object({
    name: contactNameSchema,
    phone: optionalPhone,
    email: optionalEmail,
    source: z.enum(MANUAL_LEAD_SOURCES),
    serviceId: idSchema.nullable().default(null),
    message: text(2000),
    postalCode: text(12),
    referredBy: text(120),
    /** How the customer agreed to be contacted, when they did. */
    consent: z.boolean().default(false),
  })
  .superRefine(needsOneWayToReply);
export type CreateLeadRequest = z.infer<typeof createLeadRequestSchema>;

/**
 * A lead sent by a business's own system through the public API. The caller states that the
 * customer agreed to be contacted; without that statement the lead is refused.
 */
export const publicApiCreateLeadSchema = z
  .object({
    name: contactNameSchema,
    phone: optionalPhone,
    email: optionalEmail,
    serviceId: idSchema.nullable().default(null),
    message: text(2000),
    postalCode: text(12),
    consent: z.literal(true, 'Confirm that the customer agreed to be contacted'),
  })
  .superRefine(needsOneWayToReply);

export const updateLeadRequestSchema = z
  .object({
    status: z.enum(LEAD_STATUSES),
    lostReason: text(300),
  })
  .superRefine((value, context) => {
    if (value.status !== 'lost' && value.lostReason !== null) {
      context.addIssue({
        code: 'custom',
        path: ['lostReason'],
        message: 'A reason applies only to a lost lead',
      });
    }
  });

export const assignLeadRequestSchema = z.object({ membershipId: idSchema.nullable() });
export const addNoteRequestSchema = z.object({
  text: z.string().trim().min(1, 'Write a note').max(2000),
});

export const leadSchema = z.object({
  id: idSchema,
  contactId: idSchema,
  contactName: z.string(),
  status: z.enum(LEAD_STATUSES),
  source: z.enum(LEAD_SOURCES),
  serviceId: idSchema.nullable(),
  serviceName: z.string().nullable(),
  message: z.string().nullable(),
  postalCode: z.string().nullable(),
  inServiceArea: z.boolean().nullable(),
  assignedMembershipId: idSchema.nullable(),
  assignedName: z.string().nullable(),
  lostReason: z.string().nullable(),
  referredBy: z.string().nullable(),
  utm: utmResponseSchema,
  referrer: z.string().nullable(),
  landingPage: z.string().nullable(),
  isTest: z.boolean(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type Lead = z.infer<typeof leadSchema>;
export const leadPageSchema = pageOf(leadSchema);

export const leadListQuerySchema = z.object({
  status: z.enum(LEAD_STATUSES).optional(),
  source: z.enum(LEAD_SOURCES).optional(),
  /** A membership id, `me`, or `unassigned`. */
  assigned: z.union([idSchema, z.literal('me'), z.literal('unassigned')]).optional(),
  q: z.string().trim().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(25),
  cursor: z.string().min(1).max(512).optional(),
});
export type LeadListQuery = z.infer<typeof leadListQuerySchema>;

export const timelineEventSchema = z.object({
  id: idSchema,
  leadId: idSchema.nullable(),
  type: z.enum(TIMELINE_EVENT_TYPES),
  actorName: z.string().nullable(),
  data: z.record(z.string(), z.unknown()),
  createdAt: z.iso.datetime(),
});
export type TimelineEvent = z.infer<typeof timelineEventSchema>;

export const contactSchema = z.object({
  id: idSchema,
  name: z.string(),
  phones: z.array(z.string()),
  emails: z.array(z.string()),
  consents: z.array(
    z.object({
      purpose: z.enum(CONSENT_PURPOSES),
      granted: z.boolean(),
      source: z.string(),
      recordedAt: z.iso.datetime(),
    }),
  ),
  createdAt: z.iso.datetime(),
});
export type Contact = z.infer<typeof contactSchema>;

export const duplicateSchema = z.object({
  id: idSchema,
  reason: z.enum(DUPLICATE_REASONS),
  createdAt: z.iso.datetime(),
  contacts: z.array(contactSchema.extend({ leadCount: z.number().int() })).length(2),
});
export type Duplicate = z.infer<typeof duplicateSchema>;
export const duplicateListSchema = z.object({ items: z.array(duplicateSchema) });

export const leadDetailSchema = z.object({
  lead: leadSchema,
  contact: contactSchema,
  /** Everything that happened with this customer, newest first, across all their requests. */
  timeline: z.array(timelineEventSchema),
  otherLeads: z.array(leadSchema),
  duplicates: z.array(duplicateSchema),
});
export type LeadDetail = z.infer<typeof leadDetailSchema>;

export const mergeRequestSchema = z.object({
  /** The contact that remains. The other one's requests, details and history move to it. */
  keepContactId: idSchema,
});

export const leadCountsSchema = z.object({
  byStatus: z.record(z.enum(LEAD_STATUSES), z.number().int()),
  unassignedOpen: z.number().int(),
  pendingDuplicates: z.number().int(),
});
export type LeadCounts = z.infer<typeof leadCountsSchema>;
