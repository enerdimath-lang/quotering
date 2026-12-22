import { z } from 'zod';
import { phoneSchema, timeOfDaySchema } from './business';
import { parseTimeOfDay } from './hours';
import { idSchema } from './identity';
import { MAX_PAGE_SIZE, pageOf } from './pagination';

// ---- Vocabulary ----

export const CHANNELS = ['sms', 'whatsapp'] as const;
export type Channel = (typeof CHANNELS)[number];
/** Every place a conversation can happen. Website chat has no provider and no phone number. */
export const CONVERSATION_CHANNELS = [...CHANNELS, 'web_chat'] as const;
export type ConversationChannel = (typeof CONVERSATION_CHANNELS)[number];
export const CHANNEL_LABELS: Record<Channel, string> = {
  sms: 'Text message',
  whatsapp: 'WhatsApp',
};

/**
 * Why a message is being sent. The send gate applies different rules to each: a reply to a
 * customer who just called is treated differently from a promotion.
 */
export const MESSAGE_PURPOSES = [
  'missed_call_reply',
  'conversation',
  'transactional',
  'marketing',
  'opt_out_confirmation',
  'follow_up',
  'appointment_reminder',
  'quote',
  'evidence_request',
  'review_request',
  'payment_request',
  // Fixed advice to someone who reported danger. Never held back by a plan's allowance.
  'safety',
] as const;
export type MessagePurpose = (typeof MESSAGE_PURPOSES)[number];

export const MESSAGE_STATUSES = [
  'received',
  'queued',
  'sending',
  'sent',
  'delivered',
  'failed',
  'blocked',
  'unconfirmed',
] as const;
export type MessageStatus = (typeof MESSAGE_STATUSES)[number];
export const MESSAGE_STATUS_LABELS: Record<MessageStatus, string> = {
  received: 'Received',
  queued: 'Waiting to send',
  sending: 'Sending',
  sent: 'Sent',
  delivered: 'Delivered',
  failed: 'Failed',
  blocked: 'Not sent',
  unconfirmed: 'Outcome unknown',
};

/** Why the send gate refused a message. Recorded on the message so the business can see it. */
export const BLOCK_REASONS = [
  'recovery_disabled',
  'test_mode',
  'channel_disabled',
  'suppressed',
  'no_consent',
  'quiet_hours',
  'rate_limited',
  'no_sender_number',
  'not_a_mobile_number',
  'plan_limit',
  'contact_deleted',
  'tenant_suspended',
  'number_not_approved',
  'superseded',
] as const;
export type BlockReason = (typeof BLOCK_REASONS)[number];
export const BLOCK_REASON_LABELS: Record<BlockReason, string> = {
  recovery_disabled: 'Missed-call replies are switched off',
  test_mode: 'The business is in test mode and this is not a test number',
  channel_disabled: 'This channel is not available for the business',
  suppressed: 'The customer asked not to be messaged',
  no_consent: 'The customer has not agreed to this kind of message',
  quiet_hours: 'It was outside the hours when messages may be sent',
  rate_limited: 'Too many messages were sent to this number recently',
  no_sender_number: 'The business has no number that can send messages',
  not_a_mobile_number: 'The caller did not share a number that can receive messages',
  plan_limit: 'The business has sent all the messages its plan allows this month',
  contact_deleted: "The customer's personal data was removed before it was sent",
  tenant_suspended: 'The business account is suspended',
  number_not_approved: 'The business number has not been approved yet',
  superseded: 'Someone had already written to the customer',
};

export const CALL_STATUSES = ['ringing', 'answered', 'missed', 'failed'] as const;
export type CallStatus = (typeof CALL_STATUSES)[number];
export const CALL_STATUS_LABELS: Record<CallStatus, string> = {
  ringing: 'Ringing',
  answered: 'Answered',
  missed: 'Missed',
  failed: 'Failed',
};

/** Words that stop, restart, or explain messaging. Matched against the whole message, any case. */
export const STOP_WORDS = ['stop', 'stopall', 'unsubscribe', 'cancel', 'end', 'quit'] as const;
export const START_WORDS = ['start', 'unstop', 'yes'] as const;
export const HELP_WORDS = ['help', 'info'] as const;

export type KeywordIntent = 'stop' | 'start' | 'help' | null;
export function keywordIntent(body: string): KeywordIntent {
  const word = body
    .trim()
    .toLowerCase()
    .replace(/[.!]+$/, '');
  if ((STOP_WORDS as readonly string[]).includes(word)) return 'stop';
  if ((START_WORDS as readonly string[]).includes(word)) return 'start';
  if ((HELP_WORDS as readonly string[]).includes(word)) return 'help';
  return null;
}

// ---- Country profiles ----

export interface CountryProfile {
  /** Channels that may be used for automated messages in this country. */
  channels: readonly Channel[];
  /** Local hours during which automated, non-urgent messages are held back. */
  quietHours: { start: string; end: string };
  /** Whether a reply to a missed call needs the caller's prior written consent. */
  missedCallReplyNeedsConsent: boolean;
}

/**
 * Conservative defaults per country. These are product defaults, not legal advice: each business
 * remains responsible for the rules that apply to it. See docs/COMPLIANCE_NOTES.md.
 */
export const COUNTRY_PROFILES: Record<string, CountryProfile> = {
  US: {
    channels: ['sms'],
    quietHours: { start: '21:00', end: '08:00' },
    missedCallReplyNeedsConsent: false,
  },
  CA: {
    channels: ['sms'],
    quietHours: { start: '21:00', end: '08:00' },
    missedCallReplyNeedsConsent: false,
  },
  GB: {
    channels: ['sms', 'whatsapp'],
    quietHours: { start: '21:00', end: '08:00' },
    missedCallReplyNeedsConsent: false,
  },
  AU: {
    channels: ['sms', 'whatsapp'],
    quietHours: { start: '21:00', end: '08:00' },
    missedCallReplyNeedsConsent: false,
  },
  IN: {
    channels: ['whatsapp'],
    quietHours: { start: '21:00', end: '09:00' },
    missedCallReplyNeedsConsent: true,
  },
};
export const DEFAULT_COUNTRY_PROFILE: CountryProfile = {
  channels: [],
  quietHours: { start: '21:00', end: '08:00' },
  missedCallReplyNeedsConsent: true,
};
export const countryProfile = (country: string | null): CountryProfile =>
  (country ? COUNTRY_PROFILES[country] : undefined) ?? DEFAULT_COUNTRY_PROFILE;

/** True when `minutes` (since local midnight) falls in a window that may wrap past midnight. */
export function inQuietHours(minutes: number, window: { start: string; end: string }): boolean {
  const start = parseTimeOfDay(window.start);
  const end = parseTimeOfDay(window.end);
  if (start === null || end === null || start === end) return false;
  return start < end ? minutes >= start && minutes < end : minutes >= start || minutes < end;
}

/** Minutes from `minutes` (since local midnight) until the quiet window ends. 0 outside it. */
export function minutesUntilQuietEnds(
  minutes: number,
  window: { start: string; end: string },
): number {
  const end = parseTimeOfDay(window.end);
  if (end === null || !inQuietHours(minutes, window)) return 0;
  return (((end - minutes) % 1440) + 1440) % 1440;
}

// ---- Where calls may be forwarded ----

/** Area codes in the +1 plan that are outside the US and Canada, or charge a premium. */
const NANP_COSTLY =
  /^\+1(?:242|246|264|268|284|345|441|473|649|658|664|721|758|767|784|809|829|849|868|869|876|900)/;
const TWO_DIGIT_CODES = /^(?:20|27|3[0-469]|4[013-9]|5[1-8]|6[0-6]|7|8[1246]|9[0-58])/;

/** The country calling code of an E.164 number, without the plus sign. */
export function callingCode(number: string): string {
  const digits = number.slice(1);
  if (digits.startsWith('1') || digits.startsWith('7')) return digits.slice(0, 1);
  return TWO_DIGIT_CODES.test(digits) ? digits.slice(0, 2) : digits.slice(0, 3);
}

/**
 * Whether calls to a business number may ring this phone. Forwarded calls are paid for by the
 * platform, so a phone in another country, or one that charges a premium, is refused.
 */
export function mayForwardTo(number: string, forwardTo: string): boolean {
  if (callingCode(number) !== callingCode(forwardTo)) return false;
  // UK premium (09), service (087) and personal (070) numbers.
  return !NANP_COSTLY.test(forwardTo) && !/^\+44(?:9|87|70)/.test(forwardTo);
}

// ---- Recovery settings ----

export const MAX_SMS_LENGTH = 320;
/** Placeholders a business may use in a template. Anything else is sent as typed. */
export const TEMPLATE_PLACEHOLDERS = ['{business}'] as const;

const templateSchema = z
  .string()
  .trim()
  .min(10, 'Write at least a short sentence')
  .max(MAX_SMS_LENGTH - 60, 'Keep the message short enough to fit in two text messages');

export const DEFAULT_MISSED_CALL_TEMPLATE =
  'Hi, this is {business}. Sorry we missed your call. How can we help? Reply here and we will get back to you.';
export const DEFAULT_AFTER_HOURS_TEMPLATE =
  'Hi, this is {business}. We are closed right now. Reply with what you need and we will get back to you when we open.';

export const recoverySettingsSchema = z.object({
  /** Reply by text when a call is missed. Off until the business switches it on. */
  enabled: z.boolean().default(false),
  /** Also reply when the call came in outside opening hours. */
  replyAfterHours: z.boolean().default(true),
  missedCallTemplate: templateSchema.default(DEFAULT_MISSED_CALL_TEMPLATE),
  afterHoursTemplate: templateSchema.default(DEFAULT_AFTER_HOURS_TEMPLATE),
  /** Seconds the business phone rings before the call counts as missed. */
  ringSeconds: z.number().int().min(10).max(45).default(20),
  /**
   * Ask whoever picks up to press 1 before the caller is connected. A voicemail cannot, so a call
   * it answers counts as missed.
   */
  screenCalls: z.boolean().default(true),
  /** Hold replies back during the country's quiet hours, and send them when those end. */
  respectQuietHours: z.boolean().default(true),
  /** In test mode, replies go only to these numbers. */
  testRecipients: z.array(phoneSchema).max(5).default([]),
});
export type RecoverySettings = z.infer<typeof recoverySettingsSchema>;

export const recoverySettingsResponseSchema = z.object({
  enabled: z.boolean(),
  replyAfterHours: z.boolean(),
  missedCallTemplate: z.string(),
  afterHoursTemplate: z.string(),
  ringSeconds: z.number().int(),
  screenCalls: z.boolean(),
  respectQuietHours: z.boolean(),
  testRecipients: z.array(z.string()),
  /** What the country profile adds: shown so the business knows which rules apply. */
  quietHours: z.object({ start: timeOfDaySchema, end: timeOfDaySchema }),
  availableChannels: z.array(z.enum(CHANNELS)),
});

/** The fixed line added to the first automated message, so the recipient can always opt out. */
export const OPT_OUT_FOOTER = 'Reply STOP to opt out.';

export function renderTemplate(template: string, values: { business: string }): string {
  return template.replaceAll('{business}', values.business);
}

// ---- Phone numbers ----

export const phoneNumberInputSchema = z.object({
  number: phoneSchema,
  label: z.string().trim().min(1, 'Name this number').max(60),
  /** The business's own phone, which rings when a customer calls this number. */
  forwardTo: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
    phoneSchema.nullable().default(null),
  ),
  smsEnabled: z.boolean().default(true),
  voiceEnabled: z.boolean().default(true),
  whatsappEnabled: z.boolean().default(false),
});
export const updatePhoneNumberSchema = phoneNumberInputSchema.omit({ number: true });

export const phoneNumberSchema = z.object({
  id: idSchema,
  number: z.string(),
  label: z.string(),
  forwardTo: z.string().nullable(),
  smsEnabled: z.boolean(),
  voiceEnabled: z.boolean(),
  whatsappEnabled: z.boolean(),
  /** False until the platform has confirmed the number belongs to this business. */
  approved: z.boolean(),
  createdAt: z.iso.datetime(),
});
export type PhoneNumber = z.infer<typeof phoneNumberSchema>;
export const phoneNumberListSchema = z.object({
  items: z.array(phoneNumberSchema),
  /** Where the telephone provider must send its events for these numbers. */
  webhooks: z.object({ voice: z.string(), sms: z.string(), status: z.string() }).nullable(),
});

/** A number as the platform console shows it. */
export const platformPhoneNumberSchema = z.object({
  id: idSchema,
  tenantId: idSchema,
  tenantName: z.string(),
  number: z.string(),
  forwardTo: z.string().nullable(),
  createdAt: z.iso.datetime(),
});
export type PlatformPhoneNumber = z.infer<typeof platformPhoneNumberSchema>;
export const platformPhoneNumberListSchema = z.object({
  items: z.array(platformPhoneNumberSchema),
});

// ---- Calls and messages ----

export const messageSchema = z.object({
  id: idSchema,
  direction: z.enum(['inbound', 'outbound']),
  channel: z.enum(CONVERSATION_CHANNELS),
  body: z.string(),
  purpose: z.enum(MESSAGE_PURPOSES).nullable(),
  status: z.enum(MESSAGE_STATUSES),
  blockedReason: z.enum(BLOCK_REASONS).nullable(),
  /** Milliseconds from the triggering event to the provider accepting the message. */
  sendLatencyMs: z.number().int().nullable(),
  createdAt: z.iso.datetime(),
  sentAt: z.iso.datetime().nullable(),
});
export type Message = z.infer<typeof messageSchema>;

export const callSchema = z.object({
  id: idSchema,
  status: z.enum(CALL_STATUSES),
  fromNumber: z.string().nullable(),
  toNumber: z.string(),
  numberLabel: z.string().nullable(),
  contactId: idSchema.nullable(),
  contactName: z.string().nullable(),
  leadId: idSchema.nullable(),
  afterHours: z.boolean().nullable(),
  durationSeconds: z.number().int().nullable(),
  /** What happened with the automatic reply, if one was considered. */
  reply: z
    .object({ status: z.enum(MESSAGE_STATUSES), blockedReason: z.enum(BLOCK_REASONS).nullable() })
    .nullable(),
  isTest: z.boolean(),
  startedAt: z.iso.datetime(),
});
export type Call = z.infer<typeof callSchema>;
export const callPageSchema = pageOf(callSchema);

export const callListQuerySchema = z.object({
  status: z.enum(CALL_STATUSES).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(25),
  cursor: z.string().min(1).max(512).optional(),
});

export const callDetailSchema = z.object({
  call: callSchema,
  messages: z.array(messageSchema),
});
export type CallDetail = z.infer<typeof callDetailSchema>;

// ---- Suppressions ----

export const suppressionSchema = z.object({
  id: idSchema,
  channel: z.enum(CHANNELS),
  address: z.string(),
  reason: z.enum(['stop_keyword', 'manual']),
  createdAt: z.iso.datetime(),
});
export const suppressionListSchema = z.object({ items: z.array(suppressionSchema) });
export const addSuppressionSchema = z.object({
  channel: z.enum(CHANNELS).default('sms'),
  address: phoneSchema,
});
