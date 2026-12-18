import type { IntegrationProviderName } from '@quotering/shared';

/**
 * Customer and job systems a business already uses. QuoteRing writes to them and never reads
 * customers out of them: its own records stay the source of truth for what it sent.
 */

export interface CrmTokens {
  accessToken: string;
  /** Some providers replace the refresh token every time it is used. Always store this one. */
  refreshToken: string;
}

export interface CrmClient {
  firstName: string;
  lastName: string;
  phone: string | null;
  email: string | null;
}

export interface CrmRequest {
  /** The provider's id of the client the request is for. */
  clientId: string;
  title: string;
  details: string;
}

export class CrmError extends Error {
  /** Whether trying again later may work. */
  readonly retryable: boolean;
  /** True when the provider said it is being asked too often. */
  readonly rateLimited: boolean;
  /** True when the stored access no longer works and the business must connect again. */
  readonly reconnect: boolean;
  constructor(
    message: string,
    options: { retryable: boolean; rateLimited?: boolean; reconnect?: boolean },
  ) {
    super(message);
    this.name = 'CrmError';
    this.retryable = options.retryable;
    this.rateLimited = options.rateLimited ?? false;
    this.reconnect = options.reconnect ?? false;
  }
}

/** One external system. Adding another means adding one implementation of this. */
export interface CrmProvider {
  readonly name: IntegrationProviderName;
  /** What this adapter can write. The screen shows it; nothing else is attempted. */
  readonly capabilities: { clients: boolean; requests: boolean };
  /** Where to send the person to give access. `state` comes back unchanged. */
  authUrl(state: string): string;
  /** Finishes giving access. */
  connect(code: string): Promise<CrmTokens & { account: string | null }>;
  /** Trades the refresh token for a fresh pair. */
  refresh(refreshToken: string): Promise<CrmTokens>;
  /** Creates the client, or changes it when `externalId` is given. Returns the client's id. */
  upsertClient(accessToken: string, client: CrmClient, externalId: string | null): Promise<string>;
  /** Creates a request for work. Returns its id. */
  createRequest(accessToken: string, request: CrmRequest): Promise<string>;
}

/** A system that lives in memory, for tests and local development. */
export class MockCrm implements CrmProvider {
  readonly name = 'jobber' as const;
  readonly capabilities = { clients: true, requests: true };
  readonly clients = new Map<string, CrmClient>();
  readonly requests = new Map<string, CrmRequest>();
  /** What the next writes do, in order: an error is thrown, null succeeds. */
  readonly failures: Array<Error | null> = [];
  /** Every refresh token handed out and still valid. Using another fails, as with rotation. */
  readonly validRefreshTokens = new Set<string>();
  refreshes = 0;
  private counter = 0;

  authUrl(state: string): string {
    return `https://crm.invalid/authorize?state=${encodeURIComponent(state)}`;
  }

  connect(code: string): Promise<CrmTokens & { account: string | null }> {
    if (code === 'denied') {
      return Promise.reject(new CrmError('Access was not given', { retryable: false }));
    }
    const refreshToken = `refresh-${code}`;
    this.validRefreshTokens.add(refreshToken);
    return Promise.resolve({ accessToken: `access-${code}`, refreshToken, account: 'Acme (mock)' });
  }

  refresh(refreshToken: string): Promise<CrmTokens> {
    if (!this.validRefreshTokens.delete(refreshToken)) {
      return Promise.reject(
        new CrmError('The connection is no longer valid', { retryable: false, reconnect: true }),
      );
    }
    this.refreshes += 1;
    const next = `refresh-rotated-${this.refreshes}`;
    this.validRefreshTokens.add(next);
    return Promise.resolve({ accessToken: `access-rotated-${this.refreshes}`, refreshToken: next });
  }

  upsertClient(
    _accessToken: string,
    client: CrmClient,
    externalId: string | null,
  ): Promise<string> {
    const failure = this.failures.shift();
    if (failure) return Promise.reject(failure);
    const id = externalId ?? `client_${(this.counter += 1)}`;
    this.clients.set(id, client);
    return Promise.resolve(id);
  }

  createRequest(_accessToken: string, request: CrmRequest): Promise<string> {
    const failure = this.failures.shift();
    if (failure) return Promise.reject(failure);
    const id = `request_${(this.counter += 1)}`;
    this.requests.set(id, request);
    return Promise.resolve(id);
  }

  clear(): void {
    this.clients.clear();
    this.requests.clear();
    this.failures.length = 0;
  }
}

// ---- Jobber ----

export interface JobberOptions {
  clientId: string;
  clientSecret: string;
  /** Where Jobber sends the person back to. Must be registered with the app. */
  redirectUrl: string;
  /** Replaceable in tests. */
  fetch?: typeof fetch;
}

const JOBBER_AUTH = 'https://api.getjobber.com/api/oauth/authorize';
const JOBBER_TOKEN = 'https://api.getjobber.com/api/oauth/token';
const JOBBER_GRAPHQL = 'https://api.getjobber.com/api/graphql';
/** Jobber requires a dated schema version on every request and keeps each for at least a year. */
export const JOBBER_API_VERSION = '2025-04-16';

const CLIENT_CREATE = `mutation ClientCreate($input: ClientCreateInput!) {
  clientCreate(input: $input) { client { id } userErrors { message path } }
}`;
const CLIENT_EDIT = `mutation ClientEdit($clientId: EncodedId!, $input: ClientEditInput!) {
  clientEdit(clientId: $clientId, input: $input) { client { id } userErrors { message path } }
}`;
const REQUEST_CREATE = `mutation RequestCreate($input: RequestCreateInput!) {
  requestCreate(input: $input) { request { id } userErrors { message path } }
}`;
const ACCOUNT = `query Account { account { name } }`;

interface GraphqlResponse {
  data?: Record<string, unknown> | null;
  errors?: Array<{ message?: string; extensions?: { code?: string } }>;
}

/** Jobber over its GraphQL interface, with OAuth 2. */
export function createJobber(options: JobberOptions): CrmProvider {
  const request = options.fetch ?? fetch;

  const send = async (url: string, init: RequestInit): Promise<Response> => {
    try {
      return await request(url, { ...init, signal: AbortSignal.timeout(15_000) });
    } catch {
      throw new CrmError('Jobber could not be reached', { retryable: true });
    }
  };

  /** Turns a refusal into an error that says what to do next. Never includes the response. */
  const check = (response: Response, what: string): void => {
    if (response.ok) return;
    if (response.status === 429) {
      throw new CrmError('Jobber is being asked too often', { retryable: true, rateLimited: true });
    }
    if (response.status === 401) {
      throw new CrmError('Jobber no longer accepts this connection', {
        retryable: false,
        reconnect: true,
      });
    }
    throw new CrmError(`${what} was refused by Jobber (${response.status})`, {
      retryable: response.status >= 500,
    });
  };

  const token = async (fields: Record<string, string>): Promise<CrmTokens> => {
    const response = await send(JOBBER_TOKEN, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: options.clientId,
        client_secret: options.clientSecret,
        ...fields,
      }).toString(),
    });
    // A refused refresh token is final: it was used, replaced or withdrawn.
    if (response.status === 400 || response.status === 401) {
      throw new CrmError('Jobber no longer accepts this connection', {
        retryable: false,
        reconnect: true,
      });
    }
    check(response, 'Signing in');
    const issued = (await response.json()) as { access_token?: unknown; refresh_token?: unknown };
    if (typeof issued.access_token !== 'string' || typeof issued.refresh_token !== 'string') {
      throw new CrmError('Jobber gave no access', { retryable: false, reconnect: true });
    }
    return { accessToken: issued.access_token, refreshToken: issued.refresh_token };
  };

  const graphql = async (
    accessToken: string,
    query: string,
    variables: Record<string, unknown>,
    what: string,
  ): Promise<Record<string, unknown>> => {
    const response = await send(JOBBER_GRAPHQL, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/json',
        'x-jobber-graphql-version': JOBBER_API_VERSION,
      },
      body: JSON.stringify({ query, variables }),
    });
    check(response, what);
    const body = (await response.json()) as GraphqlResponse;
    if (body.errors && body.errors.length > 0) {
      // Jobber answers 200 with a THROTTLED error when the request costs more than is left.
      if (body.errors.some((error) => error.extensions?.code === 'THROTTLED')) {
        throw new CrmError('Jobber is being asked too often', {
          retryable: true,
          rateLimited: true,
        });
      }
      throw new CrmError(`${what} was refused by Jobber`, { retryable: false });
    }
    if (!body.data) throw new CrmError('Jobber returned nothing', { retryable: true });
    return body.data;
  };

  /** Reads the id out of a mutation's answer, or reports what Jobber did not accept. */
  const idFrom = (data: Record<string, unknown>, mutation: string, field: string, what: string) => {
    const result = data[mutation] as
      | { userErrors?: Array<{ message?: string; path?: string[] }>; [key: string]: unknown }
      | undefined;
    const problems = result?.userErrors ?? [];
    if (problems.length > 0) {
      // Field names only. What the customer typed is not put into an error message.
      const fields = problems
        .map((problem) => problem.path?.at(-1))
        .filter((value): value is string => typeof value === 'string');
      throw new CrmError(
        `Jobber did not accept the ${what}${fields.length > 0 ? ` (${fields.join(', ')})` : ''}`,
        { retryable: false },
      );
    }
    const id = (result?.[field] as { id?: unknown } | undefined)?.id;
    if (typeof id !== 'string' || id === '') {
      throw new CrmError('Jobber returned no id', { retryable: true });
    }
    return id;
  };

  const clientInput = (client: CrmClient) => ({
    firstName: client.firstName,
    lastName: client.lastName,
    ...(client.phone ? { phones: [{ number: client.phone, primary: true }] } : {}),
    ...(client.email ? { emails: [{ address: client.email, primary: true }] } : {}),
  });

  return {
    name: 'jobber',
    capabilities: { clients: true, requests: true },

    authUrl(state) {
      const query = new URLSearchParams({
        client_id: options.clientId,
        redirect_uri: options.redirectUrl,
        response_type: 'code',
        state,
      });
      return `${JOBBER_AUTH}?${query.toString()}`;
    },

    async connect(code) {
      const issued = await token({
        grant_type: 'authorization_code',
        code,
        redirect_uri: options.redirectUrl,
      });
      let account: string | null;
      try {
        // A label for the screen. Failing to read it does not fail the connection.
        const data = await graphql(issued.accessToken, ACCOUNT, {}, 'Reading the account');
        const name = (data.account as { name?: unknown } | undefined)?.name;
        account = typeof name === 'string' ? name.slice(0, 120) : null;
      } catch {
        account = null;
      }
      return { ...issued, account };
    },

    refresh(refreshToken) {
      return token({ grant_type: 'refresh_token', refresh_token: refreshToken });
    },

    async upsertClient(accessToken, client, externalId) {
      if (externalId) {
        const data = await graphql(
          accessToken,
          CLIENT_EDIT,
          {
            clientId: externalId,
            // Phones and emails are left as they are in Jobber: editing them needs their own ids.
            input: { firstName: client.firstName, lastName: client.lastName },
          },
          'Changing the client',
        );
        return idFrom(data, 'clientEdit', 'client', 'client');
      }
      const data = await graphql(
        accessToken,
        CLIENT_CREATE,
        { input: clientInput(client) },
        'Creating the client',
      );
      return idFrom(data, 'clientCreate', 'client', 'client');
    },

    async createRequest(accessToken, input) {
      const data = await graphql(
        accessToken,
        REQUEST_CREATE,
        { input: { clientId: input.clientId, title: input.title, details: input.details } },
        'Creating the request',
      );
      return idFrom(data, 'requestCreate', 'request', 'request');
    },
  };
}
