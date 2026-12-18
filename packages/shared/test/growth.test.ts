import { describe, expect, it } from 'vitest';
import {
  campaignAudienceSchema,
  campaignRequestSchema,
  costPerBooked,
  feedbackRequestSchema,
  paymentConnectionSchema,
  reviewSettingsSchema,
} from '../src/index';

describe('cost per booked job', () => {
  it('exists only with a cost and at least one booking', () => {
    expect(costPerBooked(null, 3)).toBeNull();
    expect(costPerBooked(9000, 0)).toBeNull();
    expect(costPerBooked(0, 2)).toBe(0);
    expect(costPerBooked(10_000, 3)).toBe(3333);
  });
});

describe('campaigns', () => {
  it('describe their audience within sensible bounds', () => {
    expect(
      campaignAudienceSchema.safeParse({ kind: 'reactivation', monthsSinceVisit: 12 }).success,
    ).toBe(true);
    expect(
      campaignAudienceSchema.safeParse({ kind: 'reactivation', monthsSinceVisit: 1 }).success,
    ).toBe(false);
    expect(campaignAudienceSchema.safeParse({ kind: 'seasonal', serviceId: null }).success).toBe(
      true,
    );
    expect(
      campaignAudienceSchema.safeParse({ kind: 'estimate_follow_up', daysSinceSent: 2 }).success,
    ).toBe(false);
    expect(campaignAudienceSchema.safeParse({ kind: 'everyone' }).success).toBe(false);
  });

  it('need a name and a short message, and a cost is optional', () => {
    const base = {
      name: 'Spring',
      audience: { kind: 'seasonal', serviceId: null },
      message: 'Book your spring service now.',
    };
    expect(campaignRequestSchema.parse(base).costCents).toBeNull();
    expect(campaignRequestSchema.safeParse({ ...base, message: 'Hi' }).success).toBe(false);
    expect(campaignRequestSchema.safeParse({ ...base, message: 'x'.repeat(301) }).success).toBe(
      false,
    );
    expect(campaignRequestSchema.safeParse({ ...base, costCents: -1 }).success).toBe(false);
  });
});

describe('reviews', () => {
  it('need an https review address', () => {
    expect(reviewSettingsSchema.parse({}).enabled).toBe(false);
    expect(reviewSettingsSchema.safeParse({ reviewUrl: 'https://g.page/r/x' }).success).toBe(true);
    expect(reviewSettingsSchema.safeParse({ reviewUrl: 'http://g.page/r/x' }).success).toBe(false);
    expect(reviewSettingsSchema.safeParse({ reviewUrl: 'javascript:alert(1)' }).success).toBe(
      false,
    );
    expect(reviewSettingsSchema.parse({ reviewUrl: '' }).reviewUrl).toBeNull();
    expect(reviewSettingsSchema.safeParse({ delayHours: 0 }).success).toBe(false);
  });

  it('take a rating from 1 to 5', () => {
    expect(feedbackRequestSchema.safeParse({ rating: 1 }).success).toBe(true);
    expect(feedbackRequestSchema.safeParse({ rating: 0 }).success).toBe(false);
    expect(feedbackRequestSchema.safeParse({ rating: 6 }).success).toBe(false);
  });
});

describe('a payment connection on screen', () => {
  it('has no field for the key or the secret', () => {
    const keys = Object.keys(paymentConnectionSchema.shape);
    expect(keys).toContain('keyHint');
    expect(keys.some((key) => /secret|token|password|^key$/i.test(key))).toBe(false);
  });
});
