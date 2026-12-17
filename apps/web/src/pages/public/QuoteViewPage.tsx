import {
  EVIDENCE_CONTENT_TYPES,
  publicQuoteSchema,
  publicUploadPageSchema,
  publicUploadResponseSchema,
} from '@quotering/shared';
import { Alert, Button, ErrorState, LoadingState, TextAreaField } from '@quotering/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useParams } from 'react-router';
import { ApiError, apiRequest, apiUpload } from '../../lib/api';
import { errorMessage } from '../../lib/forms';
import { formatDate } from '../../lib/format';
import { VersionTable } from '../quotes/QuotePage';

function Frame({ children }: { children: ReactNode }) {
  return (
    <div className="qr-auth">
      <main id="main-content" className="qr-auth__panel">
        {children}
      </main>
    </div>
  );
}

/** The link's last part opens the page. It is sent in a header, never in an API address. */
const tokenHeader = (token: string) => ({ 'x-link-token': token });

function LinkProblem({ error, retry }: { error: unknown; retry: () => void }) {
  const gone = error instanceof ApiError && (error.status === 404 || error.status === 400);
  return (
    <Frame>
      <ErrorState
        title={gone ? 'This link does not work any more' : 'This page could not be loaded'}
        description={
          gone
            ? 'It may have run out or been replaced. Ask the business for a new one.'
            : 'Check your connection and try again in a moment.'
        }
        action={gone ? undefined : <Button onClick={retry}>Try again</Button>}
      />
    </Frame>
  );
}

/** A customer's page for one quote, at /q/:slug/:token. No account is needed. */
export function QuoteViewPage() {
  const { slug = '', token = '' } = useParams();
  const queryClient = useQueryClient();
  const [declining, setDeclining] = useState(false);
  const [reason, setReason] = useState('');
  const path = `/api/v1/public/b/${encodeURIComponent(slug)}/quote`;

  const quote = useQuery({
    queryKey: ['public-quote', slug, token],
    queryFn: ({ signal }) =>
      apiRequest(path, { schema: publicQuoteSchema, signal, headers: tokenHeader(token) }),
    retry: false,
  });
  const businessName = quote.data?.businessName;
  useEffect(() => {
    if (businessName) document.title = `Your quote from ${businessName}`;
  }, [businessName]);
  const decide = useMutation({
    mutationFn: (body: { decision: 'accept' | 'reject'; reason?: string | null }) =>
      apiRequest(`${path}/decision`, {
        method: 'POST',
        body,
        schema: publicQuoteSchema,
        headers: tokenHeader(token),
      }),
    onSuccess: (data) => queryClient.setQueryData(['public-quote', slug, token], data),
  });

  if (quote.isPending) {
    return (
      <Frame>
        <LoadingState label="Loading your quote" />
      </Frame>
    );
  }
  if (quote.isError) return <LinkProblem error={quote.error} retry={() => void quote.refetch()} />;
  const data = quote.data;

  return (
    <Frame>
      <h1 className="qr-auth__title">
        Quote {data.number} from {data.businessName}
      </h1>
      <div className="qr-stack">
        <p>For {data.customerName}.</p>
        <VersionTable version={data} currency={data.currency} caption={`Quote ${data.number}`} />
        {data.notes ? <p>{data.notes}</p> : null}
        {decide.isError ? <Alert tone="danger">{errorMessage(decide.error)}</Alert> : null}

        {data.status === 'accepted' ? (
          <Alert tone="success" title="You accepted this quote">
            {data.businessName} has been told and will be in touch to arrange the work.
          </Alert>
        ) : data.status === 'rejected' ? (
          <Alert tone="info" title="You declined this quote">
            {data.businessName} has been told. If you change your mind, contact them directly.
          </Alert>
        ) : data.status === 'expired' ? (
          <Alert tone="warning" title="This quote has run out">
            Ask {data.businessName} to send it again if you still want the work done.
          </Alert>
        ) : (
          <>
            {data.validUntil ? (
              <p className="qr-muted">This quote is open until {formatDate(data.validUntil)}.</p>
            ) : null}
            {declining ? (
              <div className="qr-stack">
                <TextAreaField
                  label="Why are you declining? (optional)"
                  value={reason}
                  maxLength={300}
                  rows={3}
                  onChange={(event) => setReason(event.target.value)}
                />
                <div className="qr-row">
                  <Button
                    variant="danger"
                    loading={decide.isPending}
                    onClick={() =>
                      decide.mutate({ decision: 'reject', reason: reason.trim() || null })
                    }
                  >
                    Decline the quote
                  </Button>
                  <Button variant="ghost" onClick={() => setDeclining(false)}>
                    Go back
                  </Button>
                </div>
              </div>
            ) : (
              <div className="qr-row">
                <Button
                  variant="primary"
                  loading={decide.isPending}
                  onClick={() => decide.mutate({ decision: 'accept' })}
                >
                  Accept this quote
                </Button>
                <Button onClick={() => setDeclining(true)}>Decline</Button>
              </div>
            )}
          </>
        )}
      </div>
    </Frame>
  );
}

/** A customer's page for sending photos, at /u/:slug/:token. No account is needed. */
export function UploadPage() {
  const { slug = '', token = '' } = useParams();
  const input = useRef<HTMLInputElement>(null);
  const [sentCount, setSentCount] = useState(0);
  const path = `/api/v1/public/b/${encodeURIComponent(slug)}/upload`;

  const page = useQuery({
    queryKey: ['public-upload', slug, token],
    queryFn: ({ signal }) =>
      apiRequest(path, { schema: publicUploadPageSchema, signal, headers: tokenHeader(token) }),
    retry: false,
  });
  const businessName = page.data?.businessName;
  useEffect(() => {
    if (businessName) document.title = `Send photos to ${businessName}`;
  }, [businessName]);
  const upload = useMutation({
    mutationFn: (file: File) =>
      apiUpload(path, file, { schema: publicUploadResponseSchema, headers: tokenHeader(token) }),
    onSuccess: () => setSentCount((count) => count + 1),
    onSettled: () => {
      if (input.current) input.current.value = '';
    },
  });

  if (page.isPending) {
    return (
      <Frame>
        <LoadingState label="Loading" />
      </Frame>
    );
  }
  if (page.isError) return <LinkProblem error={page.error} retry={() => void page.refetch()} />;
  const remaining = upload.data?.remaining ?? page.data.remaining;

  return (
    <Frame>
      <h1 className="qr-auth__title">Send photos to {page.data.businessName}</h1>
      <div className="qr-stack">
        <p>
          Photos help {page.data.businessName} prepare for your job. Only they will see what you
          send.
        </p>
        {page.data.note ? (
          <Alert tone="info" title="What to photograph">
            {page.data.note}
          </Alert>
        ) : null}
        {upload.isError ? <Alert tone="danger">{errorMessage(upload.error)}</Alert> : null}
        {upload.isSuccess ? (
          <Alert tone={upload.data.needsRetake ? 'warning' : 'success'}>
            {upload.data.needsRetake
              ? 'We got it, but the photo is too small to make out. Please send a larger or closer one.'
              : sentCount === 1
                ? 'Thank you, your file has arrived.'
                : `Thank you, ${sentCount} files have arrived.`}
          </Alert>
        ) : null}
        {remaining > 0 ? (
          <div className="qr-field">
            <label className="qr-field__label" htmlFor="public-upload-file">
              Choose a photo or video
            </label>
            <input
              ref={input}
              id="public-upload-file"
              type="file"
              accept={EVIDENCE_CONTENT_TYPES.join(',')}
              disabled={upload.isPending}
              onChange={(event) => {
                const file = event.target.files?.[0];
                if (file) upload.mutate(file);
              }}
            />
            <p className="qr-field__hint">
              JPEG, PNG or WebP photos up to 10 MB; MP4 or MOV videos up to 50 MB. You can send{' '}
              {remaining} more. {upload.isPending ? 'Uploading…' : ''}
            </p>
          </div>
        ) : (
          <Alert tone="info">
            This link has taken all the files it can. Ask {page.data.businessName} for a new one if
            you need to send more.
          </Alert>
        )}
        <p className="qr-muted">This link works until {formatDate(page.data.expiresAt)}.</p>
      </div>
    </Frame>
  );
}
