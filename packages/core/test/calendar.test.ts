import { describe, expect, it } from 'vitest';
import {
  CalendarError,
  createGoogleCalendar,
  decryptSecret,
  encryptSecret,
  MockCalendar,
  parseCredentialsKey,
  type CalendarEvent,
} from '../src/index';

const key = Buffer.alloc(32, 3);
const event: CalendarEvent = {
  title: 'Boiler service: Casey',
  description: 'Booked in QuoteRing.',
  location: '12 Main Street',
  startsAt: new Date('2027-03-15T13:00:00Z'),
  endsAt: new Date('2027-03-15T14:00:00Z'),
  timeZone: 'America/New_York',
};
const credential = { refreshToken: 'refresh-1', calendarId: 'primary' };

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}
/** A stand-in for the network: answers in order and records what was asked. */
function network(answers: Array<{ status?: number; json?: unknown } | Error>) {
  const calls: Call[] = [];
  const queue = [...answers];
  const fetcher = ((url: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: url instanceof Request ? url.url : url.toString(),
      method: init?.method ?? 'GET',
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === 'string' ? init.body : '',
    });
    const next = queue.shift();
    if (!next) return Promise.reject(new Error('unexpected request'));
    if (next instanceof Error) return Promise.reject(next);
    return Promise.resolve(
      new Response(next.status === 204 ? null : JSON.stringify(next.json ?? {}), {
        status: next.status ?? 200,
      }),
    );
  }) as typeof fetch;
  const calendar = createGoogleCalendar({
    clientId: 'client-id',
    clientSecret: 'client-secret',
    redirectUrl: 'https://api.example.test/api/v1/integrations/google/callback',
    fetch: fetcher,
  });
  return { calls, calendar };
}
const failure = async (work: Promise<unknown>) => {
  try {
    await work;
  } catch (error) {
    return error as CalendarError;
  }
  throw new Error('expected a failure');
};

describe('stored credentials', () => {
  it('round-trip, and differ every time they are written', () => {
    const first = encryptSecret(key, 'refresh-token');
    const second = encryptSecret(key, 'refresh-token');
    expect(first).toMatch(/^v1:/);
    expect(first).not.toContain('refresh-token');
    expect(first).not.toBe(second);
    expect(decryptSecret(key, first)).toBe('refresh-token');
  });

  it('cannot be read with another key or after tampering', () => {
    const stored = encryptSecret(key, 'refresh-token');
    expect(() => decryptSecret(Buffer.alloc(32, 4), stored)).toThrow();
    const parts = stored.split(':');
    const body = Buffer.from(parts[3]!, 'base64');
    body[0] = body[0]! ^ 1;
    expect(() =>
      decryptSecret(key, [...parts.slice(0, 3), body.toString('base64')].join(':')),
    ).toThrow();
    expect(() => decryptSecret(key, 'plain')).toThrow();
  });

  it('needs a key of exactly 32 bytes', () => {
    expect(parseCredentialsKey(key.toString('base64'))?.length).toBe(32);
    expect(parseCredentialsKey(Buffer.alloc(16).toString('base64'))).toBeNull();
  });
});

describe('Google Calendar', () => {
  it('asks for offline access to events only, carrying the state', () => {
    const url = new URL(network([]).calendar.authUrl('tenant.secret'));
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: 'client-id',
      redirect_uri: 'https://api.example.test/api/v1/integrations/google/callback',
      response_type: 'code',
      access_type: 'offline',
      prompt: 'consent',
      state: 'tenant.secret',
    });
    const scopes = url.searchParams.get('scope')!.split(' ');
    expect(scopes.some((scope) => scope.includes('calendar.events'))).toBe(true);
    expect(scopes.some((scope) => /calendar$|calendar\.readonly$|gmail|drive/.test(scope))).toBe(
      false,
    );
  });

  it('exchanges the code for lasting access and reads who connected', async () => {
    const claims = Buffer.from(JSON.stringify({ email: 'owner@example.test' })).toString(
      'base64url',
    );
    const { calendar, calls } = network([
      { json: { access_token: 'a', refresh_token: 'refresh-1', id_token: `h.${claims}.s` } },
    ]);
    expect(await calendar.connect('the-code')).toEqual({
      refreshToken: 'refresh-1',
      account: 'owner@example.test',
    });
    const sent = new URLSearchParams(calls[0]!.body);
    expect(calls[0]!.url).toBe('https://oauth2.googleapis.com/token');
    expect(Object.fromEntries(sent)).toMatchObject({
      grant_type: 'authorization_code',
      code: 'the-code',
      client_secret: 'client-secret',
    });
  });

  it('refuses a connection that gives no lasting access', async () => {
    const { calendar } = network([{ json: { access_token: 'a' } }]);
    expect((await failure(calendar.connect('code'))).retryable).toBe(false);
    const denied = network([{ status: 400, json: { error: 'invalid_grant' } }]);
    const error = await failure(denied.calendar.connect('code'));
    expect(error.retryable).toBe(false);
    expect(error.message).not.toContain('invalid_grant');
  });

  it('creates an entry, then changes that same entry', async () => {
    const { calendar, calls } = network([
      { json: { access_token: 'access-1' } },
      { json: { id: 'event-1' } },
      { json: { access_token: 'access-2' } },
      { json: { id: 'event-1' } },
    ]);
    expect(await calendar.upsert(credential, event, null)).toBe('event-1');
    expect(calls[1]).toMatchObject({
      method: 'POST',
      url: 'https://www.googleapis.com/calendar/v3/calendars/primary/events',
    });
    expect(calls[1]!.headers.authorization).toBe('Bearer access-1');
    expect(JSON.parse(calls[1]!.body)).toEqual({
      summary: 'Boiler service: Casey',
      description: 'Booked in QuoteRing.',
      location: '12 Main Street',
      start: { dateTime: '2027-03-15T13:00:00.000Z', timeZone: 'America/New_York' },
      end: { dateTime: '2027-03-15T14:00:00.000Z', timeZone: 'America/New_York' },
    });
    expect(await calendar.upsert(credential, event, 'event-1')).toBe('event-1');
    expect(calls[3]).toMatchObject({
      method: 'PUT',
      url: 'https://www.googleapis.com/calendar/v3/calendars/primary/events/event-1',
    });
  });

  it('writes a new entry when the old one is not in this calendar', async () => {
    const { calendar, calls } = network([
      { json: { access_token: 'a' } },
      { status: 404 },
      { json: { id: 'event-2' } },
    ]);
    expect(await calendar.upsert(credential, event, 'other-calendar')).toBe('event-2');
    expect(calls.map((c) => c.method)).toEqual(['POST', 'PUT', 'POST']);
  });

  it('says whether a failure is worth another try', async () => {
    const outcome = async (...answers: Parameters<typeof network>[0]) =>
      (await failure(network(answers).calendar.upsert(credential, event, null))).retryable;
    expect(await outcome(new Error('socket hang up'))).toBe(true);
    expect(await outcome({ json: { access_token: 'a' } }, { status: 503 })).toBe(true);
    expect(await outcome({ json: { access_token: 'a' } }, { status: 429 })).toBe(true);
    expect(await outcome({ json: { access_token: 'a' } }, { status: 403 })).toBe(false);
    // Access was taken away at the calendar's end.
    expect(await outcome({ status: 400, json: { error: 'invalid_grant' } })).toBe(false);
    expect(await outcome({ json: { access_token: 'a' } }, { json: {} })).toBe(true);
  });

  it('treats an entry that is already gone as removed', async () => {
    const gone = network([{ json: { access_token: 'a' } }, { status: 410 }]);
    await expect(gone.calendar.remove(credential, 'event-1')).resolves.toBeUndefined();
    expect(gone.calls[1]).toMatchObject({ method: 'DELETE' });
    const refused = network([{ json: { access_token: 'a' } }, { status: 500 }]);
    expect((await failure(refused.calendar.remove(credential, 'event-1'))).retryable).toBe(true);
  });
});

describe('the stand-in calendar', () => {
  it('keeps entries, fails on request and refuses a denied sign-in', async () => {
    const calendar = new MockCalendar();
    const id = await calendar.upsert(credential, event, null);
    expect(await calendar.upsert(credential, { ...event, title: 'Changed' }, id)).toBe(id);
    expect(calendar.events.get(id)?.title).toBe('Changed');
    calendar.failures.push(new CalendarError('down', { retryable: true }));
    await expect(calendar.upsert(credential, event, null)).rejects.toThrow('down');
    await calendar.remove(credential, id);
    expect(calendar.events.size).toBe(0);
    await expect(calendar.connect('denied')).rejects.toBeInstanceOf(CalendarError);
  });
});
