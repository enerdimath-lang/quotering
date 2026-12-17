import { describe, expect, it } from 'vitest';
import {
  computeEstimate,
  defaultPricingRules,
  pricingRulesSchema,
  quantitySchema,
  quoteTotals,
  zoneFor,
  type EngineInput,
  type EngineLine,
  type PricingRules,
} from '../src/index';

const rules = (overrides: Record<string, unknown> = {}): PricingRules =>
  pricingRulesSchema.parse(overrides);
const line = (overrides: Partial<EngineLine> = {}): EngineLine => ({
  name: 'Tap repair',
  kind: 'fixed',
  amountCents: 12_000,
  maxAmountCents: null,
  taxable: true,
  quantityHundredths: 100,
  ...overrides,
});
const input = (overrides: Partial<EngineInput> = {}): EngineInput => ({
  rules: defaultPricingRules(),
  lines: [line()],
  laborMinutes: 0,
  materialsCents: 0,
  complexity: 'standard',
  postalCode: null,
  isEmergency: false,
  missingAnswers: [],
  ...overrides,
});
const range = (overrides: Partial<EngineInput> = {}) => {
  const result = computeEstimate(input(overrides));
  if (result.outcome !== 'range') throw new Error(`Expected a range, got ${result.reasons.join()}`);
  return result;
};

describe('rules', () => {
  it('has safe defaults', () => {
    expect(defaultPricingRules()).toEqual({
      laborRateCents: null,
      calloutFeeCents: 0,
      minimumChargeCents: 0,
      complexityPercent: { simple: 100, standard: 100, complex: 125 },
      zones: [],
      unknownZone: 'base',
      emergencyPercent: 0,
      taxRateBps: 0,
      startingAtSpreadPercent: 25,
      approvalThresholdCents: null,
      quoteValidDays: 30,
      followUpAfterDays: 3,
    });
  });

  it('stores postal code starts without spaces and in upper case', () => {
    const parsed = rules({
      zones: [{ name: 'Centre', prefixes: [' sw1a ', 'ec 1'], adjustmentPercent: 10 }],
    });
    expect(parsed.zones[0]?.prefixes).toEqual(['SW1A', 'EC1']);
  });

  it('refuses impossible rules', () => {
    const bad = (value: unknown) => pricingRulesSchema.safeParse(value).success;
    expect(bad({ minimumChargeCents: -1 })).toBe(false);
    expect(bad({ taxRateBps: 3001 })).toBe(false);
    expect(bad({ complexityPercent: { simple: 100, standard: 100, complex: 401 } })).toBe(false);
    expect(bad({ complexityPercent: { simple: 49, standard: 100, complex: 100 } })).toBe(false);
    expect(bad({ emergencyPercent: -5 })).toBe(false);
    expect(bad({ laborRateCents: 10.5 })).toBe(false);
    expect(bad({ zones: [{ name: 'A', prefixes: ['10-1'], adjustmentPercent: 0 }] })).toBe(false);
    expect(bad({ zones: [{ name: 'A', prefixes: [], adjustmentPercent: 0 }] })).toBe(false);
    expect(bad({ zones: [{ name: 'A', prefixes: ['10'], adjustmentPercent: 201 }] })).toBe(false);
    // One postal code start cannot be in two zones.
    expect(
      bad({
        zones: [
          { name: 'A', prefixes: ['100'], adjustmentPercent: 0 },
          { name: 'B', prefixes: ['100'], adjustmentPercent: 5 },
        ],
      }),
    ).toBe(false);
  });

  it('accepts quantities with at most two decimals', () => {
    expect(quantitySchema.safeParse(1.25).success).toBe(true);
    expect(quantitySchema.safeParse(0.07).success).toBe(true);
    expect(quantitySchema.safeParse(1.234).success).toBe(false);
    expect(quantitySchema.safeParse(-1).success).toBe(false);
  });
});

describe('the calculation', () => {
  it('gives the same answer for the same inputs, every time', () => {
    const fixed = input({
      rules: rules({ laborRateCents: 9000, taxRateBps: 825, minimumChargeCents: 5000 }),
      laborMinutes: 95,
      postalCode: '10001',
    });
    const first = computeEstimate(fixed);
    for (let run = 0; run < 25; run += 1) expect(computeEstimate(fixed)).toEqual(first);
    expect(JSON.stringify(computeEstimate(structuredClone(fixed)))).toBe(JSON.stringify(first));
  });

  it('prices a fixed item at its amount, with no range', () => {
    const result = range();
    expect(result).toMatchObject({
      lowCents: 12_000,
      highCents: 12_000,
      taxLowCents: 0,
      totalLowCents: 12_000,
      totalHighCents: 12_000,
      minimumApplied: false,
      zone: null,
    });
    expect(result.breakdown).toEqual([
      { label: 'Tap repair', lowCents: 12_000, highCents: 12_000 },
    ]);
  });

  it('applies difficulty, zone, emergency and tax in order, rounding to whole cents', () => {
    const result = range({
      rules: rules({
        laborRateCents: 9000,
        calloutFeeCents: 5000,
        minimumChargeCents: 15_000,
        complexityPercent: { simple: 100, standard: 100, complex: 150 },
        zones: [{ name: 'City', prefixes: ['100'], adjustmentPercent: 10 }],
        emergencyPercent: 50,
        taxRateBps: 825,
      }),
      lines: [line({ kind: 'starting_at', amountCents: 10_000, quantityHundredths: 200 })],
      laborMinutes: 90,
      materialsCents: 4000,
      complexity: 'complex',
      postalCode: '10001',
      isEmergency: true,
    });
    // Item: 20,000 to 25,000, then x1.5, x1.1, x1.5. Labour: 13,500, same factors, 33,412.5
    // rounds to 33,413. Call-out: 5,000 x1.1 x1.5. Materials are passed through.
    expect(result.breakdown).toEqual([
      { label: 'Tap repair', lowCents: 49_500, highCents: 61_875 },
      { label: 'Labour', lowCents: 33_413, highCents: 33_413 },
      { label: 'Call-out fee', lowCents: 8250, highCents: 8250 },
      { label: 'Materials', lowCents: 4000, highCents: 4000 },
    ]);
    expect(result).toMatchObject({
      zone: 'City',
      lowCents: 95_163,
      highCents: 107_538,
      taxLowCents: 7851,
      taxHighCents: 8872,
      totalLowCents: 103_014,
      totalHighCents: 116_410,
      minimumApplied: false,
    });
  });

  it('lifts a small job to the minimum charge, and taxes the difference', () => {
    const small = range({
      rules: rules({ minimumChargeCents: 15_000, taxRateBps: 1000 }),
      lines: [line({ amountCents: 5000 })],
    });
    expect(small).toMatchObject({
      lowCents: 15_000,
      highCents: 15_000,
      taxLowCents: 1500,
      totalLowCents: 16_500,
      minimumApplied: true,
    });
    expect(small.breakdown.at(-1)).toEqual({
      label: 'Up to the minimum charge',
      lowCents: 10_000,
      highCents: 10_000,
    });

    // A range that straddles the minimum is lifted at the bottom only.
    const straddling = range({
      rules: rules({ minimumChargeCents: 15_000 }),
      lines: [line({ kind: 'range', amountCents: 10_000, maxAmountCents: 20_000 })],
    });
    expect(straddling).toMatchObject({ lowCents: 15_000, highCents: 20_000, minimumApplied: true });

    // Exactly at the minimum is not "lifted".
    const exact = range({ rules: rules({ minimumChargeCents: 12_000 }) });
    expect(exact).toMatchObject({ lowCents: 12_000, minimumApplied: false });
  });

  it('treats a zero quantity as nothing, unless a minimum charge applies', () => {
    const nothing = computeEstimate(input({ lines: [line({ quantityHundredths: 0 })] }));
    expect(nothing).toEqual({
      outcome: 'needs_inspection',
      reasons: ['nothing_priced'],
      zone: null,
    });
    expect(computeEstimate(input({ lines: [] }))).toMatchObject({ reasons: ['nothing_priced'] });

    const minimum = range({
      rules: rules({ minimumChargeCents: 8000 }),
      lines: [line({ quantityHundredths: 0 })],
    });
    expect(minimum).toMatchObject({ lowCents: 8000, highCents: 8000, minimumApplied: true });
  });

  it('handles the largest difficulty factor', () => {
    const result = range({
      rules: rules({ complexityPercent: { simple: 50, standard: 100, complex: 400 } }),
      lines: [line({ amountCents: 10_000 })],
      complexity: 'complex',
    });
    expect(result.lowCents).toBe(40_000);
    expect(range({ complexity: 'simple', lines: [line({ amountCents: 10_001 })] }).lowCents).toBe(
      10_001,
    );
  });

  it('uses the zone with the longest matching start of the postal code', () => {
    const zoned = rules({
      zones: [
        { name: 'Wide', prefixes: ['10'], adjustmentPercent: 10 },
        { name: 'Narrow', prefixes: ['100'], adjustmentPercent: -20 },
      ],
    });
    expect(zoneFor(zoned, '10001')?.name).toBe('Narrow');
    expect(zoneFor(zoned, '10 5 01')?.name).toBe('Wide');
    expect(zoneFor(zoned, '20001')).toBeNull();
    expect(zoneFor(zoned, null)).toBeNull();
    expect(range({ rules: zoned, postalCode: '10001' })).toMatchObject({
      zone: 'Narrow',
      lowCents: 9600,
    });
  });

  it('asks for an inspection for an unknown zone only when the business chose that', () => {
    const zones = [{ name: 'City', prefixes: ['100'], adjustmentPercent: 10 }];
    expect(range({ rules: rules({ zones }), postalCode: '99999' })).toMatchObject({
      zone: null,
      lowCents: 12_000,
    });
    const strict = rules({ zones, unknownZone: 'needs_inspection' });
    for (const postalCode of ['99999', null]) {
      expect(computeEstimate(input({ rules: strict, postalCode }))).toEqual({
        outcome: 'needs_inspection',
        reasons: ['unknown_zone'],
        zone: null,
      });
    }
    // With no zones at all there is nothing to be outside of.
    expect(range({ rules: rules({ unknownZone: 'needs_inspection' }) }).lowCents).toBe(12_000);
  });

  it('asks for an inspection when an answer is missing or an item has no price, with every reason', () => {
    expect(computeEstimate(input({ missingAnswers: ['Is water leaking right now?'] }))).toEqual({
      outcome: 'needs_inspection',
      reasons: ['missing_answers'],
      zone: null,
    });
    const both = computeEstimate(
      input({
        lines: [line(), line({ kind: 'quote_required', amountCents: null })],
        missingAnswers: ['How old is the boiler?'],
      }),
    );
    expect(both).toMatchObject({
      outcome: 'needs_inspection',
      reasons: ['quote_required_item', 'missing_answers'],
    });
    expect(both).not.toHaveProperty('lowCents');
  });

  it('prices by the hour and by the unit with part quantities, and leaves untaxed items untaxed', () => {
    const result = range({
      rules: rules({ taxRateBps: 2000 }),
      lines: [
        line({ name: 'Hours', kind: 'hourly', amountCents: 8000, quantityHundredths: 150 }),
        line({ name: 'Tiles', kind: 'per_unit', amountCents: 333, quantityHundredths: 33 }),
        line({ name: 'Permit', amountCents: 5000, taxable: false }),
      ],
    });
    expect(result.breakdown.map((item) => item.lowCents)).toEqual([12_000, 110, 5000]);
    expect(result).toMatchObject({ lowCents: 17_110, taxLowCents: 2422, totalLowCents: 19_532 });
  });

  it('does not charge labour without a rate', () => {
    expect(range({ laborMinutes: 600 }).lowCents).toBe(12_000);
  });
});

describe('quote totals', () => {
  it('adds lines exactly and taxes only taxable ones', () => {
    const totals = quoteTotals(
      [
        { description: 'Pipe', quantity: 2.5, unitAmountCents: 1999, taxable: true },
        { description: 'Permit', quantity: 1, unitAmountCents: 5000, taxable: false },
      ],
      825,
    );
    expect(totals.lines.map((item) => item.totalCents)).toEqual([4998, 5000]);
    expect(totals).toMatchObject({ subtotalCents: 9998, taxCents: 412, totalCents: 10_410 });
  });
});
