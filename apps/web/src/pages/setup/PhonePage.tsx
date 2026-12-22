import {
  CHANNEL_LABELS,
  okResponseSchema,
  phoneNumberListSchema,
  phoneNumberSchema,
  recoverySettingsResponseSchema,
  suppressionListSchema,
  suppressionSchema,
  type PhoneNumber,
} from '@quotering/shared';
import {
  Alert,
  Badge,
  Button,
  Card,
  CheckboxField,
  ConfirmButton,
  EmptyState,
  ErrorState,
  LoadingState,
  PageHeader,
  Table,
  TextAreaField,
  TextField,
} from '@quotering/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { apiRequest } from '../../lib/api';
import { errorMessage, fieldErrors, formValues } from '../../lib/forms';
import { formatDateTime } from '../../lib/format';
import { can, NoAccess } from '../../lib/session';
import { splitList, useTenantApi } from '../../lib/tenantApi';

const okSchema = okResponseSchema;

/** Business phone numbers, the reply sent after a missed call, and customers who opted out. */
export function PhonePage() {
  const { membership } = useTenantApi();
  const seesNumbers = can(membership, 'integrations:read');
  const seesReplies = can(membership, 'settings:read');
  const seesOptOuts = can(membership, 'conversations:read');
  if (!seesNumbers && !seesReplies && !seesOptOuts) return <NoAccess />;
  return (
    <div className="qr-stack">
      <PageHeader
        title="Phone and text replies"
        description="The numbers customers call, what they are sent when nobody answers, and who has asked not to be messaged."
      />
      {seesNumbers ? <NumbersCard /> : null}
      {seesReplies ? <RepliesCard /> : null}
      {seesOptOuts ? <OptOutsCard /> : null}
    </div>
  );
}

function numberBody(values: Record<string, string>) {
  return {
    label: values.label ?? '',
    forwardTo: values.forwardTo ?? '',
    smsEnabled: values.smsEnabled === 'on',
    voiceEnabled: values.voiceEnabled === 'on',
  };
}

function NumbersCard() {
  const { membership, base, key } = useTenantApi();
  const queryClient = useQueryClient();
  const canManage = can(membership, 'integrations:manage');
  const [editing, setEditing] = useState<string | null>(null);

  const numbers = useQuery({
    queryKey: key('phone-numbers'),
    queryFn: ({ signal }) =>
      apiRequest(`${base}/phone-numbers`, { schema: phoneNumberListSchema, signal }),
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey: key('phone-numbers') });
  const add = useMutation({
    mutationFn: (values: Record<string, string>) =>
      apiRequest(`${base}/phone-numbers`, {
        method: 'POST',
        body: { number: values.number ?? '', ...numberBody(values) },
        schema: phoneNumberSchema,
      }),
    onSuccess: refresh,
  });
  const update = useMutation({
    mutationFn: (input: { id: string; values: Record<string, string> }) =>
      apiRequest(`${base}/phone-numbers/${input.id}`, {
        method: 'PUT',
        body: numberBody(input.values),
        schema: phoneNumberSchema,
      }),
    onSuccess: async () => {
      setEditing(null);
      await refresh();
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) =>
      apiRequest(`${base}/phone-numbers/${id}`, { method: 'DELETE', schema: okSchema }),
    onSuccess: refresh,
  });

  const submitAdd = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    add.mutate(formValues(form), { onSuccess: () => form.reset() });
  };
  const addErrors = fieldErrors(add.error);
  const updateErrors = fieldErrors(update.error);

  const describe = (number: PhoneNumber) =>
    [
      number.voiceEnabled
        ? number.forwardTo
          ? `Calls ring ${number.forwardTo}`
          : 'Calls are not forwarded'
        : 'Calls off',
      number.smsEnabled ? 'Texts on' : 'Texts off',
    ].join(' · ');

  return (
    <Card title="Business numbers">
      {numbers.isPending ? (
        <LoadingState label="Loading numbers" />
      ) : numbers.isError ? (
        <ErrorState
          title="Numbers could not be loaded"
          action={<Button onClick={() => void numbers.refetch()}>Try again</Button>}
        />
      ) : (
        <div className="qr-stack">
          {remove.isError ? <Alert tone="danger">{errorMessage(remove.error)}</Alert> : null}
          {numbers.data.items.some((number) => !number.approved) ? (
            <Alert tone="info" title="A number is waiting for approval">
              <p>
                QuoteRing checks that a new number is yours. Calls and texts start working once it
                is approved.
              </p>
            </Alert>
          ) : null}
          {numbers.data.items.length === 0 ? (
            <EmptyState
              title="No numbers yet"
              description="Add the number you bought from your telephone provider. Customers call and text this number."
            />
          ) : (
            <Table caption="Business numbers" columns={['Number', 'Name', 'Set up', 'Actions']}>
              {numbers.data.items.map((number) => (
                <tr key={number.id}>
                  <td>{number.number}</td>
                  <td>{number.label}</td>
                  <td>
                    {describe(number)}
                    {number.approved ? null : (
                      <div>
                        <Badge tone="warning">Waiting for approval</Badge>
                      </div>
                    )}
                  </td>
                  <td>
                    {canManage ? (
                      <div className="qr-row">
                        <Button
                          aria-label={`Change ${number.label}`}
                          onClick={() => setEditing(editing === number.id ? null : number.id)}
                        >
                          {editing === number.id ? 'Close' : 'Change'}
                        </Button>
                        <ConfirmButton
                          label={`Remove ${number.label}`}
                          question={`Remove ${number.number}? Calls and texts to it will no longer reach QuoteRing.`}
                          confirmLabel="Remove number"
                          variant="danger"
                          loading={remove.isPending && remove.variables === number.id}
                          onConfirm={() => remove.mutate(number.id)}
                        >
                          Remove
                        </ConfirmButton>
                      </div>
                    ) : null}
                  </td>
                </tr>
              ))}
            </Table>
          )}

          {numbers.data.items
            .filter((number) => canManage && number.id === editing)
            .map((number) => (
              <form
                key={number.id}
                className="qr-form"
                noValidate
                aria-label={`Change ${number.label}`}
                onSubmit={(event) => {
                  event.preventDefault();
                  update.mutate({ id: number.id, values: formValues(event.currentTarget) });
                }}
              >
                {update.isError ? <Alert tone="danger">{errorMessage(update.error)}</Alert> : null}
                <div className="qr-grid-2">
                  <TextField
                    label="Name"
                    name="label"
                    required
                    defaultValue={number.label}
                    error={updateErrors.label}
                  />
                  <TextField
                    label="Ring this phone"
                    name="forwardTo"
                    type="tel"
                    defaultValue={number.forwardTo ?? ''}
                    hint="Your own phone, with country code. Leave empty to not forward calls."
                    error={updateErrors.forwardTo}
                  />
                </div>
                <CheckboxField
                  label="Take calls on this number"
                  name="voiceEnabled"
                  defaultChecked={number.voiceEnabled}
                />
                <CheckboxField
                  label="Send and receive texts on this number"
                  name="smsEnabled"
                  defaultChecked={number.smsEnabled}
                />
                <div>
                  <Button type="submit" variant="primary" loading={update.isPending}>
                    Save number
                  </Button>
                </div>
              </form>
            ))}

          {numbers.data.webhooks && numbers.data.items.length > 0 ? (
            <details>
              <summary>Addresses to enter at your telephone provider</summary>
              <dl className="qr-details">
                <dt>When a call comes in</dt>
                <dd>
                  <code>{numbers.data.webhooks.voice}</code>
                </dd>
                <dt>When the call status changes</dt>
                <dd>
                  <code>{numbers.data.webhooks.status}</code>
                </dd>
                <dt>When a message comes in</dt>
                <dd>
                  <code>{numbers.data.webhooks.sms}</code>
                </dd>
              </dl>
            </details>
          ) : null}

          {canManage ? (
            <form className="qr-form" onSubmit={submitAdd} noValidate aria-label="Add a number">
              <h3>Add a number</h3>
              {add.isError && Object.keys(addErrors).length === 0 ? (
                <Alert tone="danger">{errorMessage(add.error)}</Alert>
              ) : null}
              <div className="qr-grid-2">
                <TextField
                  label="Business number"
                  name="number"
                  type="tel"
                  required
                  hint="With country code, for example +1 415 555 0100."
                  error={addErrors.number}
                />
                <TextField
                  label="Name"
                  name="label"
                  required
                  defaultValue="Main line"
                  error={addErrors.label}
                />
                <TextField
                  label="Ring this phone"
                  name="forwardTo"
                  type="tel"
                  hint="Your own phone. A call nobody picks up there counts as missed."
                  error={addErrors.forwardTo}
                />
              </div>
              <CheckboxField label="Take calls on this number" name="voiceEnabled" defaultChecked />
              <CheckboxField
                label="Send and receive texts on this number"
                name="smsEnabled"
                defaultChecked
              />
              <div>
                <Button type="submit" variant="primary" loading={add.isPending}>
                  Add number
                </Button>
              </div>
            </form>
          ) : null}
        </div>
      )}
    </Card>
  );
}

function RepliesCard() {
  const { membership, base, key } = useTenantApi();
  const queryClient = useQueryClient();
  const canEdit = can(membership, 'settings:write');
  const settings = useQuery({
    queryKey: key('recovery-settings'),
    queryFn: ({ signal }) =>
      apiRequest(`${base}/recovery-settings`, { schema: recoverySettingsResponseSchema, signal }),
  });
  const save = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      apiRequest(`${base}/recovery-settings`, {
        method: 'PUT',
        body,
        schema: recoverySettingsResponseSchema,
      }),
    onSuccess: (data) => queryClient.setQueryData(key('recovery-settings'), data),
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const values = formValues(event.currentTarget);
    save.mutate({
      enabled: values.enabled === 'on',
      replyAfterHours: values.replyAfterHours === 'on',
      respectQuietHours: values.respectQuietHours === 'on',
      screenCalls: values.screenCalls === 'on',
      missedCallTemplate: values.missedCallTemplate ?? '',
      afterHoursTemplate: values.afterHoursTemplate ?? '',
      ringSeconds: Number(values.ringSeconds),
      testRecipients: splitList(values.testRecipients ?? ''),
    });
  };
  const errors = fieldErrors(save.error);

  return (
    <Card title="When a call is missed">
      {settings.isPending ? (
        <LoadingState label="Loading reply settings" />
      ) : settings.isError ? (
        <ErrorState
          title="Reply settings could not be loaded"
          action={<Button onClick={() => void settings.refetch()}>Try again</Button>}
        />
      ) : (
        <form className="qr-form" onSubmit={submit} noValidate>
          {save.isError ? <Alert tone="danger">{errorMessage(save.error)}</Alert> : null}
          {save.isSuccess ? <Alert tone="success">Saved.</Alert> : null}
          {settings.data.availableChannels.length === 0 ? (
            <Alert tone="warning" title="Text replies are not available yet">
              <p>
                Automatic replies are not offered for your country yet, or your country is not set
                in Business details. Missed calls are still recorded as leads.
              </p>
            </Alert>
          ) : null}
          <fieldset className="qr-fieldset" disabled={!canEdit}>
            <CheckboxField
              label="Text the caller when a call is missed"
              name="enabled"
              defaultChecked={settings.data.enabled}
              hint="Every missed call becomes a lead whether or not a text is sent."
            />
            <TextField
              label="Seconds your phone rings before the call counts as missed"
              name="ringSeconds"
              type="number"
              min={10}
              max={45}
              defaultValue={settings.data.ringSeconds}
              error={errors.ringSeconds}
            />
            <CheckboxField
              label="Press 1 to take a forwarded call"
              name="screenCalls"
              defaultChecked={settings.data.screenCalls}
              hint="Keeps your voicemail from answering customers. Without it, a call your voicemail takes counts as answered and gets no text."
            />
            <TextAreaField
              label="Text sent when you are open"
              name="missedCallTemplate"
              rows={3}
              maxLength={260}
              defaultValue={settings.data.missedCallTemplate}
              hint='Write {business} where your business name should appear. "Reply STOP to opt out." is added for you.'
              error={errors.missedCallTemplate}
            />
            <CheckboxField
              label="Also text callers when you are closed"
              name="replyAfterHours"
              defaultChecked={settings.data.replyAfterHours}
            />
            <TextAreaField
              label="Text sent when you are closed"
              name="afterHoursTemplate"
              rows={3}
              maxLength={260}
              defaultValue={settings.data.afterHoursTemplate}
              error={errors.afterHoursTemplate}
            />
            <CheckboxField
              label={`Do not text between ${settings.data.quietHours.start} and ${settings.data.quietHours.end}`}
              name="respectQuietHours"
              defaultChecked={settings.data.respectQuietHours}
              hint="A call missed during these hours still becomes a lead, and the caller is texted when they end."
            />
            <TextField
              label="Test numbers"
              name="testRecipients"
              defaultValue={settings.data.testRecipients.join(', ')}
              hint="While your business is in test mode, texts go only to these numbers. Separate with commas."
              error={errors.testRecipients}
            />
          </fieldset>
          {canEdit ? (
            <div>
              <Button type="submit" variant="primary" loading={save.isPending}>
                Save reply settings
              </Button>
            </div>
          ) : null}
        </form>
      )}
    </Card>
  );
}

function OptOutsCard() {
  const { membership, base, key } = useTenantApi();
  const queryClient = useQueryClient();
  const canEdit = can(membership, 'conversations:write');
  const list = useQuery({
    queryKey: key('suppressions'),
    queryFn: ({ signal }) =>
      apiRequest(`${base}/suppressions`, { schema: suppressionListSchema, signal }),
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey: key('suppressions') });
  const add = useMutation({
    mutationFn: (address: string) =>
      apiRequest(`${base}/suppressions`, {
        method: 'POST',
        body: { address },
        schema: suppressionSchema,
      }),
    onSuccess: refresh,
  });
  const remove = useMutation({
    mutationFn: (id: string) =>
      apiRequest(`${base}/suppressions/${id}`, { method: 'DELETE', schema: okSchema }),
    onSuccess: refresh,
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    add.mutate(formValues(form).address ?? '', { onSuccess: () => form.reset() });
  };
  const errors = fieldErrors(add.error);

  return (
    <Card title="Customers who opted out">
      {list.isPending ? (
        <LoadingState label="Loading opt-outs" />
      ) : list.isError ? (
        <ErrorState
          title="Opt-outs could not be loaded"
          action={<Button onClick={() => void list.refetch()}>Try again</Button>}
        />
      ) : (
        <div className="qr-stack">
          <p className="qr-muted">
            These numbers get no automatic messages. A customer who texts STOP is added here, and
            only they can undo it, by texting START.
          </p>
          {remove.isError ? <Alert tone="danger">{errorMessage(remove.error)}</Alert> : null}
          {list.data.items.length === 0 ? (
            <EmptyState title="Nobody has opted out" />
          ) : (
            <Table caption="Opt-outs" columns={['Number', 'Channel', 'How', 'Since', 'Actions']}>
              {list.data.items.map((item) => (
                <tr key={item.id}>
                  <td>{item.address}</td>
                  <td>{CHANNEL_LABELS[item.channel]}</td>
                  <td>
                    {item.reason === 'stop_keyword' ? (
                      <Badge tone="warning">Texted STOP</Badge>
                    ) : (
                      <Badge>Added by your team</Badge>
                    )}
                  </td>
                  <td>{formatDateTime(item.createdAt)}</td>
                  <td>
                    {canEdit && item.reason === 'manual' ? (
                      <ConfirmButton
                        label={`Remove opt-out for ${item.address}`}
                        question={`Allow messages to ${item.address} again?`}
                        confirmLabel="Allow messages"
                        loading={remove.isPending && remove.variables === item.id}
                        onConfirm={() => remove.mutate(item.id)}
                      >
                        Remove
                      </ConfirmButton>
                    ) : null}
                  </td>
                </tr>
              ))}
            </Table>
          )}
          {canEdit ? (
            <form className="qr-form" onSubmit={submit} noValidate aria-label="Add an opt-out">
              {add.isError && !errors.address ? (
                <Alert tone="danger">{errorMessage(add.error)}</Alert>
              ) : null}
              <TextField
                label="Number that asked not to be messaged"
                name="address"
                type="tel"
                required
                hint="With country code."
                error={errors.address}
              />
              <div>
                <Button type="submit" loading={add.isPending}>
                  Add opt-out
                </Button>
              </div>
            </form>
          ) : null}
        </div>
      )}
    </Card>
  );
}
