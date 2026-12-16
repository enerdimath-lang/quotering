import { parseTimeOfDay, slotListSchema, zonedInstant } from '@quotering/shared';
import { Alert, SelectField, TextField } from '@quotering/ui';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { apiRequest } from '../../lib/api';
import { formatTime, todayLocal } from '../../lib/schedule';
import { useTenantApi } from '../../lib/tenantApi';

export interface TimeChoice {
  /** The chosen start, or null while nothing valid is chosen. */
  startsAt: string | null;
  /** Null lets the system pick whoever is free. */
  technicianMembershipId: string | null;
}

const OTHER = 'other';

/**
 * Chooses a day, a start time and who goes. Free times come from the server and are shown on the
 * business's clock. "Another time" allows a time outside the offered ones; the booking rules then
 * decide whether it is refused or held for approval.
 */
export function TimePicker({
  serviceId,
  initialDate,
  onChange,
}: {
  serviceId: string | null;
  initialDate?: string | undefined;
  onChange: (choice: TimeChoice) => void;
}) {
  const { base, key } = useTenantApi();
  const [date, setDate] = useState(initialDate ?? todayLocal());
  const [technician, setTechnician] = useState('');
  const [choice, setChoice] = useState('');
  const [otherTime, setOtherTime] = useState('');

  const validDate = /^\d{4}-\d{2}-\d{2}$/.test(date);
  const slots = useQuery({
    queryKey: key('slots', serviceId ?? 'any', date),
    enabled: validDate,
    queryFn: ({ signal }) =>
      apiRequest(
        `${base}/appointments/slots?from=${date}&days=1${serviceId ? `&serviceId=${serviceId}` : ''}`,
        { schema: slotListSchema, signal },
      ),
  });
  const timeZone = slots.data?.timeZone ?? null;

  const report = (next: {
    choice: string;
    otherTime: string;
    technician: string;
    date: string;
  }) => {
    let startsAt: string | null = null;
    if (next.choice === OTHER) {
      const minutes = parseTimeOfDay(next.otherTime);
      const instant =
        timeZone && minutes !== null ? zonedInstant(timeZone, next.date, minutes) : null;
      startsAt = instant?.toISOString() ?? null;
    } else if (next.choice !== '') {
      startsAt = next.choice;
    }
    onChange({ startsAt, technicianMembershipId: next.technician || null });
  };
  const current = { choice, otherTime, technician, date };

  const offered = (slots.data?.slots ?? []).filter(
    (slot) => technician === '' || slot.technicianIds.includes(technician),
  );

  return (
    <div className="qr-stack">
      <div className="qr-grid-2">
        <TextField
          label="Day"
          type="date"
          value={date}
          onChange={(event) => {
            setDate(event.target.value);
            setChoice('');
            report({ ...current, date: event.target.value, choice: '' });
          }}
          required
        />
        <SelectField
          label="Who goes"
          value={technician}
          onChange={(event) => {
            setTechnician(event.target.value);
            // A time offered for one person may not be free for another.
            const keep = choice === OTHER ? OTHER : '';
            setChoice(keep);
            report({ ...current, technician: event.target.value, choice: keep });
          }}
          options={[
            { value: '', label: 'Anyone who is free' },
            ...(slots.data?.technicians ?? []).map((member) => ({
              value: member.membershipId,
              label: member.name,
            })),
          ]}
        />
        <SelectField
          label="Start time"
          value={choice}
          onChange={(event) => {
            setChoice(event.target.value);
            report({ ...current, choice: event.target.value });
          }}
          options={[
            {
              value: '',
              label: slots.isPending
                ? 'Loading free times'
                : offered.length === 0
                  ? 'No free times on this day'
                  : 'Choose a time',
            },
            ...(timeZone
              ? offered.map((slot) => ({
                  value: slot.startsAt,
                  label: formatTime(slot.startsAt, timeZone),
                }))
              : []),
            ...(timeZone ? [{ value: OTHER, label: 'Another time' }] : []),
          ]}
          hint={timeZone ? `Times are shown for ${timeZone.replace(/_/g, ' ')}.` : undefined}
          required
        />
        {choice === OTHER ? (
          <TextField
            label="Time"
            type="time"
            value={otherTime}
            onChange={(event) => {
              setOtherTime(event.target.value);
              report({ ...current, otherTime: event.target.value });
            }}
            hint="A time outside your booking rules may need approval."
            required
          />
        ) : null}
      </div>
      {slots.isError ? <Alert tone="danger">Free times could not be loaded.</Alert> : null}
      {slots.data && !timeZone ? (
        <Alert tone="warning">
          Set the business time zone and opening hours before booking visits.
        </Alert>
      ) : null}
    </div>
  );
}
