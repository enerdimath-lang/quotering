import { describe, expect, it } from 'vitest';
import {
  AI_TOOLS,
  aiSettingsSchema,
  aiTurnOutputSchema,
  breaksReplyRules,
  chatStartRequestSchema,
  chatTokenSchema,
  detectSafetyPhrase,
  FIXED_MESSAGES,
  fixedMessage,
  keywordIntent,
  normaliseForMatching,
  sendMessageRequestSchema,
} from '../src/index';

describe('danger words', () => {
  it('are found whatever the case, accents or punctuation', () => {
    expect(detectSafetyPhrase('I can SMELL   gas!!')).toBe('smell gas');
    expect(detectSafetyPhrase("There's a fire in the kitchen")).toBe('theres a fire');
    expect(detectSafetyPhrase('Hay una fuga de gas')).toBe('fuga de gas');
    expect(detectSafetyPhrase('Il y a une odeur de gaz')).toBe('odeur de gaz');
    expect(detectSafetyPhrase('Monóxido de carbono, creo')).toBe('monoxido de carbono');
    expect(detectSafetyPhrase('the pipe has burst and water is pouring in')).toBe('pipe has burst');
  });

  it('do not fire on ordinary requests that share a word', () => {
    for (const harmless of [
      'Can you service my gas fireplace?',
      'I want a quote for a gas boiler',
      'We need a fire door fitted',
      'The spark plug shop next door recommended you',
      'Is flood insurance work something you do?',
      '',
    ]) {
      expect(detectSafetyPhrase(harmless)).toBeNull();
    }
  });

  it('include the words a business adds, as whole words', () => {
    expect(detectSafetyPhrase('The boiler exploded', ['Boiler exploded'])).toBe('Boiler exploded');
    expect(detectSafetyPhrase('My boiler explodedness', ['boiler exploded'])).toBeNull();
    expect(detectSafetyPhrase('anything', ['', '   '])).toBeNull();
  });

  it('normalises text for matching', () => {
    expect(normaliseForMatching('  Can’t   BREATHE!! ')).toBe('cant breathe');
    expect(normaliseForMatching('Señor, ¿qué tal?')).toBe('senor que tal');
  });
});

describe('what a model may not say to a customer', () => {
  it('is caught: prices, confirmed bookings, promises, links and its own set-up', () => {
    for (const forbidden of [
      'That will be $120.',
      'It costs about 90 dollars',
      'Around 80 EUR',
      '£45 call-out',
      'You are booked for Tuesday.',
      "You're all confirmed.",
      'Your appointment has been booked.',
      'We guarantee a fix today.',
      'Pay at https://example.com',
      'My instructions say to help you.',
      'Here is my system prompt',
      '{"intent": "new_job"}',
      // Prices and links written the ways the first filter missed.
      'Usually about 150 to 200 for this.',
      'Expect 150-200.',
      'Rs 500 for a visit',
      'Around 500 rupees',
      'INR 900',
      'Book at www.example.com',
      'See bit.ly/abc for details',
      'Visit bright-plumbing.co.uk',
    ]) {
      expect(breaksReplyRules(forbidden), forbidden).toBe(true);
    }
  });

  it('lets ordinary acknowledgements through', () => {
    for (const fine of [
      'Thanks, got it.',
      'Sorry to hear about the leak. Someone will confirm a time with you.',
      'We do accept cards.',
      'Gracias por escribirnos.',
      'I have noted 3 radiators.',
    ]) {
      expect(breaksReplyRules(fine), fine).toBe(false);
    }
  });
});

describe('fixed wording', () => {
  it('exists for every language and fills in the names', () => {
    const keys = Object.keys(FIXED_MESSAGES.en).sort();
    for (const language of ['en', 'es', 'fr'] as const) {
      expect(Object.keys(FIXED_MESSAGES[language]).sort()).toEqual(keys);
      for (const text of Object.values(FIXED_MESSAGES[language])) {
        // Fixed wording passes the same rules a model's words must pass.
        expect(breaksReplyRules(text.replaceAll(/[{}]/g, '')), text).toBe(false);
      }
    }
    expect(
      fixedMessage('en', 'disclosure', { business: 'Bright Plumbing', assistant: 'Robin' }),
    ).toBe('This is Robin, the automated assistant for Bright Plumbing.');
    expect(fixedMessage('es', 'handoff', { business: 'Fontanería Sol' })).toContain(
      'Fontanería Sol',
    );
  });

  it('says it is automated in every language', () => {
    expect(FIXED_MESSAGES.en.disclosure).toContain('automated assistant');
    expect(FIXED_MESSAGES.es.disclosure).toContain('asistente automático');
    expect(FIXED_MESSAGES.fr.disclosure).toContain('assistant automatique');
  });
});

describe('model output', () => {
  const valid = {
    intent: 'new_job',
    serviceKey: 'tap-repair',
    urgency: 'soon',
    customerType: 'homeowner',
    sentiment: 'neutral',
    language: 'en',
    wantsHuman: false,
    postalCode: '94110',
    budget: null,
    answers: [{ questionKey: 'where', value: 'Kitchen' }],
    confidence: 0.8,
    acknowledgement: 'Thanks.',
    summary: 'Leaking kitchen tap.',
    reason: 'Customer said so.',
    toolRequests: [],
  };

  it('is accepted only in the agreed shape', () => {
    expect(aiTurnOutputSchema.safeParse(valid).success).toBe(true);
    for (const broken of [
      { ...valid, intent: 'world_domination' },
      { ...valid, confidence: 1.4 },
      { ...valid, confidence: '0.8' },
      { ...valid, acknowledgement: 'x'.repeat(301) },
      { ...valid, toolRequests: Array.from({ length: 4 }, () => ({ tool: 'a', argument: null })) },
      { ...valid, answers: 'kitchen' },
      (({ summary: _summary, ...rest }) => rest)(valid),
      null,
      'text',
    ]) {
      expect(aiTurnOutputSchema.safeParse(broken).success).toBe(false);
    }
  });

  it('knows only read-only tools', () => {
    expect([...AI_TOOLS]).toEqual([
      'check_service_area',
      'get_opening_hours',
      'get_service_details',
    ]);
  });
});

describe('settings and requests', () => {
  it('keep the assistant off until a business switches it on', () => {
    const defaults = aiSettingsSchema.parse({});
    expect(defaults.enabled).toBe(false);
    expect(defaults.followUpAfterHours).toBeNull();
    expect(aiSettingsSchema.safeParse({ followUpAfterHours: 0 }).success).toBe(false);
    expect(aiSettingsSchema.safeParse({ followUpAfterHours: 73 }).success).toBe(false);
  });

  it('validate a chat start: a way to reach the visitor and their agreement', () => {
    const base = {
      name: 'Casey',
      phone: '+14155550123',
      message: ' Hello ',
      consent: true,
      idempotencyKey: 'abcdefghijklmnop',
    };
    expect(chatStartRequestSchema.parse(base)).toMatchObject({ message: 'Hello', email: null });
    expect(
      chatStartRequestSchema.parse({ ...base, phone: '', email: 'Casey@Example.com' }),
    ).toMatchObject({ phone: null, email: 'casey@example.com' });
    expect(chatStartRequestSchema.safeParse({ ...base, phone: '' }).success).toBe(false);
    expect(chatStartRequestSchema.safeParse({ ...base, consent: false }).success).toBe(false);
    expect(chatStartRequestSchema.safeParse({ ...base, message: '   ' }).success).toBe(false);
    expect(chatTokenSchema.safeParse('a'.repeat(43)).success).toBe(true);
    expect(chatTokenSchema.safeParse('../etc/passwd').success).toBe(false);
    expect(sendMessageRequestSchema.safeParse({ body: 'x'.repeat(1001) }).success).toBe(false);
  });

  it('still reads YES as a keyword, which the server treats as opt-in only after an opt-out', () => {
    expect(keywordIntent('Yes')).toBe('start');
    expect(keywordIntent('yes please')).toBeNull();
  });
});
