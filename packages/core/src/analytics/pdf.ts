import {
  LEAD_SOURCE_LABELS,
  MONEY_FIGURE_LABELS,
  type MoneyFigure,
  type ReportSummary,
} from '@quotering/shared';

/**
 * A very small PDF writer: left-aligned text in the built-in Helvetica faces, nothing else. It
 * exists so a summary can be handed over as a file without a rendering library or a browser.
 */

export interface PdfLine {
  text: string;
  style?: 'title' | 'heading' | 'body' | 'note';
}

const PAGE = { width: 595, height: 842, margin: 56 };
const STYLES = {
  title: { font: 'F2', size: 18, lead: 28 },
  heading: { font: 'F2', size: 12, lead: 24 },
  body: { font: 'F1', size: 10, lead: 15 },
  note: { font: 'F1', size: 8, lead: 12 },
} as const;

/** Text as a PDF string in the WinAnsi set. Anything outside it becomes a question mark. */
function pdfString(text: string): string {
  let out = '';
  for (const char of text) {
    const code = char.codePointAt(0) ?? 63;
    if (char === '(' || char === ')' || char === '\\') out += `\\${char}`;
    else if (code >= 32 && code <= 126) out += char;
    else if (code >= 160 && code <= 255) out += `\\${code.toString(8).padStart(3, '0')}`;
    else out += '?';
  }
  return `(${out})`;
}

/** Breaks a long line at spaces. Widths are estimated; Helvetica averages half its size. */
function wrap(text: string, size: number): string[] {
  const limit = Math.floor((PAGE.width - 2 * PAGE.margin) / (size * 0.5));
  const lines: string[] = [];
  let current = '';
  for (const word of text.split(/\s+/)) {
    const next = current === '' ? word : `${current} ${word}`;
    if (next.length > limit && current !== '') {
      lines.push(current);
      current = word;
    } else current = next;
  }
  lines.push(current);
  return lines;
}

/** Lays the lines out on as many A4 pages as they need and returns the file. */
export function textPdf(lines: readonly PdfLine[]): Buffer {
  const pages: string[] = [];
  let content = '';
  let y = PAGE.height - PAGE.margin;
  const flush = () => {
    pages.push(content);
    content = '';
    y = PAGE.height - PAGE.margin;
  };
  for (const line of lines) {
    const style = STYLES[line.style ?? 'body'];
    for (const piece of wrap(line.text, style.size)) {
      if (y - style.lead < PAGE.margin) flush();
      y -= style.lead;
      content += `BT /${style.font} ${style.size} Tf ${PAGE.margin} ${y} Td ${pdfString(piece)} Tj ET\n`;
    }
  }
  flush();

  // Objects: 1 catalogue, 2 page list, 3 and 4 fonts, then a page and its content for each page.
  const objects: string[] = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${pages.length} /Kids [${pages
      .map((_, index) => `${5 + index * 2} 0 R`)
      .join(' ')}] >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>',
  ];
  pages.forEach((stream, index) => {
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE.width} ${PAGE.height}] ` +
        `/Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${6 + index * 2} 0 R >>`,
      `<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}endstream`,
    );
  });

  let file = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, index) => {
    offsets.push(Buffer.byteLength(file, 'latin1'));
    file += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(file, 'latin1');
  file += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) file += `${String(offset).padStart(10, '0')} 00000 n \n`;
  file += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(file, 'latin1');
}

const NO_DATA = 'no data';
const percent = (rate: number | null) =>
  rate === null ? NO_DATA : `${(rate * 100).toFixed(1).replace(/\.0$/, '')}%`;
export function duration(seconds: number | null): string {
  if (seconds === null) return NO_DATA;
  if (seconds < 60) return `${Math.round(seconds)} s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} min`;
  return `${(seconds / 3600).toFixed(1).replace(/\.0$/, '')} h`;
}
const money = (figure: MoneyFigure, currency: string | null) =>
  figure.cents === null
    ? 'not known'
    : `${(figure.cents / 100).toFixed(2)}${currency ? ` ${currency}` : ''} (${figure.count})`;

/** The dashboard for one period as lines of text, in the order the screen shows them. */
export function summaryLines(businessName: string, summary: ReportSummary): PdfLine[] {
  const { missedCalls, responseTime, qualification, booking, quotes, visits, assistant } = summary;
  const lines: PdfLine[] = [
    { text: businessName, style: 'title' },
    {
      text: `Summary for ${summary.period.from} to ${summary.period.to} (${summary.period.timeZone}). Made ${summary.generatedAt.slice(0, 16).replace('T', ' ')} UTC.`,
      style: 'note',
    },
  ];
  if (!summary.hasData) {
    lines.push({ text: 'Nothing was recorded in this period.' });
    return lines;
  }
  lines.push(
    { text: 'Calls', style: 'heading' },
    {
      text: `Calls: ${missedCalls.calls}. Answered: ${missedCalls.answered}. Missed: ${missedCalls.missed}.`,
    },
    {
      text: `Missed calls texted back: ${missedCalls.replied}. Recovered: ${missedCalls.recovered} (${percent(missedCalls.recoveryRate)}). Ended in a visit: ${missedCalls.booked}.`,
    },
    { text: 'Leads', style: 'heading' },
    {
      text: `New leads: ${qualification.leads}. Qualified or further: ${qualification.count} (${percent(qualification.rate)}). With a visit: ${booking.count} (${percent(booking.rate)}).`,
    },
    {
      text: `First reply: median ${duration(responseTime.medianSeconds)}, nine in ten within ${duration(responseTime.p90Seconds)}. Leads that got a reply: ${responseTime.answered} of ${responseTime.leads}.`,
    },
  );
  for (const row of summary.sources) {
    lines.push({
      text: `  ${LEAD_SOURCE_LABELS[row.source]}: ${row.leads} leads, ${row.booked} with a visit`,
    });
  }
  if (summary.lostReasons.length > 0) {
    lines.push({ text: 'Lost leads', style: 'heading' });
    for (const row of summary.lostReasons) lines.push({ text: `  ${row.reason}: ${row.count}` });
  }
  lines.push(
    { text: 'Quotes', style: 'heading' },
    {
      text: `Sent: ${quotes.sent}. Accepted: ${quotes.accepted} (${percent(quotes.acceptanceRate)}). Declined: ${quotes.declined}. Expired: ${quotes.expired}. Waiting: ${quotes.waiting}.`,
    },
    { text: 'Money', style: 'heading' },
    {
      text: 'Four separate figures. A quote can appear in more than one, so they must not be added together.',
      style: 'note',
    },
  );
  for (const key of ['pipeline', 'booked', 'completed', 'paid'] as const) {
    lines.push({
      text: `${MONEY_FIGURE_LABELS[key].title}: ${money(summary.money[key], summary.currency)}`,
    });
  }
  lines.push(
    { text: 'Visits', style: 'heading' },
    {
      text: `Visits: ${visits.visits}. Completed: ${visits.completed}. Nobody home: ${visits.noShows} (${percent(visits.noShowRate)}). Cancelled: ${visits.cancelled}.`,
    },
  );
  for (const row of summary.technicians) {
    lines.push({
      text: `  ${row.name}: ${row.completed} completed, ${row.noShows} nobody home, ${row.cancelled} cancelled, ${row.scheduled} still to come`,
    });
  }
  if (assistant.turns > 0) {
    lines.push(
      { text: 'Assistant', style: 'heading' },
      {
        text: `Messages read: ${assistant.turns}. Acted on: ${assistant.applied} (${percent(assistant.appliedRate)}). Safety stops: ${assistant.safetyStops}. Unusable readings: ${assistant.invalid}. Errors: ${assistant.errors}.`,
      },
      {
        text: `Conversations qualified: ${assistant.qualified}. Handed to a person: ${assistant.handedOver}.`,
      },
    );
  }
  return lines;
}

export const summaryPdf = (businessName: string, summary: ReportSummary): Buffer =>
  textPdf(summaryLines(businessName, summary));
