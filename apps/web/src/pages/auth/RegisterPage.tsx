import { meResponseSchema, PASSWORD_MIN_LENGTH } from '@quotering/shared';
import { Alert, Button, Card, TextField } from '@quotering/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { FormEvent } from 'react';
import { Link, Navigate } from 'react-router';
import { apiRequest } from '../../lib/api';
import { errorMessage, fieldErrors, formValues } from '../../lib/forms';
import { ME_KEY, useMe } from '../../lib/session';

export function RegisterPage() {
  const me = useMe();
  const queryClient = useQueryClient();
  const register = useMutation({
    mutationFn: (body: Record<string, string>) =>
      apiRequest('/api/v1/auth/register', { method: 'POST', body, schema: meResponseSchema }),
    onSuccess: (data) => queryClient.setQueryData(ME_KEY, data),
  });
  if (me.data) return <Navigate to="/" replace />;

  const errors = fieldErrors(register.error);
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    register.mutate(formValues(event.currentTarget));
  };

  return (
    <Card>
      <form className="qr-form" onSubmit={submit} noValidate>
        <h1 className="qr-auth__title">Create your account</h1>
        {register.isError ? <Alert tone="danger">{errorMessage(register.error)}</Alert> : null}
        <TextField label="Your name" name="name" autoComplete="name" required error={errors.name} />
        <TextField
          label="Business name"
          name="businessName"
          autoComplete="organization"
          required
          error={errors.businessName}
        />
        <TextField
          label="Work email"
          name="email"
          type="email"
          autoComplete="username"
          required
          error={errors.email}
        />
        <TextField
          label="Password"
          name="password"
          type="password"
          autoComplete="new-password"
          required
          hint={`At least ${PASSWORD_MIN_LENGTH} characters. A few unrelated words work well.`}
          error={errors.password}
        />
        <Button type="submit" variant="primary" loading={register.isPending}>
          Create account
        </Button>
        <p className="qr-muted">
          Already have an account?{' '}
          <Link className="qr-link" to="/login">
            Sign in
          </Link>
        </p>
      </form>
    </Card>
  );
}
