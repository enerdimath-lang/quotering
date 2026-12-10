import { describe, expect, it } from 'vitest';
import {
  contactNameSchema,
  createLeadRequestSchema,
  nameKey,
  publicLeadRequestSchema,
  updateLeadRequestSchema,
  utmSchema,
} from '../src/leads';

const valid = {
  name: 'Casey Customer',
  phone: '+1 415 555 0101',
  email: 'Casey@Example.test',
  consent: true,
  idempotencyKey: 'web_0123456789abcdef0123456789abcdef',
  elapsedMs: 9000,
};

describe('comparing names', () => {
  it('ignores case, accents, punctuation and spacing', () => {
    expect(nameKey('José  Álvarez')).toBe('jose alvarez');
    expect(nameKey("O'Brien, Mary-Anne")).toBe('o brien mary anne');
    expect(nameKey('  JOSE ALVAREZ ')).toBe(nameKey('josé álvarez'));
  });

  it('keeps names in other scripts apart from each other', () => {
    expect(nameKey('李雷')).toBe('李雷');
    expect(nameKey('李雷')).not.toBe(nameKey('韩梅梅'));
  });
});

describe('contact names', () => {
  it('removes control characters and collapses spacing', () => {
    expect(contactNameSchema.parse('  Casey\t\n Customer\u0000 ')).toBe('Casey Customer');
  });

  it('refuses an empty or oversized name', () => {
    expect(contactNameSchema.safeParse(' \n ').success).toBe(false);
    expect(contactNameSchema.safeParse('x'.repeat(121)).success).toBe(false);
  });
});

describe('campaign values', () => {
  it('keeps short text and drops everything else without failing', () => {
    expect(utmSchema.parse({ source: ' google ', medium: 7, campaign: ['a'], term: '' })).toEqual({
      source: 'google',
      medium: null,
      campaign: null,
      term: null,
      content: null,
    });
    expect(utmSchema.parse({ source: 'x'.repeat(500) }).source).toHaveLength(120);
  });
});

describe('public request', () => {
  it('normalises the phone number and email', () => {
    const parsed = publicLeadRequestSchema.parse(valid);
    expect(parsed).toMatchObject({
      phone: '+14155550101',
      email: 'casey@example.test',
      marketingConsent: false,
      message: null,
      companyWebsite: '',
    });
  });

  it('needs a phone number or an email', () => {
    expect(publicLeadRequestSchema.safeParse({ ...valid, phone: '', email: '' }).success).toBe(
      false,
    );
    expect(publicLeadRequestSchema.safeParse({ ...valid, phone: '' }).success).toBe(true);
    expect(publicLeadRequestSchema.safeParse({ ...valid, email: '  ' }).success).toBe(true);
  });

  it('needs consent to be exactly true', () => {
    for (const consent of [false, 'true', 1, undefined]) {
      expect(publicLeadRequestSchema.safeParse({ ...valid, consent }).success).toBe(false);
    }
  });

  it('drops fields it does not know, such as a tenant id or a status', () => {
    const parsed = publicLeadRequestSchema.parse({ ...valid, tenantId: 'x', status: 'won' });
    expect(parsed).not.toHaveProperty('tenantId');
    expect(parsed).not.toHaveProperty('status');
  });
});

describe('leads added by staff', () => {
  it('accept only sources a person can choose', () => {
    const base = { name: 'Morgan', phone: '+14155550102' };
    expect(createLeadRequestSchema.safeParse({ ...base, source: 'walk_in' }).success).toBe(true);
    expect(createLeadRequestSchema.safeParse({ ...base, source: 'web_form' }).success).toBe(false);
  });

  it('allow a lost reason only on a lost lead', () => {
    expect(
      updateLeadRequestSchema.safeParse({ status: 'lost', lostReason: 'Too far' }).success,
    ).toBe(true);
    expect(
      updateLeadRequestSchema.safeParse({ status: 'won', lostReason: 'Too far' }).success,
    ).toBe(false);
    expect(
      updateLeadRequestSchema.parse({ status: 'won', lostReason: '  ' }).lostReason,
    ).toBeNull();
  });
});
