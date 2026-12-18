import { buildSummaryMetrics, type ReportSummary } from '@quotering/shared';
import { describe, expect, it } from 'vitest';
import { duration, summaryLines, textPdf } from '../src/analytics/pdf';

const summary = (overrides: Partial<ReportSummary> = {}): ReportSummary => ({
  period: { from: '2026-11-01', to: '2026-11-30', timeZone: 'America/Chicago' },
  currency: 'USD',
  generatedAt: '2026-12-01T09:30:00.000Z',
  ...buildSummaryMetrics(
    {
      calls: [{ status: 'missed', replySent: true, customerResponded: true, booked: false }],
      leads: [
        {
          status: 'qualified',
          source: 'phone',
          firstResponseSeconds: 45,
          hasVisit: false,
          lostReason: null,
          campaign: null,
        },
      ],
      quotesSent: [],
      quotesTouched: [],
      payments: null,
      visits: [],
      assistantRuns: [],
      assistantOutcomes: { qualified: 0, handedOver: 0 },
    },
    { start: 0, end: 1 },
    2,
  ),
  ...overrides,
});

describe('the PDF writer', () => {
  it('writes a file whose table of contents points at its objects', () => {
    const file = textPdf([
      { text: 'Title', style: 'title' },
      { text: 'A line with (brackets), a back\\slash and an é.' },
    ]).toString('latin1');
    expect(file.startsWith('%PDF-1.4\n')).toBe(true);
    expect(file.endsWith('%%EOF\n')).toBe(true);

    const start = Number(/startxref\n(\d+)\n%%EOF/.exec(file)?.[1]);
    expect(file.slice(start, start + 4)).toBe('xref');
    const offsets = [...file.slice(start).matchAll(/^(\d{10}) 00000 n $/gm)].map((match) =>
      Number(match[1]),
    );
    expect(offsets).toHaveLength(6);
    offsets.forEach((offset, index) => {
      expect(file.slice(offset, offset + `${index + 1} 0 obj`.length)).toBe(`${index + 1} 0 obj`);
    });
    expect(file).toContain('(A line with \\(brackets\\), a back\\\\slash and an \\351.)');
  });

  it('declares the length of each page as it is', () => {
    const file = textPdf([{ text: 'Hello' }]).toString('latin1');
    const match = /<< \/Length (\d+) >>\nstream\n([\s\S]*?)endstream/.exec(file);
    expect(match?.[2]?.length).toBe(Number(match?.[1]));
  });

  it('replaces what the built-in fonts cannot show, and breaks long text over lines and pages', () => {
    const file = textPdf([
      { text: 'Zoë 日本 😀' },
      ...Array.from({ length: 120 }, (_, index) => ({
        text: `Line ${index} ${'word '.repeat(40)}`,
      })),
    ]).toString('latin1');
    expect(file).toContain('(Zo\\353 ?? ?)');
    expect(Number(/\/Count (\d+)/.exec(file)?.[1])).toBeGreaterThan(1);
    // No line runs past the right margin: about 96 characters fit at this size.
    for (const match of file.matchAll(/\((.*)\) Tj/g)) expect(match[1]?.length).toBeLessThan(110);
  });
});

describe('the summary as text', () => {
  it('says "no data" where a figure could not be worked out, and never adds the money up', () => {
    const lines = summaryLines('Acme Plumbing', summary()).map((line) => line.text);
    expect(lines[0]).toBe('Acme Plumbing');
    expect(lines.join('\n')).toContain('Recovered: 1 (100%)');
    expect(lines.join('\n')).toContain('Accepted: 0 (no data)');
    expect(lines.join('\n')).toContain('Paid: not known');
    expect(lines.join('\n')).toContain('must not be added together');
    expect(lines.join('\n')).not.toMatch(/total/i);
  });

  it('says so when nothing happened', () => {
    const lines = summaryLines('Acme Plumbing', summary({ hasData: false }));
    expect(lines.at(-1)?.text).toBe('Nothing was recorded in this period.');
    expect(lines).toHaveLength(3);
  });

  it('writes durations in the unit that fits', () => {
    expect(duration(null)).toBe('no data');
    expect(duration(45)).toBe('45 s');
    expect(duration(600)).toBe('10 min');
    expect(duration(5400)).toBe('1.5 h');
    expect(duration(7200)).toBe('2 h');
  });
});
