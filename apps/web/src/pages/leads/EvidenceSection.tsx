import {
  ANALYSIS_STATUS_LABELS,
  EVIDENCE_CONTENT_TYPES,
  evidenceItemSchema,
  evidenceListSchema,
  evidenceRequestResponseSchema,
  evidenceSettingsResponseSchema,
  IMAGE_QUALITY_LABELS,
  OBSERVATION_KIND_LABELS,
  okResponseSchema,
  type EvidenceItem,
  type ImageAnalysis,
} from '@quotering/shared';
import {
  Alert,
  Badge,
  Button,
  Card,
  ConfirmButton,
  ErrorState,
  LoadingState,
  TextAreaField,
  TextField,
} from '@quotering/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState, type FormEvent } from 'react';
import { apiRequest, apiUpload } from '../../lib/api';
import { errorMessage, formValues } from '../../lib/forms';
import { formatDateTime, notSentReason } from '../../lib/format';
import { can } from '../../lib/session';
import { useTenantApi } from '../../lib/tenantApi';

const ACCEPT = EVIDENCE_CONTENT_TYPES.join(',');

/** What a photo shows, as the model or a reviewer put it. Never a diagnosis. */
function Reading({ reading }: { reading: ImageAnalysis }) {
  return (
    <div>
      <p>{reading.summary}</p>
      {reading.observations.length > 0 ? (
        <ul>
          {reading.observations.map((observation, index) => (
            <li key={index}>
              {OBSERVATION_KIND_LABELS[observation.kind]}: {observation.text} (
              {observation.certainty})
            </li>
          ))}
        </ul>
      ) : null}
      {reading.equipment ? (
        <p>
          Equipment:{' '}
          {[reading.equipment.type, reading.equipment.brand, reading.equipment.model]
            .filter(Boolean)
            .join(', ') || 'not readable'}
        </p>
      ) : null}
      {reading.quality !== 'good' ? (
        <p>Photo quality: {IMAGE_QUALITY_LABELS[reading.quality]}</p>
      ) : null}
    </div>
  );
}

function EvidenceRow({
  item,
  base,
  canReview,
  onChanged,
}: {
  item: EvidenceItem;
  base: string;
  canReview: boolean;
  onChanged: () => Promise<unknown>;
}) {
  const [reviewing, setReviewing] = useState(false);
  const review = useMutation({
    mutationFn: (body: { reviewed: ImageAnalysis | null; note: string | null }) =>
      apiRequest(`${base}/evidence/${item.id}/review`, {
        method: 'PUT',
        body,
        schema: evidenceItemSchema,
      }),
    onSuccess: () => {
      setReviewing(false);
      return onChanged();
    },
  });
  const remove = useMutation({
    mutationFn: () =>
      apiRequest(`${base}/evidence/${item.id}`, { method: 'DELETE', schema: okResponseSchema }),
    onSuccess: onChanged,
  });
  const name = item.originalName ?? (item.kind === 'image' ? 'Photo' : 'Video');
  const removed = item.url === null;
  const shown = item.reviewed ?? item.analysis;

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const values = formValues(event.currentTarget);
    const summary = (values.summary ?? '').trim();
    const start: ImageAnalysis = item.reviewed ??
      item.analysis ?? { quality: 'good', observations: [], equipment: null, summary: '' };
    review.mutate({
      reviewed: summary === '' ? null : { ...start, summary },
      note: (values.note ?? '').trim() || null,
    });
  };

  return (
    <li className="qr-stack">
      <div className="qr-row">
        <strong>{name}</strong>
        <Badge tone={item.source === 'customer_link' ? 'info' : 'neutral'}>
          {item.source === 'customer_link' ? 'From the customer' : 'Added by staff'}
        </Badge>
        {item.needsRetake ? <Badge tone="warning">Another photo is needed</Badge> : null}
        {item.reviewStatus === 'reviewed' ? <Badge tone="success">Reviewed</Badge> : null}
        {removed ? <Badge tone="neutral">File removed</Badge> : null}
      </div>
      {removed ? null : item.kind === 'image' && item.url ? (
        <a href={item.url} target="_blank" rel="noreferrer">
          <img
            src={item.url}
            alt={`${name}, added ${formatDateTime(item.createdAt)}`}
            style={{ maxWidth: '16rem', maxHeight: '12rem' }}
          />
          <span className="qr-visually-hidden"> (opens in a new tab)</span>
        </a>
      ) : item.url ? (
        <a className="qr-link" href={item.url} target="_blank" rel="noreferrer">
          Open the video<span className="qr-visually-hidden"> (opens in a new tab)</span>
        </a>
      ) : null}
      <p className="qr-muted">Added {formatDateTime(item.createdAt)}.</p>

      {item.kind === 'image' && !removed ? (
        item.reviewed ? (
          <div>
            <p>
              <strong>What it shows, confirmed by {item.reviewedByName ?? 'a team member'}</strong>
            </p>
            <Reading reading={item.reviewed} />
            {item.reviewNote ? <p className="qr-muted">Note: {item.reviewNote}</p> : null}
          </div>
        ) : item.reviewStatus === 'reviewed' ? (
          <p>
            {item.reviewedByName ?? 'A team member'} found nothing useful in this photo.
            {item.reviewNote ? ` Note: ${item.reviewNote}` : ''}
          </p>
        ) : item.analysis ? (
          <div>
            <p>
              <strong>Possible observations, not confirmed</strong>
            </p>
            <Reading reading={item.analysis} />
            <p className="qr-muted">
              A model described what is visible. It is not a diagnosis and nobody has checked it.
            </p>
          </div>
        ) : (
          <p className="qr-muted">{ANALYSIS_STATUS_LABELS[item.analysisStatus]}</p>
        )
      ) : null}

      {review.isError ? <Alert tone="danger">{errorMessage(review.error)}</Alert> : null}
      {remove.isError ? <Alert tone="danger">{errorMessage(remove.error)}</Alert> : null}
      {canReview && !removed ? (
        reviewing ? (
          <form className="qr-form" onSubmit={submit} noValidate>
            <TextAreaField
              label="What the photo shows"
              name="summary"
              rows={3}
              maxLength={500}
              defaultValue={shown?.summary ?? ''}
              hint="Describe only what is visible. Leave empty if the photo shows nothing useful. A diagnosis or a price does not belong here."
            />
            <TextField label="Note for the team" name="note" maxLength={500} />
            <div className="qr-row">
              <Button type="submit" variant="primary" loading={review.isPending}>
                Save the review
              </Button>
              <Button variant="ghost" onClick={() => setReviewing(false)}>
                Cancel
              </Button>
            </div>
          </form>
        ) : (
          <div className="qr-row">
            {item.kind === 'image' ? (
              <Button size="sm" onClick={() => setReviewing(true)}>
                {item.reviewStatus === 'reviewed' ? 'Change the review' : 'Review'}
              </Button>
            ) : null}
            <ConfirmButton
              question="Remove this file for good? A note that it existed is kept."
              confirmLabel="Remove"
              loading={remove.isPending}
              onConfirm={() => remove.mutate()}
            >
              Remove
            </ConfirmButton>
          </div>
        )
      ) : null}
    </li>
  );
}

/** A lead's photos and videos: see them, add one, ask the customer for more, review, remove. */
export function EvidenceSection({ leadId }: { leadId: string }) {
  const { membership, base, key } = useTenantApi();
  const queryClient = useQueryClient();
  const allowed = can(membership, 'evidence:read');
  const canAdd = can(membership, 'evidence:add');
  const canAsk = can(membership, 'leads:write');
  const canReview = can(membership, 'evidence:review');
  const input = useRef<HTMLInputElement>(null);
  const queryKey = key('leads', leadId, 'evidence');
  const refresh = () => queryClient.invalidateQueries({ queryKey });

  const list = useQuery({
    queryKey,
    enabled: allowed,
    queryFn: ({ signal }) =>
      apiRequest(`${base}/leads/${leadId}/evidence`, { schema: evidenceListSchema, signal }),
  });
  const upload = useMutation({
    mutationFn: (file: File) =>
      apiUpload(`${base}/leads/${leadId}/evidence`, file, { schema: evidenceItemSchema }),
    onSuccess: refresh,
    onSettled: () => {
      if (input.current) input.current.value = '';
    },
  });
  const ask = useMutation({
    mutationFn: (note: string | null) =>
      apiRequest(`${base}/evidence-requests`, {
        method: 'POST',
        body: { leadId, note },
        schema: evidenceRequestResponseSchema,
      }),
  });

  if (!allowed) return null;
  const askSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    ask.mutate((formValues(event.currentTarget).note ?? '').trim() || null);
  };

  return (
    <Card title="Photos and videos">
      <div className="qr-stack">
        {list.isPending ? (
          <LoadingState label="Loading photos" />
        ) : list.isError ? (
          <ErrorState
            title="Photos could not be loaded"
            action={<Button onClick={() => void list.refetch()}>Try again</Button>}
          />
        ) : list.data.items.length === 0 ? (
          <p className="qr-muted">
            {canAsk
              ? 'Nothing yet. Add a photo, or ask the customer to send some.'
              : 'Nothing yet.'}
          </p>
        ) : (
          <ul className="qr-stack" style={{ listStyle: 'none', padding: 0 }}>
            {list.data.items.map((item) => (
              <EvidenceRow
                key={item.id}
                item={item}
                base={base}
                canReview={canReview}
                onChanged={refresh}
              />
            ))}
          </ul>
        )}

        {canAdd ? (
          <>
            {upload.isError ? <Alert tone="danger">{errorMessage(upload.error)}</Alert> : null}
            {upload.isSuccess ? (
              <Alert tone={upload.data.needsRetake ? 'warning' : 'success'}>
                {upload.data.needsRetake
                  ? 'Added, but the photo is too small to make out. A larger one is needed.'
                  : 'Added.'}
              </Alert>
            ) : null}
            <div className="qr-field">
              <label className="qr-field__label" htmlFor={`evidence-file-${leadId}`}>
                Add a photo or video
              </label>
              <input
                ref={input}
                id={`evidence-file-${leadId}`}
                type="file"
                accept={ACCEPT}
                disabled={upload.isPending}
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file) upload.mutate(file);
                }}
              />
              <p className="qr-field__hint">
                JPEG, PNG or WebP photos up to 10 MB; MP4 or MOV videos up to 50 MB.
                {upload.isPending ? ' Uploading…' : ''}
              </p>
            </div>
          </>
        ) : null}
        {canAsk ? (
          <form className="qr-form" onSubmit={askSubmit} noValidate>
            {ask.isError ? <Alert tone="danger">{errorMessage(ask.error)}</Alert> : null}
            {ask.isSuccess ? (
              <Alert tone="success" title="The upload link is ready">
                <p>
                  {ask.data.delivery === 'queued'
                    ? 'A text with the link is on its way to the customer.'
                    : ask.data.delivery === 'blocked'
                      ? `No text was sent: ${notSentReason(ask.data.blockedReason)}. Pass the link on yourself.`
                      : 'No text was sent: there is no number to text from or to. Pass the link on yourself.'}
                </p>
                <p>
                  The link, shown only now: <code>{ask.data.link}</code>
                </p>
                <p>It works until {formatDateTime(ask.data.expiresAt)}.</p>
              </Alert>
            ) : null}
            <TextField
              label="Ask the customer for photos"
              name="note"
              maxLength={300}
              placeholder="For example: the label on the side of the unit"
              hint="Optional: what to photograph. The customer gets a link to send photos through."
            />
            <div>
              <Button type="submit" loading={ask.isPending}>
                Make an upload link
              </Button>
            </div>
          </form>
        ) : null}
      </div>
    </Card>
  );
}

/** How long customers' photos and videos are kept. */
export function EvidenceSettingsCard() {
  const { membership, base, key } = useTenantApi();
  const queryClient = useQueryClient();
  const allowed = can(membership, 'settings:read');
  const canEdit = can(membership, 'settings:write');
  const settings = useQuery({
    queryKey: key('evidence-settings'),
    enabled: allowed,
    queryFn: ({ signal }) =>
      apiRequest(`${base}/evidence-settings`, { schema: evidenceSettingsResponseSchema, signal }),
  });
  const save = useMutation({
    mutationFn: (retentionDays: number | null) =>
      apiRequest(`${base}/evidence-settings`, {
        method: 'PUT',
        body: { retentionDays },
        schema: evidenceSettingsResponseSchema,
      }),
    onSuccess: (data) => queryClient.setQueryData(key('evidence-settings'), data),
  });
  if (!allowed) return null;
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const days = (formValues(event.currentTarget).retentionDays ?? '').trim();
    save.mutate(days === '' ? null : Number(days));
  };

  return (
    <Card title="Photos and videos">
      {settings.isPending ? (
        <LoadingState label="Loading" />
      ) : settings.isError ? (
        <ErrorState title="This setting could not be loaded" />
      ) : (
        <form className="qr-form" onSubmit={submit} noValidate>
          {save.isError ? <Alert tone="danger">{errorMessage(save.error)}</Alert> : null}
          {save.isSuccess ? <Alert tone="success">Saved.</Alert> : null}
          <fieldset className="qr-fieldset" disabled={!canEdit}>
            <TextField
              label="Remove customers' photos and videos after (days)"
              name="retentionDays"
              type="number"
              min={30}
              max={3650}
              defaultValue={settings.data.retentionDays ?? ''}
              hint="Between 30 and 3650. Leave empty to keep files until someone removes them. Removal cannot be undone."
            />
          </fieldset>
          {canEdit ? (
            <div>
              <Button type="submit" loading={save.isPending}>
                Save
              </Button>
            </div>
          ) : null}
        </form>
      )}
    </Card>
  );
}
