import {
  holidayListSchema,
  holidaySchema,
  hoursResponseSchema,
  okResponseSchema,
  WEEKDAY_NAMES,
  WEEKDAYS,
  type HoursResponse,
} from '@quotering/shared';
import {
  Alert,
  Button,
  Card,
  CheckboxField,
  ConfirmButton,
  EmptyState,
  ErrorState,
  LoadingState,
  PageHeader,
  Table,
  TextField,
} from '@quotering/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState, type FormEvent } from 'react';
import { apiRequest } from '../../lib/api';
import { errorMessage, fieldErrors, formValues } from '../../lib/forms';
import { can, NoAccess } from '../../lib/session';
import { blankToNull, useTenantApi } from '../../lib/tenantApi';

interface DayDraft {
  open: boolean;
  opens: string;
  closes: string;
}

/** One span per day on screen. A day saved with several spans shows its first and last time. */
function toDrafts(hours: HoursResponse): DayDraft[] {
  return WEEKDAYS.map((weekday) => {
    const spans = hours.intervals.filter((interval) => interval.weekday === weekday);
    const first = spans[0];
    const last = spans[spans.length - 1];
    return first && last
      ? { open: true, opens: first.opens, closes: last.closes }
      : { open: false, opens: '09:00', closes: '17:00' };
  });
}

function WeeklyHours({
  hours,
  base,
  canEdit,
  onSaved,
}: {
  hours: HoursResponse;
  base: string;
  canEdit: boolean;
  onSaved: (hours: HoursResponse) => void;
}) {
  const [days, setDays] = useState<DayDraft[]>(() => toDrafts(hours));
  const save = useMutation({
    mutationFn: () =>
      apiRequest(`${base}/hours`, {
        method: 'PUT',
        body: {
          intervals: days.flatMap((day, weekday) =>
            day.open ? [{ weekday, opens: day.opens, closes: day.closes }] : [],
          ),
        },
        schema: hoursResponseSchema,
      }),
    onSuccess: onSaved,
  });
  const change = (weekday: number, patch: Partial<DayDraft>) =>
    setDays((current) =>
      current.map((day, index) => (index === weekday ? { ...day, ...patch } : day)),
    );
  const problems = save.error ? Object.values(fieldErrors(save.error)) : [];

  return (
    <form
      className="qr-stack"
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate();
      }}
      noValidate
    >
      {hours.timeZone ? (
        <p className="qr-muted">Times are in the business time zone, {hours.timeZone}.</p>
      ) : (
        <Alert tone="warning">
          Choose a time zone in Business details so these hours can be applied.
        </Alert>
      )}
      {save.isError ? <Alert tone="danger">{problems[0] ?? errorMessage(save.error)}</Alert> : null}
      {save.isSuccess ? <Alert tone="success">Hours saved.</Alert> : null}
      {days.map((day, weekday) => (
        <fieldset key={WEEKDAY_NAMES[weekday]} className="qr-fieldset" disabled={!canEdit}>
          <legend>{WEEKDAY_NAMES[weekday]}</legend>
          <div className="qr-row">
            <CheckboxField
              label="Open"
              aria-label={`Open on ${WEEKDAY_NAMES[weekday]}`}
              checked={day.open}
              onChange={(event) => change(weekday, { open: event.target.checked })}
            />
            {day.open ? (
              <>
                <TextField
                  label={`${WEEKDAY_NAMES[weekday]} opens`}
                  hideLabel
                  type="time"
                  value={day.opens}
                  onChange={(event) => change(weekday, { opens: event.target.value })}
                />
                <span>to</span>
                <TextField
                  label={`${WEEKDAY_NAMES[weekday]} closes`}
                  hideLabel
                  type="time"
                  value={day.closes}
                  onChange={(event) => change(weekday, { closes: event.target.value })}
                />
              </>
            ) : (
              <span className="qr-muted">Closed</span>
            )}
          </div>
        </fieldset>
      ))}
      {canEdit ? (
        <div>
          <Button type="submit" variant="primary" loading={save.isPending}>
            Save hours
          </Button>
        </div>
      ) : null}
    </form>
  );
}

export function HoursPage() {
  const { membership, base, key } = useTenantApi();
  const queryClient = useQueryClient();
  const allowed = can(membership, 'settings:read');
  const canEdit = can(membership, 'settings:write');
  const holidayForm = useRef<HTMLFormElement>(null);

  const hours = useQuery({
    queryKey: key('hours'),
    enabled: allowed,
    queryFn: ({ signal }) => apiRequest(`${base}/hours`, { schema: hoursResponseSchema, signal }),
  });
  const holidays = useQuery({
    queryKey: key('holidays'),
    enabled: allowed,
    queryFn: ({ signal }) => apiRequest(`${base}/holidays`, { schema: holidayListSchema, signal }),
  });
  const addHoliday = useMutation({
    mutationFn: (values: Record<string, string>) =>
      apiRequest(`${base}/holidays`, {
        method: 'POST',
        body: {
          name: values.name,
          startDate: values.startDate,
          endDate: values.endDate || values.startDate,
          opens: blankToNull(values.opens),
          closes: blankToNull(values.closes),
        },
        schema: holidaySchema,
      }),
    onSuccess: () => {
      holidayForm.current?.reset();
      return queryClient.invalidateQueries({ queryKey: key('holidays') });
    },
  });
  const removeHoliday = useMutation({
    mutationFn: (id: string) =>
      apiRequest(`${base}/holidays/${id}`, { method: 'DELETE', schema: okResponseSchema }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: key('holidays') }),
  });

  if (!allowed) return <NoAccess />;
  const submitHoliday = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    addHoliday.mutate(formValues(event.currentTarget));
  };
  const holidayErrors = fieldErrors(addHoliday.error);

  return (
    <div className="qr-stack">
      <PageHeader
        title="Opening hours"
        description="When the business is open, and the dates it is closed or keeps different hours."
      />
      <Card title="Weekly hours">
        {hours.isPending ? (
          <LoadingState label="Loading hours" />
        ) : hours.isError ? (
          <ErrorState
            title="Hours could not be loaded"
            action={<Button onClick={() => void hours.refetch()}>Try again</Button>}
          />
        ) : (
          <WeeklyHours
            hours={hours.data}
            base={base}
            canEdit={canEdit}
            onSaved={(data) => {
              queryClient.setQueryData(key('hours'), data);
              void queryClient.invalidateQueries({ queryKey: key('onboarding') });
            }}
          />
        )}
      </Card>

      <Card title="Holidays and special dates">
        <div className="qr-stack">
          {removeHoliday.isError ? (
            <Alert tone="danger">{errorMessage(removeHoliday.error)}</Alert>
          ) : null}
          {holidays.isPending ? (
            <LoadingState label="Loading holidays" />
          ) : holidays.isError ? (
            <ErrorState title="Holidays could not be loaded" />
          ) : holidays.data.items.length === 0 ? (
            <EmptyState
              title="No holidays yet"
              description="Add the dates the business is closed or keeps shorter hours."
            />
          ) : (
            <Table caption="Holidays" columns={['Name', 'Dates', 'Hours', 'Actions']}>
              {holidays.data.items.map((holiday) => (
                <tr key={holiday.id}>
                  <td>{holiday.name}</td>
                  <td>
                    {holiday.startDate === holiday.endDate
                      ? holiday.startDate
                      : `${holiday.startDate} to ${holiday.endDate}`}
                  </td>
                  <td>
                    {holiday.opens && holiday.closes
                      ? `${holiday.opens} to ${holiday.closes}`
                      : 'Closed'}
                  </td>
                  <td>
                    {canEdit ? (
                      <ConfirmButton
                        label={`Remove ${holiday.name}`}
                        question={`Remove ${holiday.name}?`}
                        confirmLabel="Remove"
                        loading={removeHoliday.isPending && removeHoliday.variables === holiday.id}
                        onConfirm={() => removeHoliday.mutate(holiday.id)}
                      >
                        Remove
                      </ConfirmButton>
                    ) : (
                      <span className="qr-muted">None</span>
                    )}
                  </td>
                </tr>
              ))}
            </Table>
          )}

          {canEdit ? (
            <form
              ref={holidayForm}
              className="qr-form"
              aria-label="Add a holiday"
              onSubmit={submitHoliday}
              noValidate
            >
              <h3 className="qr-card__title">Add a holiday</h3>
              {addHoliday.isError ? (
                <Alert tone="danger">{errorMessage(addHoliday.error)}</Alert>
              ) : null}
              <div className="qr-grid-2">
                <TextField label="Name" name="name" required error={holidayErrors.name} />
                <TextField
                  label="First day"
                  name="startDate"
                  type="date"
                  required
                  error={holidayErrors.startDate}
                />
                <TextField
                  label="Last day"
                  name="endDate"
                  type="date"
                  hint="Leave empty for a single day."
                  error={holidayErrors.endDate}
                />
                <TextField
                  label="Opens"
                  name="opens"
                  type="time"
                  hint="Leave both times empty when closed all day."
                  error={holidayErrors.opens}
                />
                <TextField label="Closes" name="closes" type="time" error={holidayErrors.closes} />
              </div>
              <div>
                <Button type="submit" loading={addHoliday.isPending}>
                  Add holiday
                </Button>
              </div>
            </form>
          ) : null}
        </div>
      </Card>
    </div>
  );
}
