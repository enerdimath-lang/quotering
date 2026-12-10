import {
  HONEYPOT_FIELD,
  postalExample,
  publicLeadResponseSchema,
  publicRequestFormSchema,
} from '@quotering/shared';
import {
  Alert,
  Button,
  CheckboxField,
  ErrorState,
  LoadingState,
  SelectField,
  TextAreaField,
  TextField,
} from '@quotering/ui';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useState, type FormEvent } from 'react';
import { useParams, useSearchParams } from 'react-router';
import { ApiError, apiRequest } from '../../lib/api';
import { errorMessage, fieldErrors, formValues } from '../../lib/forms';

/** A key that stays the same for one visit to the form, so a double click creates one request. */
function newRequestKey(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return `web_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

/**
 * The public "request service" page of one business, at /r/:slug. It needs no account. The page
 * sends only what the customer typed, the campaign values from the link, and how long the form
 * was open.
 */
export function RequestPage() {
  const { slug = '' } = useParams();
  const [search] = useSearchParams();
  // Fixed for one visit to the form: when it was shown, and the key that makes a repeat harmless.
  const [shownAt] = useState(() => Date.now());
  const [requestKey] = useState(newRequestKey);
  const [consentMissing, setConsentMissing] = useState(false);

  const form = useQuery({
    queryKey: ['public-form', slug],
    queryFn: ({ signal }) =>
      apiRequest(`/api/v1/public/b/${encodeURIComponent(slug)}/request-form`, {
        schema: publicRequestFormSchema,
        signal,
      }),
    retry: false,
  });
  const businessName = form.data?.businessName;
  useEffect(() => {
    if (businessName) document.title = `Request service from ${businessName}`;
  }, [businessName]);

  const submit = useMutation({
    mutationFn: (values: Record<string, string>) =>
      apiRequest(`/api/v1/public/b/${encodeURIComponent(slug)}/requests`, {
        method: 'POST',
        body: {
          name: values.name,
          phone: values.phone ?? '',
          email: values.email ?? '',
          serviceKey: values.serviceKey ?? '',
          postalCode: values.postalCode ?? '',
          message: values.message ?? '',
          referredBy: values.referredBy ?? '',
          consent: true,
          marketingConsent: values.marketingConsent === 'on',
          utm: {
            source: search.get('utm_source') ?? undefined,
            medium: search.get('utm_medium') ?? undefined,
            campaign: search.get('utm_campaign') ?? undefined,
            term: search.get('utm_term') ?? undefined,
            content: search.get('utm_content') ?? undefined,
          },
          referrer: document.referrer.slice(0, 500),
          landingPage: window.location.href.slice(0, 500),
          idempotencyKey: requestKey,
          elapsedMs: Date.now() - shownAt,
          [HONEYPOT_FIELD]: values[HONEYPOT_FIELD] ?? '',
        },
        schema: publicLeadResponseSchema,
      }),
  });

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const values = formValues(event.currentTarget);
    const agreed = values.consent === 'on';
    setConsentMissing(!agreed);
    if (agreed) submit.mutate(values);
  };

  if (form.isPending) {
    return (
      <Frame>
        <LoadingState label="Loading" />
      </Frame>
    );
  }
  if (form.isError) {
    const missing = form.error instanceof ApiError && form.error.status === 404;
    return (
      <Frame>
        <ErrorState
          title={missing ? 'This page does not exist' : 'This page could not be loaded'}
          description={
            missing
              ? 'Check the link you were given.'
              : 'Check your connection and try again in a moment.'
          }
          action={
            missing ? undefined : <Button onClick={() => void form.refetch()}>Try again</Button>
          }
        />
      </Frame>
    );
  }

  if (submit.isSuccess) {
    return (
      <Frame>
        <h1 className="qr-auth__title">Thank you</h1>
        <div role="status">
          <p>
            Your request has been sent to {form.data.businessName}. They will get back to you using
            the contact details you gave.
          </p>
          <p className="qr-muted">
            If this is an emergency or anyone is in danger, call your local emergency number now.
          </p>
        </div>
      </Frame>
    );
  }

  const errors = fieldErrors(submit.error);
  const example = form.data.country ? postalExample(form.data.country) : '';

  return (
    <Frame>
      <h1 className="qr-auth__title">Request service from {form.data.businessName}</h1>
      <form className="qr-form" onSubmit={onSubmit} noValidate>
        {submit.isError ? (
          <Alert tone="danger">
            {submit.error instanceof ApiError && submit.error.status === 429
              ? 'Too many requests were sent from this connection. Please try again in a few minutes.'
              : errorMessage(submit.error)}
          </Alert>
        ) : null}
        <TextField label="Your name" name="name" autoComplete="name" required error={errors.name} />
        <TextField
          label="Phone number"
          name="phone"
          type="tel"
          autoComplete="tel"
          hint="Give a phone number, an email address, or both."
          error={errors.phone}
        />
        <TextField
          label="Email address"
          name="email"
          type="email"
          autoComplete="email"
          error={errors.email}
        />
        {form.data.services.length > 0 ? (
          <SelectField
            label="What do you need?"
            name="serviceKey"
            defaultValue=""
            options={[
              { value: '', label: 'Not sure, or something else' },
              ...form.data.services.map((service) => ({ value: service.key, label: service.name })),
            ]}
          />
        ) : null}
        <TextField
          label="Postal code"
          name="postalCode"
          autoComplete="postal-code"
          hint={
            example ? `For example ${example}. Used to check that we cover your area.` : undefined
          }
          error={errors.postalCode}
        />
        <TextAreaField
          label="How can we help?"
          name="message"
          rows={4}
          maxLength={2000}
          error={errors.message}
        />
        <TextField
          label="Were you referred by someone?"
          name="referredBy"
          hint="Optional. Their name."
          error={errors.referredBy}
        />
        {/* Not for people: hidden from sight and from assistive technology. Bots fill it in. */}
        <div className="qr-offscreen" aria-hidden="true">
          <label>
            Company website
            <input type="text" name={HONEYPOT_FIELD} tabIndex={-1} autoComplete="off" />
          </label>
        </div>
        <CheckboxField label={form.data.consentText} name="consent" required />
        {consentMissing || errors.consent ? (
          <p className="qr-field__error" role="alert">
            Please agree to be contacted about your request.
          </p>
        ) : null}
        <CheckboxField label={form.data.marketingConsentText} name="marketingConsent" />
        <div>
          <Button type="submit" variant="primary" loading={submit.isPending}>
            Send request
          </Button>
        </div>
      </form>
    </Frame>
  );
}

function Frame({ children }: { children: React.ReactNode }) {
  return (
    <div className="qr-auth">
      <main id="main-content" className="qr-auth__panel">
        {children}
      </main>
    </div>
  );
}
