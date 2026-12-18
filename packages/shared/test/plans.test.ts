import { describe, expect, it } from 'vitest';
import {
  entitledFeatures,
  FEATURES,
  monthStart,
  PLAN_DEFINITIONS,
  setPlanRequestSchema,
} from '../src/index';

describe('plans', () => {
  it('give each plan its features, changed by overrides', () => {
    expect(entitledFeatures('trial', {})).toEqual([...FEATURES]);
    expect(entitledFeatures('starter', {})).toEqual(['assistant', 'reports_export']);
    expect(entitledFeatures('starter', { campaigns: true, assistant: false })).toEqual([
      'campaigns',
      'reports_export',
    ]);
    expect(entitledFeatures('pro', { payments: false })).not.toContain('payments');
  });

  it('limit people and messages, and Pro has no message limit', () => {
    expect(PLAN_DEFINITIONS.starter.limits).toEqual({ members: 5, messagesPerMonth: 1000 });
    expect(PLAN_DEFINITIONS.pro.limits.messagesPerMonth).toBeNull();
  });

  it('count messages from the first of the month, UTC', () => {
    expect(monthStart(new Date('2027-03-08T15:00:00Z')).toISOString()).toBe(
      '2027-03-01T00:00:00.000Z',
    );
    expect(monthStart(new Date('2027-03-31T23:59:59Z')).toISOString()).toBe(
      '2027-03-01T00:00:00.000Z',
    );
  });

  it('accept only known plans and features', () => {
    expect(setPlanRequestSchema.safeParse({ plan: 'pro' }).success).toBe(true);
    expect(setPlanRequestSchema.safeParse({ plan: 'enterprise' }).success).toBe(false);
    expect(
      setPlanRequestSchema.safeParse({ plan: 'pro', overrides: { teleport: true } }).success,
    ).toBe(false);
  });
});
