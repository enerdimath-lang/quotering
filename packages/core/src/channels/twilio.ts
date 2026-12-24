import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Channel } from '@quotering/shared';
import type { ChannelSender, SendRequest, SendResult } from './types';
import { ChannelError } from './types';

/**
 * The Twilio adapter: everything that knows Twilio's wire formats. The rest of the platform sees
 * only the channel-neutral shapes in `types.ts`.
 */

export const TWILIO = 'twilio';

// ---- Signature ----

/**
 * Twilio signs each request: HMAC-SHA1, keyed with the account's auth token, over the full URL
 * followed by every POST parameter name and value, sorted by name. Returned base64 encoded.
 */
export function twilioSignature(
  authToken: string,
  url: string,
  params: Record<string, string>,
): string {
  const data = Object.keys(params)
    .sort()
    .reduce((text, key) => text + key + (params[key] ?? ''), url);
  return createHmac('sha1', authToken).update(Buffer.from(data, 'utf8')).digest('base64');
}

/** Constant-time check of the `X-Twilio-Signature` header. */
export function verifyTwilioSignature(
  authToken: string,
  url: string,
  params: Record<string, string>,
  header: string | undefined,
): boolean {
  if (!header) return false;
  const expected = Buffer.from(twilioSignature(authToken, url, params));
  const given = Buffer.from(header);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

// ---- Addresses ----

const E164 = /^\+[1-9][0-9]{6,14}$/;

export interface Address {
  channel: Channel | 'voice';
  /** E.164, or null when the provider gave none (a withheld caller id). */
  number: string | null;
}

/** `whatsapp:+14155550123` to its channel and number. A plain number is `fallback`. */
export function parseAddress(value: string | undefined, fallback: Channel | 'voice'): Address {
  const text = (value ?? '').trim();
  const whatsapp = text.toLowerCase().startsWith('whatsapp:');
  const number = whatsapp ? text.slice('whatsapp:'.length) : text;
  return {
    channel: whatsapp ? 'whatsapp' : fallback,
    number: E164.test(number) ? number : null,
  };
}

// ---- Inbound events ----

export interface VoiceEvent {
  callId: string;
  from: string | null;
  to: string;
}

const required = (params: Record<string, string>, name: string): string | null => {
  const value = params[name];
  return typeof value === 'string' && value !== '' && value.length <= 200 ? value : null;
};

export function parseVoiceEvent(params: Record<string, string>): VoiceEvent | null {
  const callId = required(params, 'CallSid');
  const to = parseAddress(params.To, 'voice').number;
  if (!callId || !to) return null;
  return { callId, to, from: parseAddress(params.From, 'voice').number };
}

export type DialOutcome = 'answered' | 'missed' | 'failed';

/**
 * The result of ringing the business phone, from the `<Dial action>` request. A phone that picked
 * up without the caller being connected to it, as a voicemail does, did not answer the call.
 */
export function parseDialOutcome(params: Record<string, string>): DialOutcome | null {
  switch (params.DialCallStatus) {
    case 'completed':
    case 'answered':
      return params.DialBridged?.toLowerCase() === 'false' ? 'missed' : 'answered';
    case 'no-answer':
    case 'busy':
    case 'canceled':
      return 'missed';
    case 'failed':
      return 'failed';
    default:
      return null;
  }
}

/** True when a call-status report says the call is over. */
export function isCallOver(params: Record<string, string>): boolean {
  return ['completed', 'busy', 'no-answer', 'canceled', 'failed'].includes(params.CallStatus ?? '');
}

export function callDuration(params: Record<string, string>): number | null {
  const seconds = Number(params.DialCallDuration ?? params.CallDuration);
  return Number.isInteger(seconds) && seconds >= 0 && seconds < 86_400 ? seconds : null;
}

export interface InboundMessageEvent {
  messageId: string;
  channel: Channel;
  from: string;
  to: string;
  body: string;
}

export function parseInboundMessage(params: Record<string, string>): InboundMessageEvent | null {
  const messageId = required(params, 'MessageSid') ?? required(params, 'SmsSid');
  const from = parseAddress(params.From, 'sms');
  const to = parseAddress(params.To, 'sms');
  if (!messageId || !from.number || !to.number || from.channel === 'voice') return null;
  return {
    messageId,
    channel: from.channel,
    from: from.number,
    to: to.number,
    // Longer than any real message. The rest is dropped rather than stored.
    body: (params.Body ?? '').slice(0, 1600),
  };
}

export interface DeliveryEvent {
  messageId: string;
  providerStatus: string;
  errorCode: string | null;
  to: string | null;
  from: string | null;
}

export function parseDeliveryEvent(params: Record<string, string>): DeliveryEvent | null {
  const messageId = required(params, 'MessageSid') ?? required(params, 'SmsSid');
  const providerStatus = (params.MessageStatus ?? params.SmsStatus ?? '').toLowerCase();
  if (!messageId || !/^[a-z_-]{2,30}$/.test(providerStatus)) return null;
  const errorCode = params.ErrorCode ?? '';
  return {
    messageId,
    providerStatus,
    errorCode: /^[0-9]{1,8}$/.test(errorCode) ? errorCode : null,
    to: parseAddress(params.To, 'sms').number,
    from: parseAddress(params.From, 'sms').number,
  };
}

// ---- Call instructions (TwiML) ----

const xml = (value: string) =>
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');

const document = (inner: string) =>
  `<?xml version="1.0" encoding="UTF-8"?><Response>${inner}</Response>`;

/** Ring the business phone; report the outcome to `actionUrl` when ringing ends. */
export function forwardCallTwiml(options: {
  forwardTo: string;
  callerId: string;
  ringSeconds: number;
  actionUrl: string;
  /** Asked of whoever picks up, before the caller is connected. */
  screenUrl?: string | undefined;
}): string {
  const screen = options.screenUrl ? ` url="${xml(options.screenUrl)}" method="POST"` : '';
  return document(
    `<Dial timeout="${Math.round(options.ringSeconds)}" callerId="${xml(options.callerId)}" action="${xml(options.actionUrl)}" method="POST" answerOnBridge="true"><Number${screen}>${xml(options.forwardTo)}</Number></Dial>`,
  );
}

/** Heard by whoever picked up the business phone. Without a key press the call is not connected. */
export function screenCallTwiml(actionUrl: string): string {
  return document(
    `<Gather numDigits="1" timeout="8" action="${xml(actionUrl)}" method="POST"><Say>A customer is calling. Press 1 to take the call.</Say></Gather><Hangup/>`,
  );
}

/** Say a short sentence and end the call. */
export function sayAndHangUpTwiml(sentence: string): string {
  return document(`<Say>${xml(sentence)}</Say><Hangup/>`);
}

export const hangUpTwiml = () => document('<Hangup/>');
export const emptyTwiml = () => document('');

// ---- Sending ----

export interface TwilioSenderOptions {
  accountSid: string;
  authToken: string;
  /** Where Twilio reports delivery. */
  statusCallbackUrl?: string | undefined;
  /** Replaceable in tests. */
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/** Twilio error codes that mean the number cannot receive this message at all. */
export const TWILIO_UNREACHABLE_CODES = new Set([
  21211, // invalid 'To' number
  21214, // 'To' number cannot be reached
  21408, // region not enabled
  21610, // recipient has opted out with the carrier
  21612, // not reachable by this sender
  21614, // not a mobile number
  21617, // body too long
  63016, // WhatsApp: outside the session window without a template
]);

export function createTwilioSender(options: TwilioSenderOptions): ChannelSender {
  const send = options.fetch ?? fetch;
  const endpoint = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(options.accountSid)}/Messages.json`;
  const authorization = `Basic ${Buffer.from(`${options.accountSid}:${options.authToken}`).toString('base64')}`;

  return {
    provider: TWILIO,
    async send(request: SendRequest): Promise<SendResult> {
      const prefix = request.channel === 'whatsapp' ? 'whatsapp:' : '';
      const form = new URLSearchParams({
        From: `${prefix}${request.from}`,
        To: `${prefix}${request.to}`,
        Body: request.body,
      });
      if (options.statusCallbackUrl) form.set('StatusCallback', options.statusCallbackUrl);

      let response: Response;
      try {
        response = await send(endpoint, {
          method: 'POST',
          headers: {
            authorization,
            'content-type': 'application/x-www-form-urlencoded',
          },
          body: form.toString(),
          signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
        });
      } catch {
        // No answer at all: the provider may or may not have accepted the message.
        throw new ChannelError('The provider did not answer', { outcome: 'unknown' });
      }

      const payload = (await response.json().catch(() => null)) as {
        sid?: unknown;
        code?: unknown;
      } | null;
      if (response.ok && typeof payload?.sid === 'string') {
        return { providerMessageId: payload.sid };
      }
      if (response.ok) {
        // Accepted, but the answer could not be read. Calling it a failure would invite a resend.
        throw new ChannelError('The provider accepted the message without a readable answer', {
          outcome: 'unknown',
        });
      }
      const code = typeof payload?.code === 'number' ? payload.code : null;
      if (response.status >= 500 || response.status === 429) {
        throw new ChannelError(`The provider answered ${response.status}`, {
          outcome: 'not_sent',
          retryable: true,
          code: code === null ? null : String(code),
        });
      }
      throw new ChannelError(`The provider refused the message (${response.status})`, {
        outcome: 'not_sent',
        retryable: false,
        code: code === null ? null : String(code),
      });
    },
  };
}
