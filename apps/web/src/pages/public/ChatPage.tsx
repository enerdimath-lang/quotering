import {
  chatStartResponseSchema,
  chatStateSchema,
  HONEYPOT_FIELD,
  MAX_MESSAGE_LENGTH,
  publicRequestFormSchema,
} from '@quotering/shared';
import {
  Alert,
  Button,
  CheckboxField,
  ErrorState,
  LoadingState,
  TextAreaField,
  TextField,
} from '@quotering/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useParams } from 'react-router';
import type { z } from 'zod';
import { ApiError, apiRequest } from '../../lib/api';
import { errorMessage, fieldErrors, formValues } from '../../lib/forms';

type ChatState = z.infer<typeof chatStateSchema>;

/** How often an open chat asks for new messages. */
export const CHAT_REFRESH_MS = 4_000;

function newKey(prefix: string): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return `${prefix}_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

const storageKey = (slug: string) => `qr-chat:${slug}`;
/** The chat's access token lives in this tab only, and is gone when the tab closes. */
function readToken(slug: string): string | null {
  try {
    return window.sessionStorage.getItem(storageKey(slug));
  } catch {
    return null;
  }
}
function writeToken(slug: string, token: string | null): void {
  try {
    if (token) window.sessionStorage.setItem(storageKey(slug), token);
    else window.sessionStorage.removeItem(storageKey(slug));
  } catch {
    // Without storage the chat still works until the page is reloaded.
  }
}

/** The public chat page of one business, at /c/:slug. It needs no account. */
export function ChatPage() {
  const { slug = '' } = useParams();
  const queryClient = useQueryClient();
  const url = `/api/v1/public/b/${encodeURIComponent(slug)}`;
  const [token, setToken] = useState(() => readToken(slug));
  const [shownAt] = useState(() => Date.now());
  const [startKey] = useState(() => newKey('chat'));
  const [consentMissing, setConsentMissing] = useState(false);
  const composer = useRef<HTMLFormElement>(null);
  const chatKey = ['public-chat', slug, token];

  const business = useQuery({
    queryKey: ['public-form', slug],
    queryFn: ({ signal }) =>
      apiRequest(`${url}/request-form`, { schema: publicRequestFormSchema, signal }),
    retry: false,
  });
  const businessName = business.data?.businessName;
  useEffect(() => {
    if (businessName) document.title = `Chat with ${businessName}`;
  }, [businessName]);

  const chat = useQuery<ChatState>({
    queryKey: chatKey,
    enabled: token !== null,
    refetchInterval: (query) => (query.state.data?.open === false ? false : CHAT_REFRESH_MS),
    retry: false,
    queryFn: async ({ signal }) => {
      try {
        return await apiRequest(`${url}/chat/messages`, {
          schema: chatStateSchema,
          signal,
          headers: { 'x-chat-token': token ?? '' },
        });
      } catch (error) {
        // A token the server no longer knows: forget it, so the visitor can start again.
        if (error instanceof ApiError && error.status === 404) {
          writeToken(slug, null);
          setToken(null);
        }
        throw error;
      }
    },
  });

  const start = useMutation({
    mutationFn: (values: Record<string, string>) =>
      apiRequest(`${url}/chat`, {
        method: 'POST',
        body: {
          name: values.name,
          phone: values.phone ?? '',
          email: values.email ?? '',
          message: values.message ?? '',
          consent: true,
          idempotencyKey: startKey,
          elapsedMs: Date.now() - shownAt,
          [HONEYPOT_FIELD]: values[HONEYPOT_FIELD] ?? '',
        },
        schema: chatStartResponseSchema,
      }),
    onSuccess: ({ token: issued, ...state }) => {
      writeToken(slug, issued);
      queryClient.setQueryData(['public-chat', slug, issued], state);
      setToken(issued);
    },
  });
  const send = useMutation({
    mutationFn: (body: string) =>
      apiRequest(`${url}/chat/messages`, {
        method: 'POST',
        body: { body, clientMessageId: newKey('msg') },
        schema: chatStateSchema,
        headers: { 'x-chat-token': token ?? '' },
      }),
    onSuccess: (state) => {
      composer.current?.reset();
      queryClient.setQueryData(chatKey, state);
    },
  });

  if (business.isPending) {
    return (
      <Frame>
        <LoadingState label="Loading" />
      </Frame>
    );
  }
  if (business.isError) {
    const missing = business.error instanceof ApiError && business.error.status === 404;
    return (
      <Frame>
        <ErrorState
          title={missing ? 'This page does not exist' : 'This page could not be loaded'}
          description={missing ? 'Check the link you were given.' : 'Please try again in a moment.'}
        />
      </Frame>
    );
  }

  if (token === null) {
    const errors = fieldErrors(start.error);
    const onStart = (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const values = formValues(event.currentTarget);
      const agreed = values.consent === 'on';
      setConsentMissing(!agreed);
      if (agreed) start.mutate(values);
    };
    return (
      <Frame>
        <h1>Chat with {business.data.businessName}</h1>
        <p className="qr-muted">
          Tell us what you need. An automated assistant may answer first, and a person from the team
          can join at any time.
        </p>
        <form className="qr-form" onSubmit={onStart} noValidate>
          {start.isError ? <Alert tone="danger">{errorMessage(start.error)}</Alert> : null}
          <TextField
            label="Your name"
            name="name"
            autoComplete="name"
            required
            error={errors.name}
          />
          <TextField
            label="Phone number"
            name="phone"
            type="tel"
            autoComplete="tel"
            hint="A phone number or an email address, so we can reach you if the chat is cut off."
            error={errors.phone}
          />
          <TextField
            label="Email address"
            name="email"
            type="email"
            autoComplete="email"
            error={errors.email}
          />
          <TextAreaField
            label="How can we help?"
            name="message"
            rows={3}
            maxLength={MAX_MESSAGE_LENGTH}
            required
            error={errors.message}
          />
          <div className="qr-offscreen" aria-hidden="true">
            <label>
              Company website
              <input name={HONEYPOT_FIELD} tabIndex={-1} autoComplete="off" />
            </label>
          </div>
          <CheckboxField label={business.data.consentText} name="consent" />
          {consentMissing ? (
            <p className="qr-field__error" role="alert">
              Please confirm that we may contact you
            </p>
          ) : null}
          <div>
            <Button type="submit" variant="primary" loading={start.isPending}>
              Start chat
            </Button>
          </div>
        </form>
      </Frame>
    );
  }

  const messages = chat.data?.messages ?? [];
  const open = chat.data?.open ?? true;
  const onSend = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const body = (formValues(event.currentTarget).body ?? '').trim();
    if (body !== '') send.mutate(body);
  };
  return (
    <Frame>
      <h1>Chat with {business.data.businessName}</h1>
      {chat.isPending ? (
        <LoadingState label="Loading messages" />
      ) : (
        <ol className="qr-thread" aria-label="Messages, oldest first" aria-live="polite">
          {messages.map((message) => (
            <li
              key={message.id}
              className={
                message.from === 'you' ? 'qr-thread__item qr-thread__item--out' : 'qr-thread__item'
              }
            >
              <p className="qr-thread__meta">
                {message.from === 'you' ? 'You' : business.data.businessName}
              </p>
              <p className="qr-thread__body">{message.body}</p>
            </li>
          ))}
        </ol>
      )}
      {chat.isError ? (
        <Alert tone="warning">New messages could not be loaded. We will keep trying.</Alert>
      ) : null}
      {open ? (
        <form ref={composer} className="qr-form" onSubmit={onSend} noValidate>
          {send.isError ? <Alert tone="danger">{errorMessage(send.error)}</Alert> : null}
          <TextAreaField
            label="Your message"
            name="body"
            rows={2}
            maxLength={MAX_MESSAGE_LENGTH}
            required
          />
          <div>
            <Button type="submit" variant="primary" loading={send.isPending}>
              Send
            </Button>
          </div>
        </form>
      ) : (
        <Alert>This chat has ended. Thank you for getting in touch.</Alert>
      )}
    </Frame>
  );
}

function Frame({ children }: { children: React.ReactNode }) {
  return (
    <div className="qr-auth">
      <main id="main-content" className="qr-auth__panel">
        <div className="qr-stack">{children}</div>
      </main>
    </div>
  );
}
