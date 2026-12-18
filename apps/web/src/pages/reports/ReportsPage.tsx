import {
  EXPORT_DATASET_LABELS,
  EXPORT_DATASETS,
  LEAD_SOURCE_LABELS,
  MONEY_FIGURE_LABELS,
  reportSummarySchema,
  type ReportSummary,
} from '@quotering/shared';
import {
  Alert,
  Button,
  Card,
  EmptyState,
  ErrorState,
  LoadingState,
  PageHeader,
  SelectField,
  Table,
} from '@quotering/ui';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { apiRequest } from '../../lib/api';
import { formatMoney } from '../../lib/money';
import { can, hasFeature, NoAccess } from '../../lib/session';
import { useTenantApi } from '../../lib/tenantApi';

const PERIODS = [
  { value: '7', label: 'Last 7 days' },
  { value: '30', label: 'Last 30 days' },
  { value: '90', label: 'Last 90 days' },
  { value: '365', label: 'Last 12 months' },
];

const localDate = (instant: Date): string =>
  `${instant.getFullYear()}-${String(instant.getMonth() + 1).padStart(2, '0')}-${String(
    instant.getDate(),
  ).padStart(2, '0')}`;

/** The last `days` days, today included, as calendar dates. */
export function periodEnding(today: Date, days: number): { from: string; to: string } {
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (days - 1));
  return { from: localDate(start), to: localDate(today) };
}

const NO_DATA = 'No data yet';

/** A share as a percentage. A share that could not be worked out is said to be missing. */
export function formatRate(rate: number | null): string {
  if (rate === null) return NO_DATA;
  return `${(rate * 100).toFixed(1).replace(/\.0$/, '')}%`;
}

export function formatDuration(seconds: number | null): string {
  if (seconds === null) return NO_DATA;
  if (seconds < 60) return `${Math.round(seconds)} seconds`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} minutes`;
  return `${(seconds / 3600).toFixed(1).replace(/\.0$/, '')} hours`;
}

function Facts({ rows }: { rows: Array<[string, string | number]> }) {
  return (
    <dl className="qr-facts">
      {rows.map(([term, value]) => (
        <div key={term} style={{ display: 'contents' }}>
          <dt>{term}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function Money({ summary }: { summary: ReportSummary }) {
  return (
    <Card title="Money">
      <div className="qr-stack">
        <p className="qr-muted">
          Four separate figures. A quote can appear in more than one of them, so they are never
          added together.
        </p>
        <div className="qr-grid-2">
          {(['pipeline', 'booked', 'completed', 'paid'] as const).map((key) => {
            const figure = summary.money[key];
            const label = MONEY_FIGURE_LABELS[key];
            return (
              <section key={key} aria-label={label.title}>
                <h3 className="qr-card__title">{label.title}</h3>
                <p>
                  {figure.cents === null
                    ? 'Not known yet'
                    : figure.count === 0
                      ? 'None in this period'
                      : `${formatMoney(figure.cents, summary.currency)} from ${figure.count} ${
                          figure.count === 1 ? 'quote' : 'quotes'
                        }`}
                </p>
                <p className="qr-muted">
                  {figure.cents === null
                    ? 'No payment provider reports to QuoteRing yet, so this is unknown, not zero.'
                    : label.meaning}
                </p>
              </section>
            );
          })}
        </div>
      </div>
    </Card>
  );
}

function Summary({ summary }: { summary: ReportSummary }) {
  const { missedCalls, responseTime, qualification, booking, quotes, visits, assistant } = summary;
  return (
    <>
      <div className="qr-grid-2">
        <Card title="Calls">
          {missedCalls.calls === 0 ? (
            <p className="qr-muted">No calls in this period.</p>
          ) : (
            <Facts
              rows={[
                ['Calls', missedCalls.calls],
                ['Answered', missedCalls.answered],
                ['Missed', missedCalls.missed],
                ['Missed calls texted back', missedCalls.replied],
                ['Missed calls recovered', missedCalls.recovered],
                ['Recovery rate', formatRate(missedCalls.recoveryRate)],
                ['Ended in a visit', missedCalls.booked],
              ]}
            />
          )}
        </Card>
        <Card title="Leads">
          {qualification.leads === 0 ? (
            <p className="qr-muted">No new leads in this period.</p>
          ) : (
            <Facts
              rows={[
                ['New leads', qualification.leads],
                ['Qualified or further', qualification.count],
                ['Qualification rate', formatRate(qualification.rate)],
                ['With a visit', booking.count],
                ['Booking rate', formatRate(booking.rate)],
                ['Got a reply', `${responseTime.answered} of ${responseTime.leads}`],
                ['Typical time to first reply', formatDuration(responseTime.medianSeconds)],
                ['Nine in ten within', formatDuration(responseTime.p90Seconds)],
              ]}
            />
          )}
        </Card>
        <Card title="Quotes">
          {quotes.sent === 0 ? (
            <p className="qr-muted">No quotes were sent in this period.</p>
          ) : (
            <Facts
              rows={[
                ['Sent', quotes.sent],
                ['Accepted', quotes.accepted],
                ['Acceptance rate', formatRate(quotes.acceptanceRate)],
                ['Declined', quotes.declined],
                ['Expired without an answer', quotes.expired],
                ['Still waiting', quotes.waiting],
              ]}
            />
          )}
        </Card>
        <Card title="Visits">
          {visits.visits === 0 ? (
            <p className="qr-muted">No visits in this period.</p>
          ) : (
            <Facts
              rows={[
                ['Visits', visits.visits],
                ['Completed', visits.completed],
                ['Nobody home', visits.noShows],
                ['No-show rate', formatRate(visits.noShowRate)],
                ['Cancelled', visits.cancelled],
              ]}
            />
          )}
        </Card>
      </div>

      <Money summary={summary} />

      {summary.sources.length > 0 ? (
        <Table caption="Where leads came from" columns={['Source', 'Leads', 'With a visit']}>
          {summary.sources.map((row) => (
            <tr key={row.source}>
              <td>{LEAD_SOURCE_LABELS[row.source]}</td>
              <td>{row.leads}</td>
              <td>{row.booked}</td>
            </tr>
          ))}
        </Table>
      ) : null}

      {summary.campaigns.length > 0 ? (
        <Table
          caption="Campaigns and tracked numbers"
          columns={['Campaign or number', 'Leads', 'With a visit']}
        >
          {summary.campaigns.map((row) => (
            <tr key={row.campaign}>
              <td>{row.campaign}</td>
              <td>{row.leads}</td>
              <td>{row.booked}</td>
            </tr>
          ))}
        </Table>
      ) : null}

      {summary.lostReasons.length > 0 ? (
        <Table caption="Why leads were lost" columns={['Reason', 'Leads']}>
          {summary.lostReasons.map((row) => (
            <tr key={row.reason}>
              <td>{row.reason}</td>
              <td>{row.count}</td>
            </tr>
          ))}
        </Table>
      ) : null}

      {summary.technicians.length > 0 ? (
        <Table
          caption="Visits by technician"
          columns={[
            'Technician',
            'Completed',
            'Nobody home',
            'No-show rate',
            'Cancelled',
            'To come',
          ]}
        >
          {summary.technicians.map((row) => (
            <tr key={row.technicianId}>
              <td>{row.name}</td>
              <td>{row.completed}</td>
              <td>{row.noShows}</td>
              <td>{formatRate(row.noShowRate)}</td>
              <td>{row.cancelled}</td>
              <td>{row.scheduled}</td>
            </tr>
          ))}
        </Table>
      ) : null}

      {assistant.turns > 0 ? (
        <Card title="Assistant">
          <Facts
            rows={[
              ['Customer messages read', assistant.turns],
              ['Acted on', assistant.applied],
              ['Share acted on', formatRate(assistant.appliedRate)],
              ['Safety stops', assistant.safetyStops],
              ['Readings that could not be used', assistant.invalid],
              ['Provider errors', assistant.errors],
              ['Dropped because a person took over', assistant.discarded],
              ['Conversations qualified', assistant.qualified],
              ['Handed to a person', assistant.handedOver],
            ]}
          />
        </Card>
      ) : null}
    </>
  );
}

/** The dashboard: what happened in a period, with every figure defined in docs/METRICS.md. */
export function ReportsPage() {
  const { membership, base, key } = useTenantApi();
  const allowed = can(membership, 'reports:read');
  const [days, setDays] = useState('30');
  const [period] = useState(() => ({ today: new Date() }));
  const { from, to } = periodEnding(period.today, Number(days));
  const query = `from=${from}&to=${to}`;
  const summary = useQuery({
    queryKey: key('reports', from, to),
    enabled: allowed,
    queryFn: ({ signal }) =>
      apiRequest(`${base}/reports/summary?${query}`, { schema: reportSummarySchema, signal }),
  });
  if (!allowed) return <NoAccess />;

  return (
    <div className="qr-stack">
      <PageHeader
        title="Reports"
        description="What happened in the chosen period. Test leads and calls are left out."
      />
      <SelectField
        label="Period"
        value={days}
        onChange={(event) => setDays(event.target.value)}
        options={PERIODS}
      />
      {summary.isPending ? (
        <LoadingState label="Loading the report" />
      ) : summary.isError ? (
        <ErrorState
          title="The report could not be loaded"
          action={<Button onClick={() => void summary.refetch()}>Try again</Button>}
        />
      ) : !summary.data.hasData ? (
        <EmptyState
          title="Nothing to report yet"
          description="No calls, leads, quotes or visits were recorded in this period. Figures appear here as soon as there is something to count."
        />
      ) : (
        <Summary summary={summary.data} />
      )}

      {can(membership, 'reports:export') && hasFeature(membership, 'reports_export') ? (
        <Card title="Take the data with you">
          <div className="qr-stack">
            <p className="qr-muted">
              Files cover the period chosen above and contain customer names. Each download is
              written to the activity log.
            </p>
            <ul>
              {EXPORT_DATASETS.map((dataset) => (
                <li key={dataset}>
                  <a
                    className="qr-link"
                    href={`${base}/reports/export?dataset=${dataset}&${query}`}
                    download
                  >
                    {EXPORT_DATASET_LABELS[dataset]} as a spreadsheet file (CSV)
                  </a>
                </li>
              ))}
              <li>
                <a className="qr-link" href={`${base}/reports/summary.pdf?${query}`} download>
                  This summary as a PDF
                </a>
              </li>
            </ul>
          </div>
        </Card>
      ) : (
        <Alert tone="info">
          {can(membership, 'reports:export')
            ? 'Downloads are not part of this business’s plan.'
            : 'Your role can read reports but cannot download them.'}
        </Alert>
      )}
    </div>
  );
}
