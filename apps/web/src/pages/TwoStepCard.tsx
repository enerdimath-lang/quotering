import {
  mfaEnableResponseSchema,
  mfaSetupResponseSchema,
  okResponseSchema,
} from '@quotering/shared';
import { Alert, Button, Card, TextField } from '@quotering/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { apiRequest } from '../lib/api';
import { errorMessage, formValues } from '../lib/forms';
import { ME_KEY } from '../lib/session';

/** Turning two-step sign-in with an authenticator app on and off. */
export function TwoStepCard({ enabled }: { enabled: boolean }) {
  const queryClient = useQueryClient();
  const [codes, setCodes] = useState<string[] | null>(null);
  const setup = useMutation({
    mutationFn: () =>
      apiRequest('/api/v1/auth/mfa/setup', { method: 'POST', schema: mfaSetupResponseSchema }),
  });
  const enable = useMutation({
    mutationFn: (code: string) =>
      apiRequest('/api/v1/auth/mfa/enable', {
        method: 'POST',
        body: { code },
        schema: mfaEnableResponseSchema,
      }),
    onSuccess: async (data) => {
      setCodes(data.recoveryCodes);
      setup.reset();
      await queryClient.invalidateQueries({ queryKey: ME_KEY });
    },
  });
  const disable = useMutation({
    mutationFn: (body: Record<string, string>) =>
      apiRequest('/api/v1/auth/mfa/disable', { method: 'POST', body, schema: okResponseSchema }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ME_KEY }),
  });

  return (
    <Card title="Two-step sign-in">
      <div className="qr-stack">
        {codes ? (
          <Alert tone="warning" title="Your recovery codes">
            <p>
              Keep these somewhere safe. Each works once, in place of a code, if you lose your
              phone. They will not be shown again.
            </p>
            <ul aria-label="Recovery codes">
              {codes.map((code) => (
                <li key={code}>
                  <code>{code}</code>
                </li>
              ))}
            </ul>
          </Alert>
        ) : null}
        {enabled ? (
          <>
            <p>On. Signing in needs a code from your authenticator app.</p>
            <form
              className="qr-stack"
              onSubmit={(event) => {
                event.preventDefault();
                disable.mutate(formValues(event.currentTarget));
              }}
            >
              {disable.isError ? <Alert tone="danger">{errorMessage(disable.error)}</Alert> : null}
              <TextField
                label="Your password"
                name="password"
                type="password"
                autoComplete="current-password"
                required
              />
              <TextField label="Code from the app, or a recovery code" name="code" required />
              <div>
                <Button type="submit" variant="danger" loading={disable.isPending}>
                  Turn off two-step sign-in
                </Button>
              </div>
            </form>
          </>
        ) : setup.data ? (
          <form
            className="qr-stack"
            onSubmit={(event) => {
              event.preventDefault();
              enable.mutate(formValues(event.currentTarget).code ?? '');
            }}
          >
            <p>
              Add QuoteRing to your authenticator app with this key, or open this setup link on your
              phone:
            </p>
            <p>
              <code>{setup.data.secret}</code>
            </p>
            <p>
              <a className="qr-link" href={setup.data.otpauthUrl}>
                Open in an authenticator app
              </a>
            </p>
            {enable.isError ? <Alert tone="danger">{errorMessage(enable.error)}</Alert> : null}
            <TextField
              label="The 6-digit code the app shows"
              name="code"
              inputMode="numeric"
              autoComplete="one-time-code"
              required
            />
            <div>
              <Button type="submit" variant="primary" loading={enable.isPending}>
                Turn on
              </Button>
            </div>
          </form>
        ) : (
          <>
            <p>
              Off. With it on, signing in also needs a code from an app on your phone, so a stolen
              password is not enough.
            </p>
            {setup.isError ? <Alert tone="danger">{errorMessage(setup.error)}</Alert> : null}
            <div>
              <Button loading={setup.isPending} onClick={() => setup.mutate()}>
                Set up two-step sign-in
              </Button>
            </div>
          </>
        )}
      </div>
    </Card>
  );
}
