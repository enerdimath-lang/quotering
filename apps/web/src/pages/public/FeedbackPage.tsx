import { publicFeedbackPageSchema } from '@quotering/shared';
import { Alert, Button, Card, ErrorState, LoadingState, TextAreaField } from '@quotering/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useParams, useSearchParams } from 'react-router';
import { apiRequest } from '../../lib/api';
import { errorMessage } from '../../lib/forms';

const RATINGS = [1, 2, 3, 4, 5] as const;

/** A link to the business's review page. Shown to everyone, whatever they answered. */
function ReviewLink({ url }: { url: string | null }) {
  if (!url) return null;
  return (
    <p>
      <a className="qr-link" href={url} rel="noopener noreferrer" target="_blank">
        Leave a public review<span className="qr-visually-hidden"> (opens in a new tab)</span>
      </a>
    </p>
  );
}

/** The customer's page for telling the business how a visit went. The link is the permission. */
export function FeedbackPage() {
  const { slug = '', token = '' } = useParams();
  const queryClient = useQueryClient();
  const headers = { 'x-link-token': token };
  const path = `/api/v1/public/b/${slug}/feedback`;
  const [rating, setRating] = useState<number | null>(null);
  const [comment, setComment] = useState('');
  const page = useQuery({
    queryKey: ['feedback', slug, token],
    retry: false,
    queryFn: ({ signal }) =>
      apiRequest(path, { schema: publicFeedbackPageSchema, headers, signal }),
  });
  const submit = useMutation({
    mutationFn: () =>
      apiRequest(path, {
        method: 'POST',
        body: { rating, comment },
        headers,
        schema: publicFeedbackPageSchema,
      }),
    onSuccess: (data) => queryClient.setQueryData(['feedback', slug, token], data),
  });

  return (
    <main className="qr-auth" id="main-content">
      <div className="qr-auth__panel">
        {page.isPending ? (
          <LoadingState label="Loading" />
        ) : page.isError ? (
          <ErrorState title="This link does not work" description="It may have been mistyped." />
        ) : (
          <Card>
            <div className="qr-stack">
              <h1 className="qr-auth__title">{page.data.businessName}</h1>
              {page.data.answered ? (
                <p role="status">Thank you for telling us how it went.</p>
              ) : (
                <form
                  className="qr-stack"
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (rating !== null) submit.mutate();
                  }}
                >
                  <fieldset className="qr-fieldset">
                    <legend>How did the visit go?</legend>
                    <div className="qr-row">
                      {RATINGS.map((value) => (
                        <label key={value} className="qr-check">
                          <input
                            type="radio"
                            aria-describedby="rating-scale"
                            name="rating"
                            value={value}
                            checked={rating === value}
                            onChange={() => setRating(value)}
                          />{' '}
                          {value}
                        </label>
                      ))}
                    </div>
                    <p className="qr-muted" id="rating-scale">
                      1 is poor, 5 is excellent.
                    </p>
                  </fieldset>
                  <TextAreaField
                    label="Anything you want to tell us (optional)"
                    value={comment}
                    maxLength={1000}
                    onChange={(event) => setComment(event.target.value)}
                  />
                  {submit.isError ? (
                    <Alert tone="danger">{errorMessage(submit.error)}</Alert>
                  ) : null}
                  <div>
                    <Button
                      type="submit"
                      variant="primary"
                      disabled={rating === null}
                      loading={submit.isPending}
                    >
                      Send
                    </Button>
                  </div>
                </form>
              )}
              <ReviewLink url={page.data.reviewUrl} />
            </div>
          </Card>
        )}
      </div>
    </main>
  );
}

/**
 * Where Stripe sends a customer back to. It changes nothing: a payment is confirmed only by
 * Stripe's own signed notification to QuoteRing.
 */
export function PaymentDonePage() {
  const [search] = useSearchParams();
  const cancelled = search.get('cancelled') === '1';
  return (
    <main className="qr-auth" id="main-content">
      <div className="qr-auth__panel">
        <Card>
          <h1 className="qr-auth__title">{cancelled ? 'Payment not made' : 'Thank you'}</h1>
          <p>
            {cancelled
              ? 'Nothing was charged. You can use the link in your message again while it is open.'
              : 'Stripe is confirming your payment. The business will see it as soon as Stripe confirms it.'}
          </p>
        </Card>
      </div>
    </main>
  );
}
