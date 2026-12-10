import { okResponseSchema, PASSWORD_MIN_LENGTH } from '@quotering/shared';
import { Alert, Button, Card, TextField } from '@quotering/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { apiRequest } from '../../lib/api';
import { errorMessage, fieldErrors, formValues } from '../../lib/forms';
import { ME_KEY } from '../../lib/session';

/**
 * Takes the single-use token out of the address bar as soon as the page has read it, so it is not
 * left in browser history or sent to another site in a referrer.
 */
export function useTokenFromAddress(): string | null {
  const [params] = useSearchParams();
  const [token] = useState(() => params.get('token'));
  const navigate = useNavigate();
  useEffect(() => {
    if (params.has('token')) void navigate({ search: '' }, { replace: true });
  }, [params, navigate]);
  return token;
}

export function ForgotPasswordPage() {
  const request = useMutation({
    mutationFn: (body: Record<string, string>) =>
      apiRequest('/api/v1/auth/password/forgot', {
        method: 'POST',
        body,
        schema: okResponseSchema,
      }),
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    request.mutate(formValues(event.currentTarget));
  };
  return (
    <Card>
      {request.isSuccess ? (
        <div className="qr-form">
          <h1 className="qr-auth__title">Check your email</h1>
          <Alert tone="success">
            If an account exists for that address, a link to reset the password is on its way. The
            link works for one hour.
          </Alert>
          <Link className="qr-link" to="/login">
            Back to sign in
          </Link>
        </div>
      ) : (
        <form className="qr-form" onSubmit={submit} noValidate>
          <h1 className="qr-auth__title">Reset your password</h1>
          {request.isError ? <Alert tone="danger">{errorMessage(request.error)}</Alert> : null}
          <TextField
            label="Email"
            name="email"
            type="email"
            autoComplete="username"
            required
            error={fieldErrors(request.error).email}
          />
          <Button type="submit" variant="primary" loading={request.isPending}>
            Send reset link
          </Button>
          <Link className="qr-link" to="/login">
            Back to sign in
          </Link>
        </form>
      )}
    </Card>
  );
}

export function ResetPasswordPage() {
  const token = useTokenFromAddress();
  const reset = useMutation({
    mutationFn: (body: Record<string, string>) =>
      apiRequest('/api/v1/auth/password/reset', {
        method: 'POST',
        body: { ...body, token },
        schema: okResponseSchema,
      }),
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    reset.mutate(formValues(event.currentTarget));
  };

  if (!token) {
    return (
      <Card>
        <div className="qr-form">
          <h1 className="qr-auth__title">This link is not valid</h1>
          <p>Ask for a new password reset link.</p>
          <Link className="qr-link" to="/forgot-password">
            Reset your password
          </Link>
        </div>
      </Card>
    );
  }
  return (
    <Card>
      {reset.isSuccess ? (
        <div className="qr-form">
          <h1 className="qr-auth__title">Password changed</h1>
          <Alert tone="success">
            Your password is changed and every device has been signed out.
          </Alert>
          <Link className="qr-link" to="/login">
            Sign in
          </Link>
        </div>
      ) : (
        <form className="qr-form" onSubmit={submit} noValidate>
          <h1 className="qr-auth__title">Choose a new password</h1>
          {reset.isError ? <Alert tone="danger">{errorMessage(reset.error)}</Alert> : null}
          <TextField
            label="New password"
            name="password"
            type="password"
            autoComplete="new-password"
            required
            hint={`At least ${PASSWORD_MIN_LENGTH} characters.`}
            error={fieldErrors(reset.error).password}
          />
          <Button type="submit" variant="primary" loading={reset.isPending}>
            Change password
          </Button>
        </form>
      )}
    </Card>
  );
}

export function VerifyEmailPage() {
  const token = useTokenFromAddress();
  const queryClient = useQueryClient();
  const started = useRef(false);
  const verify = useMutation({
    mutationFn: () =>
      apiRequest('/api/v1/auth/email/verify', {
        method: 'POST',
        body: { token },
        schema: okResponseSchema,
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ME_KEY }),
  });
  const { mutate } = verify;
  useEffect(() => {
    // The link works once, so it must be sent once even when effects run twice in development.
    if (token && !started.current) {
      started.current = true;
      mutate();
    }
  }, [token, mutate]);

  return (
    <Card>
      <div className="qr-form">
        <h1 className="qr-auth__title">Email confirmation</h1>
        {!token || verify.isError ? (
          <Alert tone="danger">
            This confirmation link is not valid or has expired. Sign in and ask for a new one.
          </Alert>
        ) : verify.isSuccess ? (
          <Alert tone="success">Your email address is confirmed.</Alert>
        ) : (
          <p role="status">Confirming your email address…</p>
        )}
        <Link className="qr-link" to="/">
          Continue to QuoteRing
        </Link>
      </div>
    </Card>
  );
}
