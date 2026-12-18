import { describe, expect, it } from 'vitest';
import {
  assistantMetric,
  bookingMetric,
  buildSummaryMetrics,
  csvCell,
  exportQuerySchema,
  lostReasonBreakdown,
  missedCallMetric,
  moneyFigures,
  NO_REASON,
  percentile,
  qualificationMetric,
  quoteMetric,
  ratio,
  reportPeriodSchema,
  reportSummarySchema,
  responseTimeMetric,
  sourceBreakdown,
  technicianBreakdown,
  toCsv,
  visitMetric,
  type CallFact,
  type LeadFact,
  type QuoteFact,
  type VisitFact,
} from '../src/analytics';

const DAY = 24 * 60 * 60 * 1000;
const START = Date.UTC(2026, 10, 1);
const period = { start: START, end: START + 30 * DAY };
const NOW = START + 40 * DAY;

const call = (overrides: Partial<CallFact> = {}): CallFact => ({
  status: 'missed',
  replySent: false,
  customerResponded: false,
  booked: false,
  ...overrides,
});
const lead = (overrides: Partial<LeadFact> = {}): LeadFact => ({
  status: 'new',
  source: 'web_form',
  firstResponseSeconds: null,
  hasVisit: false,
  lostReason: null,
  campaign: null,
  ...overrides,
});
const quote = (overrides: Partial<QuoteFact> = {}): QuoteFact => ({
  status: 'sent',
  totalCents: 10_000,
  sentAt: START + DAY,
  validUntil: NOW + DAY,
  decidedAt: null,
  completedAt: null,
  ...overrides,
});
const visit = (overrides: Partial<VisitFact> = {}): VisitFact => ({
  technicianId: 't1',
  technicianName: 'Tessa',
  status: 'completed',
  ...overrides,
});

describe('arithmetic', () => {
  it('has no rate when there is nothing to divide by', () => {
    expect(ratio(0, 0)).toBeNull();
    expect(ratio(3, 0)).toBeNull();
    expect(ratio(0, 4)).toBe(0);
    expect(ratio(1, 3)).toBe(0.3333);
    expect(ratio(4, 4)).toBe(1);
  });

  it('takes percentiles by nearest rank', () => {
    expect(percentile([], 50)).toBeNull();
    expect(percentile([7], 50)).toBe(7);
    expect(percentile([40, 10, 30, 20], 50)).toBe(20);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 90)).toBe(9);
    expect(percentile([5, 1, 3], 100)).toBe(5);
  });
});

describe('the period', () => {
  it('needs real dates in order, at most 366 days', () => {
    expect(reportPeriodSchema.safeParse({ from: '2026-11-01', to: '2026-11-30' }).success).toBe(
      true,
    );
    expect(reportPeriodSchema.safeParse({ from: '2026-11-01', to: '2026-11-01' }).success).toBe(
      true,
    );
    expect(reportPeriodSchema.safeParse({ from: '2026-11-02', to: '2026-11-01' }).success).toBe(
      false,
    );
    expect(reportPeriodSchema.safeParse({ from: '2026-02-30', to: '2026-03-01' }).success).toBe(
      false,
    );
    expect(reportPeriodSchema.safeParse({ from: '2026-01-01', to: '2027-01-01' }).success).toBe(
      true,
    );
    expect(reportPeriodSchema.safeParse({ from: '2026-01-01', to: '2027-01-02' }).success).toBe(
      false,
    );
    expect(
      exportQuerySchema.safeParse({ dataset: 'passwords', from: '2026-11-01', to: '2026-11-02' })
        .success,
    ).toBe(false);
    expect(
      exportQuerySchema.safeParse({ dataset: 'leads', from: '2026-11-03', to: '2026-11-02' })
        .success,
    ).toBe(false);
  });
});

describe('missed-call recovery', () => {
  it('counts a missed call as recovered when the caller answered or a visit was booked', () => {
    const metric = missedCallMetric([
      call({ status: 'answered' }),
      call({ replySent: true }),
      call({ replySent: true, customerResponded: true }),
      call({ booked: true }),
      call({ customerResponded: true, booked: true }),
      call({ status: 'failed' }),
    ]);
    expect(metric).toEqual({
      calls: 6,
      answered: 1,
      // The failed forward counts as missed: nobody answered and the caller is texted back.
      missed: 5,
      replied: 2,
      recovered: 3,
      booked: 2,
      recoveryRate: 0.6,
    });
  });

  it('gives no rate without missed calls', () => {
    expect(missedCallMetric([]).recoveryRate).toBeNull();
    expect(missedCallMetric([call({ status: 'answered' })]).recoveryRate).toBeNull();
  });
});

describe('first response time', () => {
  it('takes the median and the ninth decile over leads that got a reply', () => {
    const metric = responseTimeMetric([
      lead({ firstResponseSeconds: 30 }),
      lead({ firstResponseSeconds: 600 }),
      lead({ firstResponseSeconds: 90 }),
      lead(),
    ]);
    expect(metric).toEqual({ leads: 4, answered: 3, medianSeconds: 90, p90Seconds: 600 });
  });

  it('has no time when nobody was answered', () => {
    expect(responseTimeMetric([lead(), lead()])).toEqual({
      leads: 2,
      answered: 0,
      medianSeconds: null,
      p90Seconds: null,
    });
  });
});

describe('lead conversion', () => {
  const leads = [
    lead({ status: 'new' }),
    lead({ status: 'contacted' }),
    lead({ status: 'qualified' }),
    lead({ status: 'booked', hasVisit: true }),
    lead({ status: 'won', hasVisit: true }),
    lead({ status: 'lost', lostReason: 'Too expensive' }),
    lead({ status: 'lost', lostReason: ' too expensive ' }),
    lead({ status: 'lost' }),
  ];

  it('counts qualified, booked and won as qualified', () => {
    expect(qualificationMetric(leads)).toEqual({ leads: 8, count: 3, rate: 0.375 });
    expect(qualificationMetric([])).toEqual({ leads: 0, count: 0, rate: null });
  });

  it('counts a lead as booked when it has a visit', () => {
    expect(bookingMetric(leads)).toEqual({ leads: 8, count: 2, rate: 0.25 });
    expect(bookingMetric([]).rate).toBeNull();
  });

  it('groups lost leads by reason, whatever the spelling', () => {
    expect(lostReasonBreakdown(leads)).toEqual([
      { reason: 'Too expensive', count: 2 },
      { reason: NO_REASON, count: 1 },
    ]);
    expect(lostReasonBreakdown([lead()])).toEqual([]);
  });

  it('lists sources by size and leaves out sources with no leads', () => {
    expect(
      sourceBreakdown([
        lead({ source: 'phone', hasVisit: true }),
        lead({ source: 'phone' }),
        lead({ source: 'chat' }),
      ]),
    ).toEqual([
      { source: 'phone', leads: 2, booked: 1 },
      { source: 'chat', leads: 1, booked: 0 },
    ]);
  });
});

describe('quotes', () => {
  it('follows what became of the quotes that were sent', () => {
    const metric = quoteMetric(
      [
        quote(),
        quote({ validUntil: NOW - 1 }),
        quote({ status: 'accepted', decidedAt: START + 2 * DAY }),
        quote({ status: 'rejected', decidedAt: START + 2 * DAY }),
      ],
      NOW,
    );
    expect(metric).toEqual({
      sent: 4,
      accepted: 1,
      declined: 1,
      expired: 1,
      waiting: 1,
      acceptanceRate: 0.25,
    });
    expect(quoteMetric([], NOW).acceptanceRate).toBeNull();
  });
});

describe('money', () => {
  const quotes = [
    quote({ totalCents: 10_000 }),
    quote({ totalCents: 5_000, validUntil: NOW - 1 }),
    quote({ totalCents: 20_000, status: 'accepted', decidedAt: START + 3 * DAY }),
    quote({
      totalCents: 40_000,
      status: 'accepted',
      sentAt: START - 5 * DAY,
      decidedAt: START - DAY,
      completedAt: START + 4 * DAY,
    }),
    quote({ totalCents: 80_000, status: 'rejected', decidedAt: START + 3 * DAY }),
  ];

  it('keeps four separate figures', () => {
    const figures = moneyFigures(quotes, null, period, NOW);
    expect(figures.pipeline).toEqual({ cents: 10_000, count: 1 });
    expect(figures.booked).toEqual({ cents: 20_000, count: 1 });
    expect(figures.completed).toEqual({ cents: 40_000, count: 1 });
  });

  it('does not know what was paid until a payment provider says so', () => {
    expect(moneyFigures(quotes, null, period, NOW).paid).toEqual({ cents: null, count: 0 });
    expect(moneyFigures(quotes, [], period, NOW).paid).toEqual({ cents: 0, count: 0 });
    expect(
      moneyFigures(quotes, [{ amountCents: 1_500 }, { amountCents: 2_500 }], period, NOW).paid,
    ).toEqual({ cents: 4_000, count: 2 });
  });

  it('has no total, and the contract refuses one', () => {
    const figures = moneyFigures(quotes, null, period, NOW);
    expect(Object.keys(figures).sort()).toEqual(['booked', 'completed', 'paid', 'pipeline']);
    const money = reportSummarySchema.shape.money;
    expect(money.safeParse(figures).success).toBe(true);
    expect(money.safeParse({ ...figures, total: { cents: 70_000, count: 3 } }).success).toBe(false);
    expect(
      money.safeParse({ ...figures, pipeline: { ...figures.pipeline, totalCents: 1 } }).success,
    ).toBe(false);
  });
});

describe('visits', () => {
  const visits = [
    visit(),
    visit(),
    visit({ status: 'no_show' }),
    visit({ status: 'cancelled' }),
    visit({ status: 'scheduled' }),
    visit({ technicianId: 't2', technicianName: 'Theo', status: 'no_show' }),
    visit({ technicianId: null, technicianName: null, status: 'pending_approval' }),
  ];

  it('works out the no-show rate over visits that were due', () => {
    expect(visitMetric(visits)).toEqual({
      visits: 7,
      completed: 2,
      noShows: 2,
      cancelled: 1,
      noShowRate: 0.5,
    });
    expect(visitMetric([visit({ status: 'scheduled' })]).noShowRate).toBeNull();
  });

  it('lists each technician, leaving out visits nobody is assigned to', () => {
    expect(technicianBreakdown(visits)).toEqual([
      {
        technicianId: 't1',
        name: 'Tessa',
        scheduled: 1,
        completed: 2,
        noShows: 1,
        cancelled: 1,
        noShowRate: 0.3333,
      },
      {
        technicianId: 't2',
        name: 'Theo',
        scheduled: 0,
        completed: 0,
        noShows: 1,
        cancelled: 0,
        noShowRate: 1,
      },
    ]);
  });
});

describe('the assistant', () => {
  it('counts turns by how they ended', () => {
    expect(
      assistantMetric(
        [
          { status: 'applied', durationMs: 900 },
          { status: 'applied', durationMs: 1100 },
          { status: 'applied', durationMs: null },
          { status: 'safety_stop', durationMs: 2 },
          { status: 'invalid_output', durationMs: 3000 },
          { status: 'provider_error', durationMs: null },
          { status: 'discarded', durationMs: 1000 },
        ],
        { qualified: 2, handedOver: 1 },
      ),
    ).toEqual({
      turns: 7,
      applied: 3,
      safetyStops: 1,
      invalid: 1,
      errors: 1,
      discarded: 1,
      appliedRate: 0.4286,
      medianDurationMs: 1000,
      qualified: 2,
      handedOver: 1,
    });
    expect(assistantMetric([], { qualified: 0, handedOver: 0 }).appliedRate).toBeNull();
  });
});

describe('the summary', () => {
  const empty = {
    calls: [],
    leads: [],
    quotesSent: [],
    quotesTouched: [],
    payments: null,
    visits: [],
    assistantRuns: [],
    assistantOutcomes: { qualified: 0, handedOver: 0 },
  };

  it('says so when nothing happened, and shows no rate at all', () => {
    const summary = buildSummaryMetrics(empty, period, NOW);
    expect(summary.hasData).toBe(false);
    expect(summary.missedCalls.recoveryRate).toBeNull();
    expect(summary.qualification.rate).toBeNull();
    expect(summary.booking.rate).toBeNull();
    expect(summary.quotes.acceptanceRate).toBeNull();
    expect(summary.responseTime.medianSeconds).toBeNull();
    expect(summary.visits.noShowRate).toBeNull();
    expect(summary.assistant.appliedRate).toBeNull();
  });

  it('has data as soon as one thing happened', () => {
    expect(buildSummaryMetrics({ ...empty, calls: [call()] }, period, NOW).hasData).toBe(true);
    expect(buildSummaryMetrics({ ...empty, visits: [visit()] }, period, NOW).hasData).toBe(true);
  });
});

describe('CSV', () => {
  it('stops a spreadsheet from running text as a formula', () => {
    expect(csvCell('=HYPERLINK("http://evil.test","x")')).toBe(
      '"\'=HYPERLINK(""http://evil.test"",""x"")"',
    );
    expect(csvCell('+1 555 0100')).toBe("'+1 555 0100");
    expect(csvCell('-2+3')).toBe("'-2+3");
    expect(csvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(csvCell('\t=1')).toBe("'\t=1");
    expect(csvCell('\r=1')).toBe('"\'\r=1"');
  });

  it('leaves ordinary values alone and quotes what needs quoting', () => {
    expect(csvCell('Casey Customer')).toBe('Casey Customer');
    expect(csvCell('Smith, Jo')).toBe('"Smith, Jo"');
    expect(csvCell('She said "hi"')).toBe('"She said ""hi"""');
    expect(csvCell('two\nlines')).toBe('"two\nlines"');
    expect(csvCell(null)).toBe('');
    expect(csvCell(12)).toBe('12');
    expect(csvCell(-5)).toBe('-5');
    expect(csvCell(Number.NaN)).toBe('');
    expect(csvCell(true)).toBe('yes');
    expect(csvCell(false)).toBe('no');
  });

  it('writes a header and rows', () => {
    expect(
      toCsv(
        ['Name', 'Count'],
        [
          ['a', 1],
          ['=b', null],
        ],
      ),
    ).toBe("Name,Count\r\na,1\r\n'=b,\r\n");
  });
});
