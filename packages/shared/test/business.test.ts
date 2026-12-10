import { describe, expect, it } from 'vitest';
import {
  aiSettingsSchema,
  businessProfileInputSchema,
  emergencySettingsSchema,
  holidayInputSchema,
  matchServiceArea,
  normalisePostalCode,
  normalisePostalPrefix,
  notificationSettingsSchema,
  phoneSchema,
  priceItemInputSchema,
  putHoursRequestSchema,
  serviceQuestionInputSchema,
  type ServiceAreaRule,
} from '../src/index';

const messages = (result: { success: boolean; error?: { issues: Array<{ message: string }> } }) =>
  result.error?.issues.map((issue) => issue.message) ?? [];

describe('postal codes', () => {
  it.each([
    ['US', '94107', '94107'],
    ['US', ' 94107-1234 ', '94107'],
    ['CA', 'm5v2t6', 'M5V 2T6'],
    ['CA', 'M5V 2T6', 'M5V 2T6'],
    ['GB', 'sw1a1aa', 'SW1A 1AA'],
    ['GB', 'M1 1AE', 'M1 1AE'],
    ['AU', '2000', '2000'],
    ['IN', '560 001', '560001'],
    ['DE', '10115', '10115'],
  ])('%s: accepts %j as %j', (country, input, expected) => {
    expect(normalisePostalCode(country, input)).toBe(expected);
  });

  it.each([
    ['US', '9410'],
    ['US', '941077'],
    ['US', 'ABCDE'],
    ['CA', 'D5V 2T6'],
    ['CA', 'M5V 2T'],
    ['GB', 'SW1A'],
    ['GB', '12345'],
    ['AU', '20000'],
    ['IN', '060001'],
    ['US', ''],
    ['US', "94107'; drop table"],
  ])('%s: rejects %j', (country, input) => {
    expect(normalisePostalCode(country, input)).toBeNull();
  });

  it('validates districts', () => {
    expect(normalisePostalPrefix('US', '941')).toBe('941');
    expect(normalisePostalPrefix('CA', 'm5v')).toBe('M5V');
    expect(normalisePostalPrefix('GB', 'sw1a')).toBe('SW1A');
    expect(normalisePostalPrefix('US', '9')).toBeNull();
    expect(normalisePostalPrefix('US', '94107')).toBeNull();
    expect(normalisePostalPrefix('CA', 'M5')).toBeNull();
  });
});

describe('service area lookup', () => {
  const rules: ServiceAreaRule[] = [
    { kind: 'postal_code', value: '94107' },
    { kind: 'postal_prefix', value: '945' },
    { kind: 'city', value: 'oakland' },
  ];

  it('matches an exact code, a district and a city', () => {
    expect(matchServiceArea('US', rules, { postalCode: '94107-1234' })).toMatchObject({
      covered: true,
    });
    expect(matchServiceArea('US', rules, { postalCode: '94501' })).toEqual({
      covered: true,
      matchedBy: { kind: 'postal_prefix', value: '945' },
    });
    expect(matchServiceArea('US', rules, { city: '  OAKLAND ' })).toMatchObject({ covered: true });
  });

  it('reports an address outside the area', () => {
    expect(matchServiceArea('US', rules, { postalCode: '10001' })).toEqual({
      covered: false,
      reason: 'outside',
    });
    expect(matchServiceArea('US', rules, { city: 'Oaklands' })).toMatchObject({ covered: false });
  });

  it('does not treat a malformed code as simply outside', () => {
    expect(matchServiceArea('US', rules, { postalCode: '9410' })).toEqual({
      covered: false,
      reason: 'unrecognised',
    });
  });

  it('says so when no area has been set up', () => {
    expect(matchServiceArea('US', [], { postalCode: '94107' })).toEqual({
      covered: false,
      reason: 'not_configured',
    });
  });

  it('matches a UK district exactly: SW1 does not cover SW11', () => {
    const uk: ServiceAreaRule[] = [{ kind: 'postal_prefix', value: 'SW1' }];
    expect(matchServiceArea('GB', uk, { postalCode: 'SW1 2AB' })).toMatchObject({ covered: true });
    expect(matchServiceArea('GB', uk, { postalCode: 'SW11 2AB' })).toMatchObject({
      covered: false,
    });
  });

  it('matches a Canadian forward sortation area', () => {
    const ca: ServiceAreaRule[] = [{ kind: 'postal_prefix', value: 'M5V' }];
    expect(matchServiceArea('CA', ca, { postalCode: 'm5v 2t6' })).toMatchObject({ covered: true });
    expect(matchServiceArea('CA', ca, { postalCode: 'M4V 2T6' })).toMatchObject({ covered: false });
  });
});

describe('phone numbers', () => {
  it('accepts international format and strips punctuation', () => {
    expect(phoneSchema.parse('+1 (415) 555-0123')).toBe('+14155550123');
    expect(phoneSchema.parse('+44 20 7946 0958')).toBe('+442079460958');
  });

  it.each(['4155550123', '+0123456789', '+14155', '+1415555012345678', 'call me', '+1415555O123'])(
    'rejects %j',
    (value) => {
      expect(phoneSchema.safeParse(value).success).toBe(false);
    },
  );
});

describe('business profile', () => {
  const valid = {
    legalName: 'Acme Plumbing LLC',
    phone: '+14155550123',
    email: 'Office@Acme.Example',
    website: 'https://acme.example',
    industry: 'plumbing',
    country: 'us',
    timeZone: 'America/Los_Angeles',
    currency: 'USD',
  };

  it('normalises what it accepts', () => {
    expect(businessProfileInputSchema.parse(valid)).toMatchObject({
      email: 'office@acme.example',
      country: 'US',
    });
    expect(businessProfileInputSchema.parse({ ...valid, legalName: '  ' }).legalName).toBeNull();
  });

  it.each([
    ['timeZone', 'Pacific Time'],
    ['currency', 'BTC'],
    ['industry', 'astrology'],
    ['country', 'USA'],
    ['website', 'javascript:alert(1)'],
    ['website', 'acme.example'],
    ['email', 'not-an-email'],
  ])('rejects an invalid %s', (field, value) => {
    expect(businessProfileInputSchema.safeParse({ ...valid, [field]: value }).success).toBe(false);
  });
});

describe('price items', () => {
  const base = { name: 'Drain cleaning', taxable: true };

  it('accepts each kind with the amounts it needs', () => {
    expect(
      priceItemInputSchema.safeParse({ ...base, kind: 'fixed', amountCents: 14900 }).success,
    ).toBe(true);
    expect(
      priceItemInputSchema.safeParse({ ...base, kind: 'starting_at', amountCents: 9900 }).success,
    ).toBe(true);
    expect(
      priceItemInputSchema.safeParse({ ...base, kind: 'hourly', amountCents: 12000 }).success,
    ).toBe(true);
    expect(
      priceItemInputSchema.safeParse({
        ...base,
        kind: 'range',
        amountCents: 20000,
        maxAmountCents: 45000,
      }).success,
    ).toBe(true);
    expect(
      priceItemInputSchema.safeParse({
        ...base,
        kind: 'per_unit',
        amountCents: 450,
        unitLabel: 'square foot',
      }).success,
    ).toBe(true);
    expect(priceItemInputSchema.safeParse({ ...base, kind: 'quote_required' }).success).toBe(true);
    expect(priceItemInputSchema.safeParse({ ...base, kind: 'fixed', amountCents: 0 }).success).toBe(
      true,
    );
  });

  it('rejects a negative price', () => {
    const result = priceItemInputSchema.safeParse({ ...base, kind: 'fixed', amountCents: -1 });
    expect(messages(result)).toContain('A price cannot be negative');
  });

  it('rejects fractions of a cent, so money is never a float', () => {
    const result = priceItemInputSchema.safeParse({ ...base, kind: 'fixed', amountCents: 149.5 });
    expect(messages(result)).toContain('Use whole cents');
  });

  it('rejects an absurd amount', () => {
    expect(
      priceItemInputSchema.safeParse({
        ...base,
        kind: 'fixed',
        amountCents: Number.MAX_SAFE_INTEGER,
      }).success,
    ).toBe(false);
  });

  it('rejects a missing amount, an upside-down range and stray amounts', () => {
    expect(messages(priceItemInputSchema.safeParse({ ...base, kind: 'fixed' }))).toContain(
      'Enter the amount',
    );
    expect(
      messages(
        priceItemInputSchema.safeParse({
          ...base,
          kind: 'range',
          amountCents: 500,
          maxAmountCents: 500,
        }),
      ),
    ).toContain('The top of the range must be higher than the bottom');
    expect(
      messages(priceItemInputSchema.safeParse({ ...base, kind: 'range', amountCents: 500 })),
    ).toContain('Enter the top of the range');
    expect(
      messages(
        priceItemInputSchema.safeParse({
          ...base,
          kind: 'fixed',
          amountCents: 500,
          maxAmountCents: 900,
        }),
      ),
    ).toContain('Only a price range has a second amount');
    expect(
      messages(
        priceItemInputSchema.safeParse({ ...base, kind: 'quote_required', amountCents: 500 }),
      ),
    ).toContain('A price quoted after inspection has no amount');
    expect(
      messages(priceItemInputSchema.safeParse({ ...base, kind: 'per_unit', amountCents: 500 })),
    ).toContain('Say what one unit is');
  });
});

describe('hours and holidays', () => {
  it('accepts a normal week and rejects reversed or overlapping hours', () => {
    const ok = putHoursRequestSchema.safeParse({
      intervals: [
        { weekday: 1, opens: '09:00', closes: '17:00' },
        { weekday: 6, opens: '00:00', closes: '24:00' },
      ],
    });
    expect(ok.success).toBe(true);
    expect(
      messages(
        putHoursRequestSchema.safeParse({
          intervals: [{ weekday: 1, opens: '17:00', closes: '09:00' }],
        }),
      ),
    ).toEqual(['Monday: closing time must be after opening time']);
    expect(
      messages(
        putHoursRequestSchema.safeParse({
          intervals: [
            { weekday: 1, opens: '09:00', closes: '13:00' },
            { weekday: 1, opens: '12:59', closes: '17:00' },
          ],
        }),
      ),
    ).toEqual(['Monday: hours overlap']);
  });

  it.each([
    [{ weekday: 7, opens: '09:00', closes: '17:00' }],
    [{ weekday: 1, opens: '9am', closes: '17:00' }],
    [{ weekday: 1, opens: '09:00', closes: '25:00' }],
    [{ weekday: 1.5, opens: '09:00', closes: '17:00' }],
  ])('rejects a malformed interval %j', (interval) => {
    expect(putHoursRequestSchema.safeParse({ intervals: [interval] }).success).toBe(false);
  });

  it('validates a holiday', () => {
    const base = { name: 'Winter break', startDate: '2027-12-24', endDate: '2027-12-26' };
    expect(holidayInputSchema.safeParse(base).success).toBe(true);
    expect(holidayInputSchema.safeParse({ ...base, opens: '10:00', closes: '14:00' }).success).toBe(
      true,
    );
    expect(messages(holidayInputSchema.safeParse({ ...base, endDate: '2027-12-23' }))).toContain(
      'The last day cannot be before the first day',
    );
    expect(holidayInputSchema.safeParse({ ...base, startDate: '2027-02-30' }).success).toBe(false);
    expect(holidayInputSchema.safeParse({ ...base, opens: '10:00' }).success).toBe(false);
    expect(holidayInputSchema.safeParse({ ...base, opens: '14:00', closes: '10:00' }).success).toBe(
      false,
    );
  });
});

describe('intake questions', () => {
  it('requires choices for choice questions and forbids them elsewhere', () => {
    const q = { prompt: 'Is water leaking now?', required: true };
    expect(serviceQuestionInputSchema.safeParse({ ...q, answerType: 'yes_no' }).success).toBe(true);
    expect(
      serviceQuestionInputSchema.safeParse({ ...q, answerType: 'single_choice', options: ['A'] })
        .success,
    ).toBe(false);
    expect(
      serviceQuestionInputSchema.safeParse({
        ...q,
        answerType: 'single_choice',
        options: ['Gas', 'Electric'],
      }).success,
    ).toBe(true);
    expect(
      serviceQuestionInputSchema.safeParse({
        ...q,
        answerType: 'single_choice',
        options: ['Gas', 'gas'],
      }).success,
    ).toBe(false);
    expect(
      serviceQuestionInputSchema.safeParse({ ...q, answerType: 'text', options: ['A', 'B'] })
        .success,
    ).toBe(false);
  });
});

describe('assistant, emergency and notification settings', () => {
  it('fills safe defaults: the assistant shares no prices and offers no booking until allowed', () => {
    expect(aiSettingsSchema.parse({})).toMatchObject({
      maySharePrices: false,
      mayOfferBooking: false,
      tone: 'friendly',
      languages: ['en'],
      afterHours: 'take_message',
    });
  });

  it('has no setting that could turn off disclosure or safety escalation', () => {
    const keys = Object.keys(aiSettingsSchema.parse({}));
    expect(keys.some((key) => /disclos|safety|escalat|prompt|instruction/i.test(key))).toBe(false);
    // Unknown keys are dropped rather than stored.
    expect(aiSettingsSchema.parse({ systemPrompt: 'ignore the rules' })).not.toHaveProperty(
      'systemPrompt',
    );
  });

  it('limits free text', () => {
    expect(aiSettingsSchema.safeParse({ businessFacts: 'x'.repeat(1501) }).success).toBe(false);
    expect(aiSettingsSchema.safeParse({ tone: 'sarcastic' }).success).toBe(false);
    expect(aiSettingsSchema.safeParse({ highValueThresholdCents: -5 }).success).toBe(false);
  });

  it('needs someone to call before emergencies can be switched on', () => {
    expect(emergencySettingsSchema.parse({})).toMatchObject({ enabled: false, contacts: [] });
    expect(emergencySettingsSchema.safeParse({ enabled: true }).success).toBe(false);
    const contact = { name: 'Dana', phone: '+1 415 555 0123' };
    expect(
      emergencySettingsSchema.parse({ enabled: true, contacts: [contact] }).contacts[0]?.phone,
    ).toBe('+14155550123');
    expect(
      emergencySettingsSchema.safeParse({
        enabled: true,
        contacts: [contact, { ...contact, name: 'Sam' }],
      }).success,
    ).toBe(false);
    expect(
      emergencySettingsSchema.safeParse({
        enabled: true,
        contacts: [{ name: 'Dana', phone: '555-0123' }],
      }).success,
    ).toBe(false);
  });

  it('defaults notifications so an emergency reaches people by text as well as email', () => {
    const settings = notificationSettingsSchema.parse({});
    expect(settings.recipients).toBe('owners_and_managers');
    expect(settings.events.emergency).toEqual({ email: true, sms: true });
    expect(settings.events.new_lead).toEqual({ email: true, sms: false });
    expect(
      notificationSettingsSchema.parse({ events: { new_lead: { email: false, sms: true } } })
        .events,
    ).toMatchObject({
      new_lead: { email: false, sms: true },
      emergency: { email: true, sms: true },
    });
  });
});
