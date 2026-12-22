import type { ConversationMessage, MeResponse, TenantRole } from '@quotering/shared';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { describeAuthor, describeDelivery } from '../src/pages/inbox/ConversationPage';
import { describeEvent } from '../src/pages/leads/LeadDetailPage';
import { accessibilityViolations, mockApi, renderApp } from './render';

const TENANT = '01930000-0000-7000-8000-00000000000a';
const USER = '01930000-0000-7000-8000-000000000001';
const CONVERSATION = '01930000-0000-7000-8000-0000000000c1';
const CONTACT = '01930000-0000-7000-8000-0000000000c2';
const LEAD = '01930000-0000-7000-8000-0000000000c3';
const MEMBER = '01930000-0000-7000-8000-0000000000c4';
const ISO = '2026-12-01T10:00:00.000Z';
const BASE = `/api/v1/t/${TENANT}`;
const DETAIL = `${BASE}/conversations/${CONVERSATION}`;

function meAs(role: TenantRole): MeResponse {
  return {
    user: {
      id: USER,
      email: 'olivia@example.test',
      name: 'Olivia Owner',
      emailVerified: true,
      isPlatformAdmin: false,
    },
    memberships: [
      {
        tenantId: TENANT,
        tenantName: 'Acme Plumbing',
        tenantSlug: 'acme-plumbing',
        tenantStatus: 'active',
        role,
      },
    ],
  };
}

const aConversation = (overrides: Record<string, unknown> = {}) => ({
  id: CONVERSATION,
  channel: 'sms',
  status: 'open',
  contactId: CONTACT,
  contactName: 'Casey Customer',
  address: '+14155550123',
  leadId: LEAD,
  aiMode: 'active',
  needsReview: false,
  reviewReason: null,
  assignedMembershipId: null,
  assignedName: null,
  unreadCount: 0,
  lastMessageAt: ISO,
  lastMessagePreview: 'My tap is leaking',
  createdAt: ISO,
  ...overrides,
});
let messageNumber = 0;
const aMessage = (overrides: Partial<ConversationMessage> = {}): ConversationMessage => ({
  id: `01930000-0000-7000-8000-${String((messageNumber += 1)).padStart(12, '0')}`,
  direction: 'inbound',
  author: 'customer',
  authorName: null,
  body: 'My tap is leaking',
  purpose: null,
  status: 'received',
  blockedReason: null,
  createdAt: ISO,
  ...overrides,
});
const aDetail = (overrides: Record<string, unknown> = {}) => ({
  conversation: aConversation(),
  messages: [
    aMessage(),
    aMessage({
      direction: 'outbound',
      author: 'assistant',
      body: 'Where is the leak?',
      purpose: 'conversation',
      status: 'delivered',
    }),
  ],
  qualification: {
    status: 'collecting',
    sentiment: 'neutral',
    confidence: 0.9,
    language: 'en',
    summary: 'Customer asked about a leaking tap.',
    brief: {
      serviceName: 'Leaking tap repair',
      intent: 'new_job',
      urgency: 'soon',
      customerType: 'homeowner',
      postalCode: null,
      inServiceArea: null,
      budget: null,
      answers: [{ question: 'Where is the leak?', answer: 'Kitchen' }],
      missing: ['Postal code of the job'],
    },
    updatedAt: ISO,
  },
  lead: null,
  ...overrides,
});
const counts = { open: 2, needsReview: 1, unread: 1 };
const main = () => within(screen.getByRole('main'));
/** Opens a signed-in page and waits until the account has loaded. */
async function open(path: string) {
  const view = renderApp(path);
  await screen.findByRole('main');
  return view;
}

describe('inbox', () => {
  it('lists conversations with who is answering and what needs a person', async () => {
    const api = mockApi({
      '/api/v1/auth/me': { body: meAs('dispatcher') },
      [`${BASE}/conversations/counts`]: { body: counts },
      [`${BASE}/conversations`]: {
        body: {
          items: [
            aConversation({ unreadCount: 2 }),
            aConversation({
              id: CONTACT,
              contactName: 'Sam Visitor',
              channel: 'web_chat',
              address: null,
              aiMode: 'human',
              needsReview: true,
              reviewReason: 'safety',
              assignedName: 'Dana Dispatcher',
              lastMessagePreview: 'I can smell gas',
            }),
          ],
          nextCursor: null,
        },
      },
    });
    const { container } = await open(`/t/${TENANT}/inbox`);
    expect(await main().findByRole('link', { name: 'Casey Customer' })).toHaveAttribute(
      'href',
      `/t/${TENANT}/inbox/${CONVERSATION}`,
    );
    expect(main().getByText('2 new')).toBeInTheDocument();
    expect(main().getByText('Assistant is answering')).toBeInTheDocument();
    expect(main().getByText('Possible danger reported')).toBeInTheDocument();
    expect(main().getByText('Website chat')).toBeInTheDocument();
    expect(main().getByText('Dana Dispatcher')).toBeInTheDocument();
    expect(main().getByRole('status')).toHaveTextContent('2 open · 1 need a person · 1 with new');
    expect(screen.getByRole('link', { name: /^Inbox/ })).toBeInTheDocument();
    expect(api.calls.find((call) => call.path === `${BASE}/conversations`)?.query).toBe(
      'filter=open',
    );
    expect(await accessibilityViolations(container)).toEqual([]);
  });

  it('filters, and says so when nothing matches', async () => {
    const api = mockApi({
      '/api/v1/auth/me': { body: meAs('owner') },
      [`${BASE}/conversations/counts`]: { body: { open: 0, needsReview: 0, unread: 0 } },
      [`${BASE}/conversations`]: { body: { items: [], nextCursor: null } },
    });
    await open(`/t/${TENANT}/inbox`);
    expect(await main().findByText('No open conversations')).toBeInTheDocument();
    await userEvent.selectOptions(main().getByLabelText('Show'), 'needs_review');
    expect(await main().findByText('Nothing here')).toBeInTheDocument();
    expect(api.calls.some((call) => call.query === 'filter=needs_review')).toBe(true);
  });

  it('is not offered to roles without access', async () => {
    const api = mockApi({ '/api/v1/auth/me': { body: meAs('technician') } });
    await open(`/t/${TENANT}/inbox`);
    expect(await main().findByText(/do not have access/i)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Inbox' })).not.toBeInTheDocument();
    expect(api.calls.every((call) => !call.path.includes('/conversations'))).toBe(true);
  });
});

describe('a conversation', () => {
  it('shows the messages, the job details and who wrote what', async () => {
    mockApi({
      '/api/v1/auth/me': { body: meAs('dispatcher') },
      [DETAIL]: { body: aDetail() },
      [`${BASE}/conversations/assignees`]: {
        body: { items: [{ membershipId: MEMBER, name: 'Dana Dispatcher' }] },
      },
    });
    const { container } = await open(`/t/${TENANT}/inbox/${CONVERSATION}`);
    expect(
      await main().findByRole('heading', { level: 1, name: 'Casey Customer' }),
    ).toBeInTheDocument();
    const thread = within(main().getByRole('list', { name: 'Messages, oldest first' }));
    expect(thread.getAllByRole('listitem')).toHaveLength(2);
    expect(thread.getByText(/^Assistant ·.*· Delivered$/)).toBeInTheDocument();
    expect(main().getByText('Leaking tap repair')).toBeInTheDocument();
    expect(main().getByText('Kitchen')).toBeInTheDocument();
    expect(main().getByText('Postal code of the job')).toBeInTheDocument();
    expect(main().getByText(/takes the conversation over from the assistant/)).toBeInTheDocument();
    expect(await accessibilityViolations(container)).toEqual([]);
  });

  it('sends a reply and shows that a person is now answering', async () => {
    const taken = aDetail({
      conversation: aConversation({ aiMode: 'human', assignedName: 'Olivia Owner' }),
      messages: [
        aMessage(),
        aMessage({
          direction: 'outbound',
          author: 'staff',
          authorName: 'Olivia Owner',
          body: 'I can come at 3pm.',
          purpose: 'conversation',
          status: 'queued',
        }),
      ],
    });
    const before = aDetail();
    let replied = false;
    const api = mockApi({
      '/api/v1/auth/me': { body: meAs('owner') },
      // As on the server: once the reply is stored, reading the conversation shows it.
      [`GET ${DETAIL}`]: () => ({ body: replied ? taken : before }),
      [`${BASE}/conversations/assignees`]: { body: { items: [] } },
      [`POST ${DETAIL}/messages`]: () => {
        replied = true;
        return { body: taken };
      },
    });
    await open(`/t/${TENANT}/inbox/${CONVERSATION}`);
    await userEvent.type(await main().findByLabelText(/Your reply/), '  I can come at 3pm. ');
    await userEvent.click(main().getByRole('button', { name: 'Send reply' }));
    expect(await main().findByText(/^Olivia Owner ·.*· Waiting to send$/)).toBeInTheDocument();
    expect(api.calls.find((call) => call.method === 'POST')?.body).toEqual({
      body: 'I can come at 3pm.',
    });
    expect(main().getAllByText('A person is answering').length).toBeGreaterThan(0);
    expect(main().getByRole('button', { name: 'Hand back to the assistant' })).toBeInTheDocument();
    expect(main().queryByRole('button', { name: 'Take over' })).not.toBeInTheDocument();
  });

  it('takes over, and marks new messages as read on opening', async () => {
    const api = mockApi({
      '/api/v1/auth/me': { body: meAs('owner') },
      [`GET ${DETAIL}`]: {
        body: aDetail({
          conversation: aConversation({
            unreadCount: 3,
            needsReview: true,
            reviewReason: 'asked_for_person',
          }),
        }),
      },
      [`${BASE}/conversations/assignees`]: { body: { items: [] } },
      [`POST ${DETAIL}/read`]: { body: { ok: true } },
      [`PUT ${DETAIL}/ai-mode`]: {
        body: aDetail({ conversation: aConversation({ aiMode: 'human' }) }),
      },
    });
    await open(`/t/${TENANT}/inbox/${CONVERSATION}`);
    expect(
      await main().findByText('This conversation needs a person: Asked for a person.'),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(api.calls.some((call) => call.path === `${DETAIL}/read`)).toBe(true),
    );
    await userEvent.click(main().getByRole('button', { name: 'Take over' }));
    await waitFor(() =>
      expect(api.calls.find((call) => call.path === `${DETAIL}/ai-mode`)?.body).toEqual({
        mode: 'human',
      }),
    );
  });

  it('lets someone who may only read see it without the controls', async () => {
    // No role reads without writing today, so the permission is checked through a closed one.
    mockApi({
      '/api/v1/auth/me': { body: meAs('dispatcher') },
      [DETAIL]: { body: aDetail({ conversation: aConversation({ status: 'closed' }) }) },
      [`${BASE}/conversations/assignees`]: { body: { items: [] } },
    });
    await open(`/t/${TENANT}/inbox/${CONVERSATION}`);
    expect(await main().findByText('This conversation is closed.')).toBeInTheDocument();
    expect(main().queryByLabelText(/Your reply/)).not.toBeInTheDocument();
    expect(main().getByRole('button', { name: 'Reopen conversation' })).toBeInTheDocument();
    expect(main().queryByRole('button', { name: 'Take over' })).not.toBeInTheDocument();
  });

  it('says when it does not exist', async () => {
    mockApi({
      '/api/v1/auth/me': { body: meAs('owner') },
      [DETAIL]: {
        status: 404,
        body: { error: { code: 'not_found', message: 'Conversation not found' } },
      },
      [`${BASE}/conversations/assignees`]: { body: { items: [] } },
    });
    await open(`/t/${TENANT}/inbox/${CONVERSATION}`);
    expect(await main().findByText('This conversation does not exist')).toBeInTheDocument();
  });

  it('describes authors, delivery and the new timeline entries in plain words', () => {
    expect(describeAuthor(aMessage(), 'Casey')).toBe('Casey');
    expect(describeAuthor(aMessage({ author: 'assistant' }), 'Casey')).toBe('Assistant');
    expect(describeAuthor(aMessage({ author: 'staff', authorName: 'Dana' }), 'Casey')).toBe('Dana');
    expect(describeAuthor(aMessage({ author: 'staff' }), 'Casey')).toBe('Team member');
    expect(describeAuthor(aMessage({ author: 'system' }), 'Casey')).toBe('Automatic message');

    const out = (overrides: Partial<ConversationMessage>) =>
      describeDelivery(aMessage({ direction: 'outbound', author: 'staff', ...overrides }));
    expect(describeDelivery(aMessage())).toBeNull();
    expect(out({ status: 'sent' })).toBeNull();
    expect(out({ status: 'delivered' })).toBe('Delivered');
    expect(out({ status: 'blocked', blockedReason: 'suppressed' })).toMatch(/^Not sent\. .+\.$/);
    expect(out({ status: 'blocked' })).toBe('Not sent');
    expect(out({ status: 'unconfirmed' })).toBe('Outcome unknown');

    for (const type of ['lead_qualified', 'handed_to_person', 'person_took_over'] as const) {
      const text = describeEvent({
        id: CONTACT,
        leadId: LEAD,
        type,
        actorName: 'Dana',
        data: { reason: 'safety', service: 'Leaking tap repair' },
        createdAt: ISO,
      });
      expect(text.length).toBeGreaterThan(5);
    }
  });
});

describe('public chat', () => {
  const SLUG = 'acme-plumbing';
  const FORM = `/api/v1/public/b/${SLUG}/request-form`;
  const START = `/api/v1/public/b/${SLUG}/chat`;
  const MESSAGES = `${START}/messages`;
  const TOKEN = 'A'.repeat(43);
  const formBody = {
    businessName: 'Acme Plumbing',
    country: 'US',
    services: [],
    consentText:
      'I agree that Acme Plumbing may contact me by phone, text message or email about this request.',
    marketingConsentText: 'I would also like to receive offers and news from Acme Plumbing.',
  };
  const chatMessage = (from: 'you' | 'business', body: string) => ({
    id: `01930000-0000-7000-8000-${String((messageNumber += 1)).padStart(12, '0')}`,
    from,
    body,
    createdAt: ISO,
  });

  afterEach(() => window.sessionStorage.clear());

  it('needs no account, says an assistant may answer, and will not start without consent', async () => {
    const api = mockApi({ [FORM]: { body: formBody } });
    const { container } = renderApp(`/c/${SLUG}`);
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Chat with Acme Plumbing' }),
    ).toBeInTheDocument();
    expect(screen.getByText(/An automated assistant may answer first/)).toBeInTheDocument();
    expect(await accessibilityViolations(container)).toEqual([]);
    const trap = container.querySelector('input[name="companyWebsite"]');
    expect(trap?.closest('[aria-hidden="true"]')).not.toBeNull();

    await userEvent.type(screen.getByLabelText('Your name'), 'Casey');
    await userEvent.type(screen.getByLabelText('How can we help?'), 'My tap is leaking');
    await userEvent.click(screen.getByRole('button', { name: 'Start chat' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Please confirm');
    expect(api.calls.map((call) => call.path)).toEqual([FORM]);
  });

  it('starts a chat, keeps the token out of the address and sends it as a header', async () => {
    const first = chatMessage('you', 'My tap is leaking');
    const answer = chatMessage('business', 'This is Robin, the automated assistant.');
    const api = mockApi({
      [FORM]: { body: formBody },
      [`POST ${START}`]: { status: 201, body: { token: TOKEN, messages: [first], open: true } },
      [`GET ${MESSAGES}`]: { body: { messages: [first, answer], open: true } },
      [`POST ${MESSAGES}`]: {
        body: { messages: [first, answer, chatMessage('you', 'Kitchen')], open: true },
      },
    });
    renderApp(`/c/${SLUG}`);
    await userEvent.type(await screen.findByLabelText('Your name'), 'Casey');
    await userEvent.type(screen.getByLabelText('Phone number'), '+14155550123');
    await userEvent.type(screen.getByLabelText('How can we help?'), 'My tap is leaking');
    await userEvent.click(screen.getByRole('checkbox'));
    await userEvent.click(screen.getByRole('button', { name: 'Start chat' }));

    const thread = within(await screen.findByRole('list', { name: 'Messages, oldest first' }));
    expect(thread.getByText('My tap is leaking')).toBeInTheDocument();
    const started = api.calls.find((call) => call.method === 'POST' && call.path === START)!;
    expect(started.body).toMatchObject({
      name: 'Casey',
      phone: '+14155550123',
      consent: true,
      companyWebsite: '',
    });
    expect((started.body as { idempotencyKey: string }).idempotencyKey).toMatch(
      /^chat_[0-9a-f]{32}$/,
    );

    await userEvent.type(screen.getByLabelText('Your message'), 'Kitchen');
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await thread.findByText('Kitchen')).toBeInTheDocument();
    const sent = api.calls.find((call) => call.method === 'POST' && call.path === MESSAGES)!;
    expect(sent.headers['x-chat-token']).toBe(TOKEN);
    expect(sent.body).toMatchObject({ body: 'Kitchen' });
    expect(
      api.calls.every((call) => !call.path.includes(TOKEN) && !call.query.includes(TOKEN)),
    ).toBe(true);
    expect(window.sessionStorage.getItem(`qr-chat:${SLUG}`)).toBe(TOKEN);
  });

  it('continues a chat in the same tab, and says when the business has ended it', async () => {
    window.sessionStorage.setItem(`qr-chat:${SLUG}`, TOKEN);
    mockApi({
      [FORM]: { body: formBody },
      [`GET ${MESSAGES}`]: {
        body: { messages: [chatMessage('business', 'See you tomorrow.')], open: false },
      },
    });
    renderApp(`/c/${SLUG}`);
    expect(await screen.findByText('See you tomorrow.')).toBeInTheDocument();
    expect(screen.getByText(/This chat has ended/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Your message')).not.toBeInTheDocument();
  });

  it('offers a new start when the stored token no longer opens anything', async () => {
    window.sessionStorage.setItem(`qr-chat:${SLUG}`, TOKEN);
    mockApi({
      [FORM]: { body: formBody },
      [`GET ${MESSAGES}`]: {
        status: 404,
        body: { error: { code: 'not_found', message: 'Chat not found' } },
      },
    });
    renderApp(`/c/${SLUG}`);
    expect(await screen.findByRole('button', { name: 'Start chat' })).toBeInTheDocument();
    expect(window.sessionStorage.getItem(`qr-chat:${SLUG}`)).toBeNull();
  });
});
