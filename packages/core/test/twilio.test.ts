import { describe, expect, it } from 'vitest';
import {
  callDuration,
  ChannelError,
  createTwilioSender,
  forwardCallTwiml,
  isCallOver,
  MockSender,
  parseAddress,
  parseDeliveryEvent,
  parseDialOutcome,
  parseInboundMessage,
  parseVoiceEvent,
  sayAndHangUpTwiml,
  twilioSignature,
  verifyTwilioSignature,
} from '../src/index';

// The example from Twilio's own documentation of request validation.
const DOC_URL = 'https://mycompany.com/myapp.php?foo=1&bar=2';
const DOC_PARAMS = {
  CallSid: 'CA1234567890ABCDE',
  Caller: '+12349013030',
  Digits: '1234',
  From: '+12349013030',
  To: '+18005551212',
};
const DOC_TOKEN = '12345';
const DOC_SIGNATURE = '0/KCTR6DLpKmkAf8muzZqo1nDgQ=';

describe('twilio signature', () => {
  it('matches the documented example', () => {
    expect(twilioSignature(DOC_TOKEN, DOC_URL, DOC_PARAMS)).toBe(DOC_SIGNATURE);
    expect(verifyTwilioSignature(DOC_TOKEN, DOC_URL, DOC_PARAMS, DOC_SIGNATURE)).toBe(true);
  });

  it('does not depend on the order the fields arrive in', () => {
    const reversed = Object.fromEntries(Object.entries(DOC_PARAMS).reverse());
    expect(twilioSignature(DOC_TOKEN, DOC_URL, reversed)).toBe(DOC_SIGNATURE);
  });

  it('fails for another token, address, field value, or a missing header', () => {
    expect(verifyTwilioSignature('54321', DOC_URL, DOC_PARAMS, DOC_SIGNATURE)).toBe(false);
    expect(verifyTwilioSignature(DOC_TOKEN, `${DOC_URL}&baz=3`, DOC_PARAMS, DOC_SIGNATURE)).toBe(
      false,
    );
    expect(
      verifyTwilioSignature(DOC_TOKEN, DOC_URL, { ...DOC_PARAMS, Digits: '1235' }, DOC_SIGNATURE),
    ).toBe(false);
    expect(verifyTwilioSignature(DOC_TOKEN, DOC_URL, DOC_PARAMS, undefined)).toBe(false);
    expect(verifyTwilioSignature(DOC_TOKEN, DOC_URL, DOC_PARAMS, '')).toBe(false);
    expect(verifyTwilioSignature(DOC_TOKEN, DOC_URL, DOC_PARAMS, 'short')).toBe(false);
  });
});

describe('twilio events', () => {
  it('reads addresses, with and without a channel prefix', () => {
    expect(parseAddress('+14155550123', 'sms')).toEqual({ channel: 'sms', number: '+14155550123' });
    expect(parseAddress('whatsapp:+14155550123', 'sms')).toEqual({
      channel: 'whatsapp',
      number: '+14155550123',
    });
    expect(parseAddress('anonymous', 'voice').number).toBeNull();
    expect(parseAddress(undefined, 'voice').number).toBeNull();
    expect(parseAddress('+1415', 'voice').number).toBeNull();
  });

  it('reads a call, allowing a withheld caller', () => {
    expect(parseVoiceEvent({ CallSid: 'CA1', To: '+14155550100', From: '+14155550123' })).toEqual({
      callId: 'CA1',
      to: '+14155550100',
      from: '+14155550123',
    });
    expect(parseVoiceEvent({ CallSid: 'CA1', To: '+14155550100', From: 'anonymous' })?.from).toBe(
      null,
    );
    expect(parseVoiceEvent({ To: '+14155550100' })).toBeNull();
    expect(parseVoiceEvent({ CallSid: 'CA1', To: 'client:someone' })).toBeNull();
    expect(parseVoiceEvent({ CallSid: 'x'.repeat(201), To: '+14155550100' })).toBeNull();
  });

  it('maps how ringing ended', () => {
    expect(parseDialOutcome({ DialCallStatus: 'completed' })).toBe('answered');
    // Picked up, but the caller was never connected: a voicemail, or nobody pressed 1.
    expect(parseDialOutcome({ DialCallStatus: 'completed', DialBridged: 'false' })).toBe('missed');
    expect(parseDialOutcome({ DialCallStatus: 'completed', DialBridged: 'true' })).toBe('answered');
    expect(parseDialOutcome({ DialCallStatus: 'no-answer' })).toBe('missed');
    expect(parseDialOutcome({ DialCallStatus: 'busy' })).toBe('missed');
    expect(parseDialOutcome({ DialCallStatus: 'canceled' })).toBe('missed');
    expect(parseDialOutcome({ DialCallStatus: 'failed' })).toBe('failed');
    expect(parseDialOutcome({ DialCallStatus: 'something-new' })).toBeNull();
    expect(parseDialOutcome({})).toBeNull();
    expect(isCallOver({ CallStatus: 'completed' })).toBe(true);
    expect(isCallOver({ CallStatus: 'in-progress' })).toBe(false);
    expect(callDuration({ DialCallDuration: '42' })).toBe(42);
    expect(callDuration({ CallDuration: '-1' })).toBeNull();
    expect(callDuration({})).toBeNull();
  });

  it('reads an incoming message and cuts an oversized body', () => {
    expect(
      parseInboundMessage({
        MessageSid: 'SM1',
        From: 'whatsapp:+14155550123',
        To: 'whatsapp:+14155550100',
        Body: 'Hello',
      }),
    ).toEqual({
      messageId: 'SM1',
      channel: 'whatsapp',
      from: '+14155550123',
      to: '+14155550100',
      body: 'Hello',
    });
    const long = parseInboundMessage({
      SmsSid: 'SM2',
      From: '+14155550123',
      To: '+14155550100',
      Body: 'x'.repeat(5000),
    });
    expect(long?.channel).toBe('sms');
    expect(long?.body).toHaveLength(1600);
    expect(
      parseInboundMessage({ MessageSid: 'SM3', From: 'nobody', To: '+14155550100' }),
    ).toBeNull();
    expect(parseInboundMessage({ From: '+14155550123', To: '+14155550100' })).toBeNull();
  });

  it('reads a delivery report and keeps only a numeric error code', () => {
    expect(
      parseDeliveryEvent({
        MessageSid: 'SM1',
        MessageStatus: 'Undelivered',
        ErrorCode: '30003',
        To: '+14155550123',
        From: '+14155550100',
      }),
    ).toEqual({
      messageId: 'SM1',
      providerStatus: 'undelivered',
      errorCode: '30003',
      to: '+14155550123',
      from: '+14155550100',
    });
    expect(
      parseDeliveryEvent({ MessageSid: 'SM1', MessageStatus: 'sent', ErrorCode: '<b>' })?.errorCode,
    ).toBeNull();
    expect(parseDeliveryEvent({ MessageSid: 'SM1', MessageStatus: 'not a status!' })).toBeNull();
    expect(parseDeliveryEvent({ MessageStatus: 'sent' })).toBeNull();
  });

  it('escapes everything it puts into call instructions', () => {
    const twiml = forwardCallTwiml({
      forwardTo: '+14155550100',
      callerId: '"><Redirect>',
      ringSeconds: 20.4,
      actionUrl: 'https://api.example.com/hook?a=1&b=2',
    });
    expect(twiml).toContain('timeout="20"');
    expect(twiml).toContain('callerId="&quot;&gt;&lt;Redirect&gt;"');
    expect(twiml).toContain('action="https://api.example.com/hook?a=1&amp;b=2"');
    expect(twiml).not.toContain('<Redirect>');
    expect(sayAndHangUpTwiml("We're <closed> & away")).toContain(
      '<Say>We&apos;re &lt;closed&gt; &amp; away</Say><Hangup/>',
    );
  });
});

describe('twilio sender', () => {
  const text = (value: unknown) => (typeof value === 'string' ? value : '');
  const request = { channel: 'sms' as const, from: '+14155550100', to: '+14155550123', body: 'Hi' };
  const reply = (status: number, body: unknown) =>
    Promise.resolve(new Response(JSON.stringify(body), { status }));
  const sender = (fetchImpl: typeof fetch) =>
    createTwilioSender({
      accountSid: 'ACtest',
      authToken: 'secret-token',
      statusCallbackUrl: 'https://api.example.com/webhooks/twilio/sms/status',
      fetch: fetchImpl,
    });

  it('posts the message as a form with basic authentication', async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const result = await sender((url, init) => {
      seen.push({ url: text(url), init: init ?? {} });
      return reply(201, { sid: 'SM123' });
    }).send(request);
    expect(result).toEqual({ providerMessageId: 'SM123' });
    expect(seen[0]?.url).toBe('https://api.twilio.com/2010-04-01/Accounts/ACtest/Messages.json');
    const form = new URLSearchParams(text(seen[0]?.init.body));
    expect(Object.fromEntries(form)).toEqual({
      From: '+14155550100',
      To: '+14155550123',
      Body: 'Hi',
      StatusCallback: 'https://api.example.com/webhooks/twilio/sms/status',
    });
    const headers = seen[0]?.init.headers as Record<string, string>;
    expect(headers.authorization).toBe(
      `Basic ${Buffer.from('ACtest:secret-token').toString('base64')}`,
    );
  });

  it('prefixes both numbers for WhatsApp', async () => {
    let body = '';
    await sender((_url, init) => {
      body = text(init?.body);
      return reply(201, { sid: 'SM1' });
    }).send({ ...request, channel: 'whatsapp' });
    const form = new URLSearchParams(body);
    expect(form.get('From')).toBe('whatsapp:+14155550100');
    expect(form.get('To')).toBe('whatsapp:+14155550123');
  });

  const failure = async (fetchImpl: typeof fetch): Promise<ChannelError> => {
    try {
      await sender(fetchImpl).send(request);
    } catch (error) {
      if (error instanceof ChannelError) return error;
    }
    throw new Error('Expected a ChannelError');
  };

  it('reports a refusal as not sent and final, with the provider code', async () => {
    const error = await failure(() => reply(400, { code: 21614, message: 'Not a mobile number' }));
    expect(error).toMatchObject({ outcome: 'not_sent', retryable: false, code: '21614' });
    // The error never carries the credential or the message text.
    expect(error.message).not.toContain('secret-token');
  });

  it('reports an overloaded or broken provider as worth another try', async () => {
    expect(await failure(() => reply(429, { code: 20429 }))).toMatchObject({
      outcome: 'not_sent',
      retryable: true,
    });
    expect(await failure(() => reply(503, {}))).toMatchObject({
      outcome: 'not_sent',
      retryable: true,
    });
  });

  it('reports no answer at all as an unknown outcome, which is never retried', async () => {
    const error = await failure(() => Promise.reject(new Error('socket hang up')));
    expect(error).toMatchObject({ outcome: 'unknown', retryable: false });
  });
});

describe('mock sender', () => {
  it('records what it was asked to send and reaches nobody', async () => {
    const mock = new MockSender();
    const first = await mock.send({ channel: 'sms', from: '+1415555', to: '+1628555', body: 'A' });
    const second = await mock.send({ channel: 'sms', from: '+1415555', to: '+1628556', body: 'B' });
    expect(first.providerMessageId).not.toBe(second.providerMessageId);
    expect(mock.provider).toBe('mock');
    expect(mock.to('+1628556')).toHaveLength(1);
    mock.clear();
    expect(mock.sent).toHaveLength(0);
  });
});
