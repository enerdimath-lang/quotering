import { meResponseSchema } from '@quotering/shared';
import { Alert, Button, Card, TextField } from '@quotering/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { FormEvent } from 'react';
import { Link, Navigate, useLocation } from 'react-router';
import { apiRequest } from '../../lib/api';
import { errorMessage, formValues } from '../../lib/forms';
import { ME_KEY, useMe } from '../../lib/session';

/** Only paths inside this app are followed after sign-in, never a full address from outside. */
function safeReturnPath(state: unknown): string {
  const from = (state as { from?: unknown } | null)?.from;
  return typeof from === 'string' && from.startsWith('/') && !from.startsWith('//') ? from : '/';
}

export function LoginPage() {
  const me = useMe();
  const location = useLocation();
  const queryClient = useQueryClient();
  const login = useMutation({
    mutationFn: (body: Record<string, string>) =>
      apiRequest('/api/v1/auth/login', { method: 'POST', body, schema: meResponseSchema }),
    onSuccess: (data) => queryClient.setQueryData(ME_KEY, data),
  });

  if (me.data) return <Navigate to={safeReturnPath(location.state)} replace />;

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    login.mutate(formValues(event.currentTarget));
  };

  return (
    <Card>
      <form className="qr-form" onSubmit={submit} noValidate>
        <h1 className="qr-auth__title">Sign in</h1>
        {login.isError ? <Alert tone="danger">{errorMessage(login.error)}</Alert> : null}
        <TextField label="Email" name="email" type="email" autoComplete="username" required />
        <TextField
          label="Password"
          name="password"
          type="password"
          autoComplete="current-password"
          required
        />
        <Button type="submit" variant="primary" loading={login.isPending}>
          Sign in
        </Button>
        <p className="qr-muted">
          <Link className="qr-link" to="/forgot-password">
            Forgot your password?
          </Link>
        </p>
        <p className="qr-muted">
          New to QuoteRing?{' '}
          <Link className="qr-link" to="/register">
            Create an account
          </Link>
        </p>
      </form>
    </Card>
  );
}
