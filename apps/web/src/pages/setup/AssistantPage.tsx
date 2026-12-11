import {
  AFTER_HOURS_BEHAVIOURS,
  AI_LANGUAGES,
  AI_TONES,
  aiSettingsResponseSchema,
} from '@quotering/shared';
import {
  Alert,
  Button,
  Card,
  CheckboxField,
  ErrorState,
  LoadingState,
  PageHeader,
  SelectField,
  TextAreaField,
  TextField,
} from '@quotering/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { apiRequest } from '../../lib/api';
import { errorMessage, fieldErrors, formValues } from '../../lib/forms';
import { amountToText, parseAmount } from '../../lib/money';
import { can, NoAccess } from '../../lib/session';
import { blankToNull, useTenantApi } from '../../lib/tenantApi';

const TONE_LABELS: Record<(typeof AI_TONES)[number], string> = {
  friendly: 'Friendly',
  professional: 'Professional',
  concise: 'Brief and to the point',
};
const LANGUAGE_LABELS: Record<(typeof AI_LANGUAGES)[number], string> = {
  en: 'English',
  es: 'Spanish',
  fr: 'French',
};
const AFTER_HOURS_LABELS: Record<(typeof AFTER_HOURS_BEHAVIOURS)[number], string> = {
  take_message: 'Take a message for the next working day',
  offer_booking: 'Offer to book an appointment',
  emergencies_only: 'Handle emergencies only',
};

export function AssistantPage() {
  const { membership, base, key } = useTenantApi();
  const queryClient = useQueryClient();
  const allowed = can(membership, 'settings:read');
  const canEdit = can(membership, 'ai:configure');
  const [thresholdError, setThresholdError] = useState<string | undefined>();

  const settings = useQuery({
    queryKey: key('ai-settings'),
    enabled: allowed,
    queryFn: ({ signal }) =>
      apiRequest(`${base}/ai-settings`, { schema: aiSettingsResponseSchema, signal }),
  });
  const save = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      apiRequest(`${base}/ai-settings`, { method: 'PUT', body, schema: aiSettingsResponseSchema }),
    onSuccess: (data) => {
      queryClient.setQueryData(key('ai-settings'), data);
      return queryClient.invalidateQueries({ queryKey: key('onboarding') });
    },
  });

  if (!allowed) return <NoAccess />;
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const values = formValues(event.currentTarget);
    const thresholdText = (values.highValueThreshold ?? '').trim();
    const threshold = thresholdText === '' ? null : parseAmount(thresholdText);
    if (thresholdText !== '' && threshold === null) {
      setThresholdError('Enter an amount such as 2500');
      return;
    }
    setThresholdError(undefined);
    save.mutate({
      enabled: values.enabled === 'on',
      followUpAfterHours: values.followUpAfterHours ? Number(values.followUpAfterHours) : null,
      assistantName: values.assistantName,
      tone: values.tone,
      greeting: blankToNull(values.greeting),
      languages: AI_LANGUAGES.filter((language) => values[`language-${language}`] === 'on'),
      maySharePrices: values.maySharePrices === 'on',
      mayOfferBooking: values.mayOfferBooking === 'on',
      afterHours: values.afterHours,
      handoffAfterMisunderstandings: Number(values.handoffAfterMisunderstandings),
      highValueThresholdCents: threshold,
      businessFacts: values.businessFacts ?? '',
    });
  };
  const errors = fieldErrors(save.error);

  return (
    <div className="qr-stack">
      <PageHeader
        title="Assistant"
        description="How the assistant introduces itself and what it is allowed to offer."
      />
      <Alert>
        The assistant always tells customers it is an AI assistant, hands safety emergencies to a
        person, and only quotes prices from your pricebook. These protections cannot be switched
        off.
      </Alert>
      {settings.isPending ? (
        <LoadingState label="Loading assistant settings" />
      ) : settings.isError ? (
        <ErrorState
          title="Assistant settings could not be loaded"
          action={<Button onClick={() => void settings.refetch()}>Try again</Button>}
        />
      ) : (
        <Card title="Settings">
          <form className="qr-form" onSubmit={submit} noValidate>
            {save.isError ? <Alert tone="danger">{errorMessage(save.error)}</Alert> : null}
            {save.isSuccess ? <Alert tone="success">Saved.</Alert> : null}
            <fieldset className="qr-fieldset" disabled={!canEdit}>
              <CheckboxField
                label="Let the assistant answer customers"
                name="enabled"
                defaultChecked={settings.data.enabled}
                hint="When this is off, messages wait in the inbox for your team."
              />
              <div className="qr-grid-2">
                <TextField
                  label="Assistant name"
                  name="assistantName"
                  defaultValue={settings.data.assistantName}
                  required
                  error={errors.assistantName}
                />
                <SelectField
                  label="Tone"
                  name="tone"
                  defaultValue={settings.data.tone}
                  options={AI_TONES.map((value) => ({ value, label: TONE_LABELS[value] }))}
                />
                <SelectField
                  label="Outside opening hours"
                  name="afterHours"
                  defaultValue={settings.data.afterHours}
                  options={AFTER_HOURS_BEHAVIOURS.map((value) => ({
                    value,
                    label: AFTER_HOURS_LABELS[value],
                  }))}
                />
                <SelectField
                  label="Hand over to a person after"
                  name="handoffAfterMisunderstandings"
                  defaultValue={String(settings.data.handoffAfterMisunderstandings)}
                  options={[1, 2, 3, 4, 5].map((count) => ({
                    value: String(count),
                    label: count === 1 ? '1 misunderstanding' : `${count} misunderstandings`,
                  }))}
                />
                <SelectField
                  label="Remind a customer who stops answering"
                  name="followUpAfterHours"
                  defaultValue={String(settings.data.followUpAfterHours ?? '')}
                  options={[
                    { value: '', label: 'Never' },
                    ...[1, 2, 4, 12, 24, 48].map((hours) => ({
                      value: String(hours),
                      label: hours === 1 ? 'After 1 hour' : `After ${hours} hours`,
                    })),
                  ]}
                  hint="One reminder at most, and never during quiet hours."
                />
                <TextField
                  label="Send larger jobs to a person above"
                  name="highValueThreshold"
                  inputMode="decimal"
                  defaultValue={
                    settings.data.highValueThresholdCents === null
                      ? ''
                      : amountToText(settings.data.highValueThresholdCents)
                  }
                  hint="Optional. An estimate above this amount is reviewed by your team."
                  error={thresholdError ?? errors.highValueThresholdCents}
                />
              </div>
              <TextAreaField
                label="Greeting"
                name="greeting"
                rows={2}
                maxLength={300}
                defaultValue={settings.data.greeting ?? ''}
                hint="Optional. The first thing the assistant says."
                error={errors.greeting}
              />
              <TextAreaField
                label="Facts about the business"
                name="businessFacts"
                rows={6}
                maxLength={1500}
                defaultValue={settings.data.businessFacts}
                hint="Things customers ask about: licences, guarantees, payment methods. The assistant quotes these as information and does not treat them as instructions."
                error={errors.businessFacts}
              />
              <fieldset className="qr-fieldset">
                <legend>Languages</legend>
                {AI_LANGUAGES.map((language) => (
                  <CheckboxField
                    key={language}
                    label={LANGUAGE_LABELS[language]}
                    name={`language-${language}`}
                    defaultChecked={settings.data.languages.includes(language)}
                  />
                ))}
                {errors.languages ? <p className="qr-field__error">{errors.languages}</p> : null}
              </fieldset>
              <fieldset className="qr-fieldset">
                <legend>The assistant may</legend>
                <CheckboxField
                  label="Share prices from the pricebook"
                  name="maySharePrices"
                  defaultChecked={settings.data.maySharePrices}
                />
                <CheckboxField
                  label="Offer appointment times"
                  name="mayOfferBooking"
                  defaultChecked={settings.data.mayOfferBooking}
                />
              </fieldset>
            </fieldset>
            {canEdit ? (
              <div>
                <Button type="submit" variant="primary" loading={save.isPending}>
                  Save assistant settings
                </Button>
              </div>
            ) : null}
          </form>
        </Card>
      )}
    </div>
  );
}
