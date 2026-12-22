import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { CalendarProviderName } from '@quotering/shared';

// ---- Stored credentials ----

/** A 32-byte key, given as base64. */
export function parseCredentialsKey(value: string): Buffer | null {
  const key = Buffer.from(value, 'base64');
  return key.length === 32 ? key : null;
}

/**
 * Encrypts a credential for storage with AES-256-GCM. The result names its format (`v1`), so the
 * key can be rotated later without guessing how old rows were written.
 */
export function encryptSecret(key: Buffer, plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return [
    'v1',
    iv.toString('base64'),
    cipher.getAuthTag().toString('base64'),
    body.toString('base64'),
  ].join(':');
}

/** Throws when the value was changed, or was written with another key. */
export function decryptSecret(key: Buffer, stored: string): string {
  const [version, iv, tag, body] = stored.split(':');
  if (version !== 'v1' || !iv || !tag || body === undefined) {
    throw new Error('Stored credential is not readable');
  }
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(body, 'base64')), decipher.final()]).toString(
    'utf8',
  );
}

// ---- The provider interface ----

export interface CalendarEvent {
  title: string;
  description: string;
  location: string | null;
  startsAt: Date;
  endsAt: Date;
  timeZone: string;
}

export class CalendarError extends Error {
  /** Whether trying again later may work. False when the connection itself is no longer valid. */
  readonly retryable: boolean;
  constructor(message: string, options: { retryable: boolean }) {
    super(message);
    this.name = 'CalendarError';
    this.retryable = options.retryable;
  }
}

/** One external calendar service. Adding another means adding one implementation of this. */
export interface CalendarProvider {
  readonly name: CalendarProviderName;
  /** Where to send the person to give access. `state` comes back unchanged. */
  authUrl(state: string): string;
  /** Finishes giving access. Returns the long-lived credential to store, encrypted. */
  connect(code: string): Promise<{ refreshToken: string; account: string | null }>;
  /** Creates the entry, or changes it when `externalId` is given. Returns the entry's id. */
  upsert(
    credential: { refreshToken: string; calendarId: string },
    event: CalendarEvent,
    externalId: string | null,
  ): Promise<string>;
  /** Removes the entry. An entry that is already gone is not an error. */
  remove(
    credential: { refreshToken: string; calendarId: string },
    externalId: string,
  ): Promise<void>;
}

/** A calendar that lives in memory, for tests and local development. */
export class MockCalendar implements CalendarProvider {
  readonly name = 'google' as const;
  readonly events = new Map<string, CalendarEvent>();
  /** Thrown by the next calls, in order. */
  readonly failures: Error[] = [];
  private counter = 0;

  authUrl(state: string): string {
    return `https://calendar.invalid/consent?state=${encodeURIComponent(state)}`;
  }

  connect(code: string): Promise<{ refreshToken: string; account: string | null }> {
    if (code === 'denied') {
      return Promise.reject(new CalendarError('Access was not given', { retryable: false }));
    }
    return Promise.resolve({ refreshToken: `refresh-${code}`, account: 'owner@example.test' });
  }

  upsert(
    _credential: { refreshToken: string; calendarId: string },
    event: CalendarEvent,
    externalId: string | null,
  ): Promise<string> {
    const failure = this.failures.shift();
    if (failure) return Promise.reject(failure);
    const id = externalId ?? `evt_${(this.counter += 1)}`;
    this.events.set(id, event);
    return Promise.resolve(id);
  }

  remove(
    _credential: { refreshToken: string; calendarId: string },
    externalId: string,
  ): Promise<void> {
    const failure = this.failures.shift();
    if (failure) return Promise.reject(failure);
    this.events.delete(externalId);
    return Promise.resolve();
  }

  clear(): void {
    this.events.clear();
    this.failures.length = 0;
  }
}

// ---- Google Calendar ----

export interface GoogleCalendarOptions {
  clientId: string;
  clientSecret: string;
  /** Where Google sends the person back to. Must be registered with the OAuth client. */
  redirectUrl: string;
  /** Replaceable in tests. */
  fetch?: typeof fetch;
}

const GOOGLE_AUTH = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN = 'https://oauth2.googleapis.com/token';
const GOOGLE_API = 'https://www.googleapis.com/calendar/v3';
/** Only the entries this application creates. It cannot read the rest of the calendar. */
export const GOOGLE_SCOPES = [
  'openid',
  'email',
  'https://www.googleapis.com/auth/calendar.events.owned',
];

/** Google Calendar over its REST interface. */
export function createGoogleCalendar(options: GoogleCalendarOptions): CalendarProvider {
  const request = options.fetch ?? fetch;

  const send = async (url: string, init: RequestInit): Promise<Response> => {
    try {
      return await request(url, { ...init, signal: AbortSignal.timeout(15_000) });
    } catch {
      throw new CalendarError('The calendar could not be reached', { retryable: true });
    }
  };
  /** Turns a refusal into an error that says whether to try again. Never includes the response. */
  const check = (response: Response, what: string): void => {
    if (response.ok) return;
    const retryable = response.status === 429 || response.status >= 500;
    throw new CalendarError(`${what} was refused by the calendar (${response.status})`, {
      retryable,
    });
  };

  const token = async (fields: Record<string, string>) => {
    const response = await send(GOOGLE_TOKEN, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: options.clientId,
        client_secret: options.clientSecret,
        ...fields,
      }).toString(),
    });
    check(response, 'Signing in');
    return (await response.json()) as {
      access_token?: string;
      refresh_token?: string;
      id_token?: string;
    };
  };
  const accessToken = async (refreshToken: string): Promise<string> => {
    const issued = await token({ grant_type: 'refresh_token', refresh_token: refreshToken });
    if (!issued.access_token) {
      throw new CalendarError('The calendar gave no access', { retryable: false });
    }
    return issued.access_token;
  };

  return {
    name: 'google',

    authUrl(state) {
      const query = new URLSearchParams({
        client_id: options.clientId,
        redirect_uri: options.redirectUrl,
        response_type: 'code',
        scope: GOOGLE_SCOPES.join(' '),
        // A refresh token is only issued for offline access with an explicit consent screen.
        access_type: 'offline',
        prompt: 'consent',
        state,
      });
      return `${GOOGLE_AUTH}?${query.toString()}`;
    },

    async connect(code) {
      const issued = await token({
        grant_type: 'authorization_code',
        code,
        redirect_uri: options.redirectUrl,
      });
      if (!issued.refresh_token) {
        throw new CalendarError('The calendar gave no lasting access', { retryable: false });
      }
      let account: string | null;
      try {
        // The address shown as "connected as". Read from the signed-in identity, unverified:
        // it is a label, never used to decide anything.
        const payload = issued.id_token?.split('.')[1];
        const claims = payload
          ? (JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { email?: unknown })
          : {};
        account = typeof claims.email === 'string' ? claims.email.slice(0, 254) : null;
      } catch {
        account = null;
      }
      return { refreshToken: issued.refresh_token, account };
    },

    async upsert(credential, event, externalId) {
      const access = await accessToken(credential.refreshToken);
      const entries = `${GOOGLE_API}/calendars/${encodeURIComponent(credential.calendarId)}/events`;
      const write = (method: 'PUT' | 'POST', url: string) =>
        send(url, {
          method,
          headers: { authorization: `Bearer ${access}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            summary: event.title,
            description: event.description,
            ...(event.location ? { location: event.location } : {}),
            start: { dateTime: event.startsAt.toISOString(), timeZone: event.timeZone },
            end: { dateTime: event.endsAt.toISOString(), timeZone: event.timeZone },
          }),
        });
      let response = externalId
        ? await write('PUT', `${entries}/${encodeURIComponent(externalId)}`)
        : await write('POST', entries);
      // The entry belongs to a calendar connected earlier, or was removed there: write a new one.
      if (externalId && (response.status === 404 || response.status === 410)) {
        response = await write('POST', entries);
      }
      check(response, 'Saving the appointment');
      const saved = (await response.json()) as { id?: unknown };
      if (typeof saved.id !== 'string' || saved.id === '') {
        throw new CalendarError('The calendar returned no entry', { retryable: true });
      }
      return saved.id;
    },

    async remove(credential, externalId) {
      const access = await accessToken(credential.refreshToken);
      const response = await send(
        `${GOOGLE_API}/calendars/${encodeURIComponent(credential.calendarId)}/events/${encodeURIComponent(externalId)}`,
        { method: 'DELETE', headers: { authorization: `Bearer ${access}` } },
      );
      // Already removed there: the outcome asked for.
      if (response.status === 404 || response.status === 410) return;
      check(response, 'Removing the appointment');
    },
  };
}
