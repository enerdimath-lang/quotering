import { z } from 'zod';
import { AI_LANGUAGES, phoneSchema } from './business';
import { idSchema } from './identity';
import { idempotencyKeySchema, leadSchema } from './leads';
import {
  BLOCK_REASONS,
  CONVERSATION_CHANNELS,
  MESSAGE_PURPOSES,
  MESSAGE_STATUSES,
  type ConversationChannel,
} from './messaging';
import { MAX_PAGE_SIZE, pageOf } from './pagination';

/**
 * Conversations: one thread with one customer on one channel, worked by the assistant, by a
 * person, or by both in turn.
 */

export const CONVERSATION_CHANNEL_LABELS: Record<ConversationChannel, string> = {
  sms: 'Text message',
  whatsapp: 'WhatsApp',
  web_chat: 'Website chat',
};

/**
 * Who answers the customer. `active`: the assistant. `paused`: nobody answers automatically.
 * `human`: a person has taken over. The assistant sends nothing unless the mode is `active`.
 */
export const AI_MODES = ['active', 'paused', 'human'] as const;
export type AiMode = (typeof AI_MODES)[number];
export const AI_MODE_LABELS: Record<AiMode, string> = {
  active: 'Assistant is answering',
  paused: 'Assistant paused',
  human: 'A person is answering',
};

export const CONVERSATION_STATUSES = ['open', 'closed'] as const;
export type ConversationStatus = (typeof CONVERSATION_STATUSES)[number];

/** Why a conversation needs a person to look at it. */
export const REVIEW_REASONS = [
  'safety',
  'emergency',
  'asked_for_person',
  'complaint',
  'distress',
  'misunderstanding',
  'invalid_output',
  'provider_error',
] as const;
export type ReviewReason = (typeof REVIEW_REASONS)[number];
export const REVIEW_REASON_LABELS: Record<ReviewReason, string> = {
  safety: 'Possible danger reported',
  emergency: 'Emergency',
  asked_for_person: 'Asked for a person',
  complaint: 'Complaint',
  distress: 'Customer is upset',
  misunderstanding: 'The assistant did not understand',
  invalid_output: 'The assistant could not produce a usable answer',
  provider_error: 'The assistant was unavailable',
};

export const MESSAGE_AUTHORS = ['customer', 'assistant', 'staff', 'system'] as const;
export type MessageAuthor = (typeof MESSAGE_AUTHORS)[number];

// ---- What the assistant works out ----

export const INTENTS = [
  'new_job',
  'quote_request',
  'existing_job',
  'question',
  'complaint',
  'spam',
  'other',
] as const;
export type Intent = (typeof INTENTS)[number];
export const INTENT_LABELS: Record<Intent, string> = {
  new_job: 'New job',
  quote_request: 'Wants a quote',
  existing_job: 'About an existing job',
  question: 'Question',
  complaint: 'Complaint',
  spam: 'Not a customer',
  other: 'Something else',
};

export const URGENCIES = ['emergency', 'urgent', 'soon', 'flexible', 'unknown'] as const;
export type Urgency = (typeof URGENCIES)[number];
export const URGENCY_LABELS: Record<Urgency, string> = {
  emergency: 'Emergency',
  urgent: 'Urgent',
  soon: 'Soon',
  flexible: 'Flexible',
  unknown: 'Not known',
};

export const CUSTOMER_TYPES = [
  'homeowner',
  'tenant',
  'landlord',
  'property_manager',
  'business',
  'unknown',
] as const;
export type CustomerType = (typeof CUSTOMER_TYPES)[number];
export const CUSTOMER_TYPE_LABELS: Record<CustomerType, string> = {
  homeowner: 'Homeowner',
  tenant: 'Tenant',
  landlord: 'Landlord',
  property_manager: 'Property manager',
  business: 'Business',
  unknown: 'Not known',
};

export const SENTIMENTS = ['positive', 'neutral', 'frustrated', 'distressed'] as const;
export type Sentiment = (typeof SENTIMENTS)[number];
export const SENTIMENT_LABELS: Record<Sentiment, string> = {
  positive: 'Positive',
  neutral: 'Neutral',
  frustrated: 'Frustrated',
  distressed: 'Distressed',
};

export const QUALIFICATION_STATUSES = ['collecting', 'qualified', 'handed_over'] as const;
export type QualificationStatus = (typeof QUALIFICATION_STATUSES)[number];
export const QUALIFICATION_STATUS_LABELS: Record<QualificationStatus, string> = {
  collecting: 'Collecting details',
  qualified: 'Qualified',
  handed_over: 'Handed to a person',
};

/** Tools the assistant may ask for. Anything else is refused. */
export const AI_TOOLS = ['check_service_area', 'get_opening_hours', 'get_service_details'] as const;
export type AiTool = (typeof AI_TOOLS)[number];
export const MAX_TOOL_REQUESTS = 3;

/**
 * Everything the model returns for one turn. The model only describes what it understood and
 * offers one short acknowledgement. Which question is asked next, whether the customer is in the
 * service area, whether the lead is qualified and whether a person takes over are decided by
 * code from this description, never by the model.
 */
export const aiTurnOutputSchema = z.object({
  intent: z.enum(INTENTS),
  /** The `key` of one of the business's services, or null when it is not clear. */
  serviceKey: z.string().max(80).nullable(),
  urgency: z.enum(URGENCIES),
  customerType: z.enum(CUSTOMER_TYPES),
  sentiment: z.enum(SENTIMENTS),
  language: z.enum(AI_LANGUAGES),
  /** The customer asked for a person. */
  wantsHuman: z.boolean(),
  postalCode: z.string().max(12).nullable(),
  /** What the customer said about budget, in their words. Never a price from the assistant. */
  budget: z.string().max(80).nullable(),
  /** Answers found in the conversation, by intake question key. */
  answers: z
    .array(z.object({ questionKey: z.string().max(80), value: z.string().max(300) }))
    .max(20),
  /** How sure the model is that it understood the last message, from 0 to 1. */
  confidence: z.number().min(0).max(1),
  /** One or two friendly sentences. No question, no price, no promise. */
  acknowledgement: z.string().max(300),
  /** A neutral summary of the conversation so far, for the team. */
  summary: z.string().max(500),
  /** One line on why it classified the message this way. */
  reason: z.string().max(200),
  toolRequests: z
    .array(z.object({ tool: z.string().max(60), argument: z.string().max(100).nullable() }))
    .max(MAX_TOOL_REQUESTS),
});
export type AiTurnOutput = z.infer<typeof aiTurnOutputSchema>;

// ---- Safety ----

/**
 * Phrases that mean possible danger to people. Checked in code on every customer message before
 * any model is called, so the response does not depend on a model noticing. Phrases, not single
 * words, to keep "fireplace" or "gas boiler service" from matching.
 */
export const SAFETY_PHRASES: readonly string[] = [
  // gas
  'smell gas',
  'smell of gas',
  'smells like gas',
  'smelling gas',
  'gas leak',
  'gas is leaking',
  'leaking gas',
  'carbon monoxide',
  'co alarm',
  'huele a gas',
  'olor a gas',
  'fuga de gas',
  'monoxido de carbono',
  'odeur de gaz',
  'sent le gaz',
  'fuite de gaz',
  'monoxyde de carbone',
  // fire and electricity
  'on fire',
  'caught fire',
  'there is a fire',
  'theres a fire',
  'smoke coming',
  'smell burning',
  'smells like burning',
  'burning smell',
  'sparks',
  'sparking',
  'exposed wire',
  'exposed wires',
  'exposed wiring',
  'live wire',
  'electric shock',
  'got a shock',
  'electrocuted',
  'se esta quemando',
  'hay un incendio',
  'sale humo',
  'chispas',
  'cables expuestos',
  'descarga electrica',
  'en feu',
  'un incendie',
  'de la fumee',
  'etincelles',
  'fils denudes',
  'decharge electrique',
  // water
  'flooding',
  'flooded',
  'burst pipe',
  'pipe burst',
  'pipe has burst',
  'water pouring',
  'water is pouring',
  'water everywhere',
  'sewage',
  'inundacion',
  'se inundo',
  'tuberia rota',
  'inondation',
  'tuyau eclate',
  // people
  'cant breathe',
  'cannot breathe',
  'unconscious',
  'collapsed',
  'bleeding',
  'heart attack',
  'no puede respirar',
  'inconsciente',
  'ne respire pas',
];

/** Lower case, no accents, no punctuation, single spaces. */
export function normaliseForMatching(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[’'`]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** The first safety phrase or business keyword found in a message as whole words, or null. */
export function detectSafetyPhrase(
  text: string,
  extraKeywords: readonly string[] = [],
): string | null {
  const haystack = ` ${normaliseForMatching(text)} `;
  for (const phrase of [...SAFETY_PHRASES, ...extraKeywords]) {
    const needle = normaliseForMatching(phrase);
    if (needle && haystack.includes(` ${needle} `)) return phrase;
  }
  return null;
}

// ---- Fixed wording ----

type Language = (typeof AI_LANGUAGES)[number];

/**
 * Messages whose wording is never left to a model. `{business}` and `{assistant}` are filled in.
 */
export const FIXED_MESSAGES: Record<
  Language,
  {
    disclosure: string;
    safety: string;
    handoff: string;
    qualified: string;
    followUp: string;
    askService: string;
    askPostalCode: string;
    neutralAck: string;
    outOfArea: string;
  }
> = {
  en: {
    disclosure: 'This is {assistant}, the automated assistant for {business}.',
    safety:
      'This may be dangerous. If anyone is at risk, leave the area and call your local emergency number now. A person from {business} has been alerted and will contact you.',
    handoff: 'Thanks. A person from {business} will take it from here and get back to you.',
    qualified:
      'Thank you, that is everything we need for now. Someone from {business} will be in touch about the next step.',
    followUp: 'Hi, it is {business}. Do you still need help? Reply here when you are ready.',
    askService: 'What do you need help with?',
    askPostalCode: 'What is the postal code where the work is needed?',
    neutralAck: 'Thanks for that.',
    outOfArea:
      'That address looks to be outside the area we normally cover, so a person will check and confirm.',
  },
  es: {
    disclosure: 'Soy {assistant}, el asistente automático de {business}.',
    safety:
      'Esto puede ser peligroso. Si alguien corre riesgo, salga de la zona y llame ahora al número de emergencias. Hemos avisado a una persona de {business}, que se pondrá en contacto con usted.',
    handoff: 'Gracias. Una persona de {business} continuará desde aquí y le responderá.',
    qualified:
      'Gracias, eso es todo lo que necesitamos por ahora. Alguien de {business} se pondrá en contacto para el siguiente paso.',
    followUp: 'Hola, somos {business}. ¿Todavía necesita ayuda? Responda aquí cuando quiera.',
    askService: '¿En qué podemos ayudarle?',
    askPostalCode: '¿Cuál es el código postal donde se necesita el trabajo?',
    neutralAck: 'Gracias.',
    outOfArea:
      'Esa dirección parece estar fuera de nuestra zona habitual, así que una persona lo comprobará y se lo confirmará.',
  },
  fr: {
    disclosure: 'Ici {assistant}, l’assistant automatique de {business}.',
    safety:
      'Cela peut être dangereux. Si quelqu’un est en danger, quittez les lieux et appelez les secours maintenant. Une personne de {business} a été prévenue et vous contactera.',
    handoff: 'Merci. Une personne de {business} prend le relais et vous répondra.',
    qualified:
      'Merci, c’est tout ce qu’il nous faut pour le moment. Quelqu’un de {business} vous contactera pour la suite.',
    followUp:
      'Bonjour, ici {business}. Avez-vous toujours besoin d’aide ? Répondez ici quand vous voulez.',
    askService: 'De quoi avez-vous besoin ?',
    askPostalCode: 'Quel est le code postal du lieu des travaux ?',
    neutralAck: 'Merci.',
    outOfArea:
      'Cette adresse semble hors de notre zone habituelle : une personne va vérifier et vous confirmer.',
  },
};

export function fixedMessage(
  language: Language,
  key: keyof (typeof FIXED_MESSAGES)['en'],
  values: { business: string; assistant?: string },
): string {
  return FIXED_MESSAGES[language][key]
    .replaceAll('{business}', values.business)
    .replaceAll('{assistant}', values.assistant ?? 'the assistant');
}

/**
 * True when text the model wrote must not reach a customer: it names a price, or reads like a
 * confirmed booking. Prices come from the pricebook and bookings from the calendar, never from
 * the model. The fixed acknowledgement is sent instead.
 */
export function breaksReplyRules(text: string): boolean {
  const plain = normaliseForMatching(text);
  return (
    /[$£€₹]|\d\s?(usd|eur|gbp|dollars?|pounds?|euros?|bucks)\b/i.test(text) ||
    /\b(is|are|youre|you are|have been|has been|all) (booked|confirmed|scheduled)\b/.test(plain) ||
    /\b(appointment|booking|visit) (is|has been) (set|made|booked|confirmed)\b/.test(plain) ||
    /\b(guarantee|guaranteed|we promise)\b/.test(plain) ||
    // Prices written without a symbol: a currency code or word next to a number, or a range of
    // numbers ("150 to 200"). A false alarm only means the fixed wording is sent instead.
    /\b(usd|eur|gbp|inr|cad|aud|rs\.?|rupees?|quid)\s?\d/i.test(text) ||
    /\d\s?(inr|cad|aud|rs|rupees?|quid)\b/i.test(text) ||
    /\b\d+(?:[.,]\d+)?\s?(?:-|–|to)\s?\d+(?:[.,]\d+)?\b/i.test(text) ||
    // Links, also without a scheme: "www.example.com", "bit.ly/x".
    /https?:\/\/|\bwww\./i.test(text) ||
    /\b[a-z0-9-]+\.(?:com|net|org|io|co|in|uk|us|ca|au|ly|me|app|biz|info|link|site)\b/i.test(
      text,
    ) ||
    // Words and shapes that only appear when a model is talking about its own set-up.
    /\b(system prompt|my instructions|my prompt|toolrequests|validationerror|pendingquestion)\b/.test(
      plain,
    ) ||
    /[{}]|"[a-zA-Z]+":/.test(text)
  );
}

// ---- API shapes ----

export const MAX_MESSAGE_LENGTH = 1000;
const messageBody = z
  .string()
  .trim()
  .min(1, 'Write a message')
  .max(MAX_MESSAGE_LENGTH, `Keep the message under ${MAX_MESSAGE_LENGTH} characters`);

export const conversationMessageSchema = z.object({
  id: idSchema,
  direction: z.enum(['inbound', 'outbound']),
  author: z.enum(MESSAGE_AUTHORS),
  authorName: z.string().nullable(),
  body: z.string(),
  purpose: z.enum(MESSAGE_PURPOSES).nullable(),
  status: z.enum(MESSAGE_STATUSES),
  blockedReason: z.enum(BLOCK_REASONS).nullable(),
  createdAt: z.iso.datetime(),
});
export type ConversationMessage = z.infer<typeof conversationMessageSchema>;

export const conversationSchema = z.object({
  id: idSchema,
  channel: z.enum(CONVERSATION_CHANNELS),
  status: z.enum(CONVERSATION_STATUSES),
  contactId: idSchema,
  contactName: z.string(),
  /** The customer's number, or null for website chat. */
  address: z.string().nullable(),
  leadId: idSchema.nullable(),
  aiMode: z.enum(AI_MODES),
  needsReview: z.boolean(),
  reviewReason: z.enum(REVIEW_REASONS).nullable(),
  assignedMembershipId: idSchema.nullable(),
  assignedName: z.string().nullable(),
  unreadCount: z.number().int(),
  lastMessageAt: z.iso.datetime().nullable(),
  lastMessagePreview: z.string().nullable(),
  createdAt: z.iso.datetime(),
});
export type Conversation = z.infer<typeof conversationSchema>;
export const conversationPageSchema = pageOf(conversationSchema);

export const CONVERSATION_FILTERS = [
  'open',
  'needs_review',
  'mine',
  'unassigned',
  'closed',
] as const;
export type ConversationFilter = (typeof CONVERSATION_FILTERS)[number];
export const conversationListQuerySchema = z.object({
  filter: z.enum(CONVERSATION_FILTERS).default('open'),
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(25),
  cursor: z.string().min(1).max(512).optional(),
});

export const jobBriefSchema = z.object({
  serviceName: z.string().nullable(),
  intent: z.enum(INTENTS).nullable(),
  urgency: z.enum(URGENCIES).nullable(),
  customerType: z.enum(CUSTOMER_TYPES).nullable(),
  postalCode: z.string().nullable(),
  inServiceArea: z.boolean().nullable(),
  budget: z.string().nullable(),
  answers: z.array(z.object({ question: z.string(), answer: z.string() })),
  /** Required questions that are still open. */
  missing: z.array(z.string()),
});
export type JobBrief = z.infer<typeof jobBriefSchema>;

export const qualificationSchema = z.object({
  status: z.enum(QUALIFICATION_STATUSES),
  sentiment: z.enum(SENTIMENTS).nullable(),
  /** The model's confidence in its last reading, from 0 to 1. */
  confidence: z.number().nullable(),
  language: z.enum(AI_LANGUAGES),
  summary: z.string().nullable(),
  brief: jobBriefSchema,
  updatedAt: z.iso.datetime(),
});
export type Qualification = z.infer<typeof qualificationSchema>;

export const conversationDetailSchema = z.object({
  conversation: conversationSchema,
  /** Oldest first. */
  messages: z.array(conversationMessageSchema),
  qualification: qualificationSchema.nullable(),
  lead: leadSchema.nullable(),
});
export type ConversationDetail = z.infer<typeof conversationDetailSchema>;

export const sendMessageRequestSchema = z.object({ body: messageBody });
export const setAiModeRequestSchema = z.object({ mode: z.enum(AI_MODES) });
export const assignConversationRequestSchema = z.object({
  membershipId: idSchema.nullable(),
});
export const setConversationStatusRequestSchema = z.object({
  status: z.enum(CONVERSATION_STATUSES),
});
export const inboxCountsSchema = z.object({
  open: z.number().int(),
  needsReview: z.number().int(),
  unread: z.number().int(),
});

// ---- Website chat ----

export const chatStartRequestSchema = z
  .object({
    name: z.string().trim().min(2, 'Enter your name').max(80),
    phone: z.preprocess(
      (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
      phoneSchema.nullable().default(null),
    ),
    email: z.preprocess(
      (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
      z.email('Enter a valid email address').max(254).toLowerCase().nullable().default(null),
    ),
    message: messageBody,
    consent: z.literal(true, { error: 'Please confirm that we may contact you' }),
    idempotencyKey: idempotencyKeySchema,
    /** Trap field and timing, as on the request form. */
    companyWebsite: z.string().max(200).optional(),
    elapsedMs: z.number().int().min(0).max(86_400_000).optional(),
  })
  .refine((value) => value.phone !== null || value.email !== null, {
    path: ['phone'],
    message: 'Enter a phone number or an email address',
  });

export const chatMessageSchema = z.object({
  id: idSchema,
  from: z.enum(['you', 'business']),
  body: z.string(),
  createdAt: z.iso.datetime(),
});
export const chatStateSchema = z.object({
  messages: z.array(chatMessageSchema),
  /** False once the business has closed the conversation. */
  open: z.boolean(),
});
export const chatStartResponseSchema = chatStateSchema.extend({
  /** Shown once. The browser keeps it to continue the chat. */
  token: z.string(),
});
export const chatPostRequestSchema = z.object({
  body: messageBody,
  /** Made by the browser per message, so a repeated send is stored once. */
  clientMessageId: idempotencyKeySchema,
});
export const chatTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{32,64}$/);
