import { okResponseSchema, PASSWORD_MIN_LENGTH, sessionListSchema } from '@quotering/shared';
import {
  Alert,
  Badge,
  Button,
  Card,
  ConfirmButton,
  ErrorState,
  LoadingState,
  PageHeader,
  Table,
  TextField,
} from '@quotering/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, type FormEvent } from 'react';
import { apiRequest } from '../lib/api';
import { errorMessage, fieldErrors, formValues } from '../lib/forms';
import { describeDevice, formatDateTime } from '../lib/format';
import { useSession } from '../lib/session';
import { TwoStepCard } from './TwoStepCard';

export function AccountPage() {
  const { me } = useSession();
  const queryClient = useQueryClient();
  const formRef = useRef<HTMLFormElement>(null);
  const sessionsKey = ['account', 'sessions'];

  const sessions = useQuery({
    queryKey: sessionsKey,
    queryFn: ({ signal }) =>
      apiRequest('/api/v1/auth/sessions', { schema: sessionListSchema, signal }),
  });
  const changePassword = useMutation({
    mutationFn: (body: Record<string, string>) =>
      apiRequest('/api/v1/auth/password/change', {
        method: 'POST',
        body,
        schema: okResponseSchema,
      }),
    onSuccess: () => {
      formRef.current?.reset();
      return queryClient.invalidateQueries({ queryKey: sessionsKey });
    },
  });
  const revoke = useMutation({
    mutationFn: (id: string) =>
      apiRequest(`/api/v1/auth/sessions/${id}`, { method: 'DELETE', schema: okResponseSchema }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: sessionsKey }),
  });

  const errors = fieldErrors(changePassword.error);
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    changePassword.mutate(formValues(event.currentTarget));
  };

  return (
    <div className="qr-stack">
      <PageHeader title="Account and security" />

      <Card title="Profile">
        <dl className="qr-details">
          <dt>Name</dt>
          <dd>{me.user.name}</dd>
          <dt>Email</dt>
          <dd>
            {me.user.email}{' '}
            {me.user.emailVerified ? (
              <Badge tone="success">Confirmed</Badge>
            ) : (
              <Badge tone="warning">Not confirmed</Badge>
            )}
          </dd>
        </dl>
      </Card>

      <Card title="Change password">
        <form ref={formRef} className="qr-form" onSubmit={submit} noValidate>
          {changePassword.isError ? (
            <Alert tone="danger">{errorMessage(changePassword.error)}</Alert>
          ) : null}
          {changePassword.isSuccess ? (
            <Alert tone="success">Password changed. Your other devices have been signed out.</Alert>
          ) : null}
          <TextField
            label="Current password"
            name="currentPassword"
            type="password"
            autoComplete="current-password"
            required
            error={errors.currentPassword}
          />
          <TextField
            label="New password"
            name="newPassword"
            type="password"
            autoComplete="new-password"
            required
            hint={`At least ${PASSWORD_MIN_LENGTH} characters.`}
            error={errors.newPassword}
          />
          <div>
            <Button type="submit" variant="primary" loading={changePassword.isPending}>
              Change password
            </Button>
          </div>
        </form>
      </Card>

      <TwoStepCard enabled={me.user.mfaEnabled === true} />

      <Card title="Where you are signed in">
        {sessions.isPending ? (
          <LoadingState label="Loading devices" />
        ) : sessions.isError ? (
          <ErrorState
            title="Your devices could not be loaded"
            action={<Button onClick={() => void sessions.refetch()}>Try again</Button>}
          />
        ) : (
          <Table
            caption="Signed-in devices"
            columns={['Device', 'Signed in', 'Last used', 'Actions']}
          >
            {sessions.data.items.map((session) => (
              <tr key={session.id}>
                <td>
                  {describeDevice(session.userAgent)}{' '}
                  {session.current ? <Badge tone="info">This device</Badge> : null}
                </td>
                <td>{formatDateTime(session.createdAt)}</td>
                <td>{formatDateTime(session.lastUsedAt)}</td>
                <td>
                  {session.current ? (
                    <span className="qr-muted">None</span>
                  ) : (
                    <ConfirmButton
                      label="Sign out this device"
                      question="Sign this device out?"
                      confirmLabel="Sign out"
                      loading={revoke.isPending && revoke.variables === session.id}
                      onConfirm={() => revoke.mutate(session.id)}
                    >
                      Sign out
                    </ConfirmButton>
                  )}
                </td>
              </tr>
            ))}
          </Table>
        )}
      </Card>
    </div>
  );
}
