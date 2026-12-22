import {
  addDays,
  APPOINTMENT_STATUS_LABELS,
  APPOINTMENT_STATUSES,
  appointmentListSchema,
  isValidLocalDate,
  SYNC_STATUS_LABELS,
  type AppointmentStatus,
} from '@quotering/shared';
import {
  Alert,
  Badge,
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
import { Link, useSearchParams } from 'react-router';
import { apiRequest } from '../../lib/api';
import { formatDate } from '../../lib/format';
import { formatVisit, STATUS_TONES, SYNC_TONES, todayLocal } from '../../lib/schedule';
import { LIST_REFRESH_MS } from '../../lib/queryClient';
import { can, NoAccess } from '../../lib/session';
import { useTenantApi } from '../../lib/tenantApi';

const CONNECT_RESULTS: Record<string, { tone: 'success' | 'warning' | 'danger'; text: string }> = {
  connected: { tone: 'success', text: 'Google Calendar is connected.' },
  cancelled: { tone: 'warning', text: 'Google Calendar was not connected.' },
  refused: { tone: 'danger', text: 'Only an owner or admin can connect a calendar.' },
  failed: {
    tone: 'danger',
    text: 'The calendar could not be connected. Start again from Booking rules.',
  },
};

/** The week's visits. Technicians see their own; office roles see everyone's. */
export function SchedulePage() {
  const { membership, base, key } = useTenantApi();
  const allowed = can(membership, 'appointments:read_assigned');
  const seesAll = can(membership, 'appointments:read');
  const [params, setParams] = useSearchParams();
  const asked = params.get('from') ?? '';
  const from = isValidLocalDate(asked) ? asked : todayLocal();
  const chosen = params.get('status') ?? '';
  const status = (APPOINTMENT_STATUSES as readonly string[]).includes(chosen)
    ? (chosen as AppointmentStatus)
    : null;
  const result = CONNECT_RESULTS[params.get('calendar') ?? ''];

  const list = useQuery({
    queryKey: key('appointments', 'list', from, status ?? 'all'),
    enabled: allowed,
    refetchInterval: LIST_REFRESH_MS,
    queryFn: ({ signal }) =>
      apiRequest(`${base}/appointments?from=${from}&days=7${status ? `&status=${status}` : ''}`, {
        schema: appointmentListSchema,
        signal,
      }),
  });

  if (!allowed) return <NoAccess />;
  const link = (to: string) => `/t/${membership.tenantId}/${to}`;
  const go = (changes: Record<string, string | null>) => {
    const next = new URLSearchParams(params);
    next.delete('calendar');
    for (const [name, value] of Object.entries(changes)) {
      if (value === null) next.delete(name);
      else next.set(name, value);
    }
    setParams(next);
  };
  const lastDay = addDays(from, 6);

  return (
    <div className="qr-stack">
      <PageHeader
        title="Calendar"
        description={seesAll ? 'Visits booked with customers.' : 'The visits assigned to you.'}
        actions={
          can(membership, 'appointments:write') ? (
            <Link className="qr-link" to={link('leads')}>
              Book a visit from a lead
            </Link>
          ) : undefined
        }
      />
      {result ? <Alert tone={result.tone}>{result.text}</Alert> : null}
      <Card
        title={`${formatDate(`${from}T12:00:00`)} to ${formatDate(`${lastDay}T12:00:00`)}`}
        actions={
          <span className="qr-row">
            <Button size="sm" onClick={() => go({ from: addDays(from, -7) })}>
              Earlier week
            </Button>
            <Button size="sm" onClick={() => go({ from: null })}>
              This week
            </Button>
            <Button size="sm" onClick={() => go({ from: addDays(from, 7) })}>
              Later week
            </Button>
          </span>
        }
      >
        <div className="qr-stack">
          <SelectField
            label="Show"
            value={status ?? ''}
            onChange={(event) => go({ status: event.target.value || null })}
            options={[
              { value: '', label: 'All visits' },
              ...APPOINTMENT_STATUSES.map((value) => ({
                value,
                label: APPOINTMENT_STATUS_LABELS[value],
              })),
            ]}
          />
          {list.isPending ? (
            <LoadingState label="Loading visits" />
          ) : list.isError ? (
            <ErrorState
              title="Visits could not be loaded"
              action={<Button onClick={() => void list.refetch()}>Try again</Button>}
            />
          ) : list.data.items.length === 0 ? (
            <EmptyState
              title="No visits in this week"
              description={
                seesAll
                  ? 'Open a lead and choose "Book a visit" to add one.'
                  : 'Visits assigned to you will appear here.'
              }
            />
          ) : (
            <Table
              caption="Visits this week"
              columns={['When', 'Customer', 'Service', 'Technician', 'Status']}
            >
              {list.data.items.map((item) => (
                <tr key={item.id}>
                  <td>
                    <Link className="qr-link" to={link(`calendar/${item.id}`)}>
                      {formatVisit(item.startsAt, item.timeZone)}
                    </Link>
                  </td>
                  <td>{item.contactName}</td>
                  <td>{item.serviceName ?? 'Visit'}</td>
                  <td>{item.technicianName ?? 'Not chosen yet'}</td>
                  <td>
                    <span className="qr-row">
                      <Badge tone={STATUS_TONES[item.status]}>
                        {APPOINTMENT_STATUS_LABELS[item.status]}
                      </Badge>
                      {item.isEmergency ? <Badge tone="danger">Emergency</Badge> : null}
                      {item.syncStatus === 'pending' || item.syncStatus === 'failed' ? (
                        <Badge tone={SYNC_TONES[item.syncStatus]}>
                          {SYNC_STATUS_LABELS[item.syncStatus]}
                        </Badge>
                      ) : null}
                    </span>
                  </td>
                </tr>
              ))}
            </Table>
          )}
        </div>
      </Card>
    </div>
  );
}
