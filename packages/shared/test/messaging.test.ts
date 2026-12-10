import { describe, expect, it } from 'vitest';
import {
  countryProfile,
  DEFAULT_AFTER_HOURS_TEMPLATE,
  DEFAULT_MISSED_CALL_TEMPLATE,
  inQuietHours,
  keywordIntent,
  MAX_SMS_LENGTH,
  OPT_OUT_FOOTER,
  phoneNumberInputSchema,
  recoverySettingsSchema,
  renderTemplate,
} from '../src/index';

describe('keywordIntent', () => {
  it('recognises the opt-out, opt-in and help words on their own, in any case', () => {
    for (const word of [
      'STOP',
      'stop',
      ' Stop. ',
      'Unsubscribe',
      'CANCEL',
      'end',
      'quit',
      'STOPALL',
    ]) {
      expect(keywordIntent(word)).toBe('stop');
    }
    for (const word of ['START', 'unstop', 'Yes!']) expect(keywordIntent(word)).toBe('start');
    for (const word of ['HELP', 'info']) expect(keywordIntent(word)).toBe('help');
  });

  it('leaves a sentence that merely contains such a word alone', () => {
    expect(keywordIntent('Please stop the leak under my sink')).toBeNull();
    expect(keywordIntent('Can you help me with a quote?')).toBeNull();
    expect(keywordIntent('yes please come tomorrow')).toBeNull();
    expect(keywordIntent('')).toBeNull();
  });
});

describe('quiet hours', () => {
  const night = { start: '21:00', end: '08:00' };
  it('covers a window that wraps past midnight', () => {
    expect(inQuietHours(21 * 60, night)).toBe(true);
    expect(inQuietHours(23 * 60 + 59, night)).toBe(true);
    expect(inQuietHours(0, night)).toBe(true);
    expect(inQuietHours(7 * 60 + 59, night)).toBe(true);
    expect(inQuietHours(8 * 60, night)).toBe(false);
    expect(inQuietHours(12 * 60, night)).toBe(false);
    expect(inQuietHours(20 * 60 + 59, night)).toBe(false);
  });

  it('covers a window inside one day, and nothing for an empty window', () => {
    const lunch = { start: '12:00', end: '13:00' };
    expect(inQuietHours(12 * 60 + 30, lunch)).toBe(true);
    expect(inQuietHours(13 * 60, lunch)).toBe(false);
    expect(inQuietHours(600, { start: '09:00', end: '09:00' })).toBe(false);
  });
});

describe('country profiles', () => {
  it('allows nothing automatic for a country it does not know', () => {
    expect(countryProfile(null).channels).toEqual([]);
    expect(countryProfile('ZZ').channels).toEqual([]);
    expect(countryProfile('ZZ').missedCallReplyNeedsConsent).toBe(true);
  });

  it('knows the first markets', () => {
    expect(countryProfile('US').channels).toEqual(['sms']);
    expect(countryProfile('GB').channels).toContain('whatsapp');
  });
});

describe('recovery settings', () => {
  it('starts switched off, with wording that fits a text message', () => {
    const defaults = recoverySettingsSchema.parse({});
    expect(defaults).toMatchObject({
      enabled: false,
      replyAfterHours: true,
      respectQuietHours: true,
      ringSeconds: 20,
      testRecipients: [],
    });
    for (const template of [DEFAULT_MISSED_CALL_TEMPLATE, DEFAULT_AFTER_HOURS_TEMPLATE]) {
      const longest = `${renderTemplate(template, { business: 'B'.repeat(80) })} ${OPT_OUT_FOOTER}`;
      expect(longest.length).toBeLessThanOrEqual(MAX_SMS_LENGTH);
    }
  });

  it('refuses wording that is too short or too long, and a ring time out of range', () => {
    expect(recoverySettingsSchema.safeParse({ missedCallTemplate: 'Hi' }).success).toBe(false);
    expect(
      recoverySettingsSchema.safeParse({ missedCallTemplate: 'x'.repeat(MAX_SMS_LENGTH) }).success,
    ).toBe(false);
    expect(recoverySettingsSchema.safeParse({ ringSeconds: 9 }).success).toBe(false);
    expect(recoverySettingsSchema.safeParse({ ringSeconds: 46 }).success).toBe(false);
    expect(recoverySettingsSchema.safeParse({ testRecipients: ['12345'] }).success).toBe(false);
  });

  it('fills in the business name wherever it is used', () => {
    expect(renderTemplate('{business} here. Thanks, {business}.', { business: 'Acme' })).toBe(
      'Acme here. Thanks, Acme.',
    );
  });
});

describe('phone number input', () => {
  it('normalises numbers and treats an empty forwarding number as none', () => {
    const parsed = phoneNumberInputSchema.parse({
      number: '+1 (415) 555-0100',
      label: ' Main ',
      forwardTo: '  ',
    });
    expect(parsed).toMatchObject({
      number: '+14155550100',
      label: 'Main',
      forwardTo: null,
      smsEnabled: true,
      voiceEnabled: true,
      whatsappEnabled: false,
    });
    expect(phoneNumberInputSchema.safeParse({ number: '4155550100', label: 'x' }).success).toBe(
      false,
    );
    expect(phoneNumberInputSchema.safeParse({ number: '+14155550100', label: '' }).success).toBe(
      false,
    );
  });
});
