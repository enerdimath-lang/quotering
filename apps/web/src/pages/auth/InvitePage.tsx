import {
  idSchema,
  invitationPreviewSchema,
  okResponseSchema,
  PASSWORD_MIN_LENGTH,
  ROLE_LABELS,
} from '@quotering/shared';
import { Alert, Button, Card, LoadingState, TextField } from '@quotering/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { FormEvent } from 'react';
import { Link, useNavigate } from 'react-router';
import { z } from 'zod';
import { apiRequest } from '../../lib/api';
import { errorMessage, fieldErrors, formValues } from '../../lib/forms';
import { ME_KEY, useMe } from '../../lib/session';
import { useTokenFromAddress } from './PasswordPages';

const acceptedSchema = z.object({ tenantId: idSchema });

export function InvitePage() {
  const token = useTokenFromAddress();
  const me = useMe();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const preview = useQuery({
    queryKey: ['invitation', token],
    enabled: token !== null,
    retry: false,
    queryFn: ({ signal }) =>
      apiRequest('/api/v1/auth/invitations/preview', {
        method: 'POST',
        body: { token },
        schema: invitationPreviewSchema,
        signal,
      }),
  });

  const accept = useMutation({
    mutationFn: (body: Record<string, string>) =>
      apiRequest('/api/v1/auth/invitations/accept', {
        method: 'POST',
        body: { ...body, token },
        schema: acceptedSchema,
      }),
    onSuccess: async ({ tenantId }) => {
      await queryClient.invalidateQueries({ queryKey: ME_KEY });
      void navigate(`/t/${tenantId}`, { replace: true });
    },
  });

  const signOut = useMutation({
    mutationFn: () =>
      apiRequest('/api/v1/auth/logout', { method: 'POST', schema: okResponseSchema }),
    onSettled: () => queryClient.setQueryData(ME_KEY, null),
  });

  if (!token || preview.isError) {
    return (
      <Card>
        <div className="qr-form">
          <h1 className="qr-auth__title">This invitation is not valid</h1>
          <p>
            It may have expired or been withdrawn. Ask the person who invited you for a new one.
          </p>
          <Link className="qr-link" to="/login">
            Sign in
          </Link>
        </div>
      </Card>
    );
  }
  if (preview.isPending || me.isPending) return <LoadingState label="Opening your invitation" />;

  const invitation = preview.data;
  const errors = fieldErrors(accept.error);
  const signedInAs = me.data?.user.email ?? null;
  const heading = `Join ${invitation.tenantName}`;
  const intro = (
    <p>
      You are invited to join <strong>{invitation.tenantName}</strong> as{' '}
      <strong>{ROLE_LABELS[invitation.role]}</strong>, using {invitation.email}.
    </p>
  );
  const failure = accept.isError ? <Alert tone="danger">{errorMessage(accept.error)}</Alert> : null;

  if (invitation.accountExists) {
    return (
      <Card>
        <div className="qr-form">
          <h1 className="qr-auth__title">{heading}</h1>
          {intro}
          {failure}
          {signedInAs === invitation.email ? (
            <Button variant="primary" loading={accept.isPending} onClick={() => accept.mutate({})}>
              Join {invitation.tenantName}
            </Button>
          ) : signedInAs ? (
            <>
              <Alert tone="warning">
                You are signed in as {signedInAs}. Sign out, then sign in as {invitation.email}.
              </Alert>
              <Button loading={signOut.isPending} onClick={() => signOut.mutate()}>
                Sign out
              </Button>
            </>
          ) : (
            <>
              <p>You already have a QuoteRing account. Sign in to accept.</p>
              <Link
                className="qr-button qr-button--primary"
                to="/login"
                state={{ from: `/invite?token=${encodeURIComponent(token)}` }}
              >
                Sign in to accept
              </Link>
            </>
          )}
        </div>
      </Card>
    );
  }

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    accept.mutate(formValues(event.currentTarget));
  };
  return (
    <Card>
      <form className="qr-form" onSubmit={submit} noValidate>
        <h1 className="qr-auth__title">{heading}</h1>
        {intro}
        {failure}
        <TextField label="Your name" name="name" autoComplete="name" required error={errors.name} />
        <TextField
          label="Choose a password"
          name="password"
          type="password"
          autoComplete="new-password"
          required
          hint={`At least ${PASSWORD_MIN_LENGTH} characters.`}
          error={errors.password}
        />
        <Button type="submit" variant="primary" loading={accept.isPending}>
          Create account and join
        </Button>
      </form>
    </Card>
  );
}
