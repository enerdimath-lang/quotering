import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  createJobber,
  CrmError,
  isPrivateAddress,
  JOBBER_API_VERSION,
  MockCrm,
  signWebhook,
} from '../src/index';

interface Recorded {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

/** A stand-in for Jobber that answers from recorded payloads, in order, and records each call. */
function recorder(answers: Array<{ status?: number; body?: unknown } | Error>) {
  const calls: Recorded[] = [];
  const fetch = ((url: string, init: RequestInit) => {
    calls.push({
      url,
      method: init.method ?? 'GET',
      headers: init.headers as Record<string, string>,
      body: typeof init.body === 'string' ? init.body : '',
    });
    const answer = answers.shift();
    if (!answer) return Promise.reject(new Error('No recorded answer left'));
    if (answer instanceof Error) return Promise.reject(answer);
    return Promise.resolve(
      new Response(JSON.stringify(answer.body ?? {}), {
        status: answer.status ?? 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
  }) as typeof globalThis.fetch;
  return { calls, fetch };
}

const jobber = (answers: Parameters<typeof recorder>[0]) => {
  const stand = recorder(answers);
  return {
    ...stand,
    crm: createJobber({
      clientId: 'client-id',
      clientSecret: 'client-secret',
      redirectUrl: 'https://api.quotering.test/api/v1/integrations/jobber/callback',
      fetch: stand.fetch,
    }),
  };
};

const TOKENS = { access_token: 'at-1', refresh_token: 'rt-1' };
const graphqlBody = (call: Recorded) =>
  JSON.parse(call.body) as { query: string; variables: Record<string, unknown> };

describe('Jobber: giving access', () => {
  it('sends the person to the authorization page with the state unchanged', () => {
    const { crm } = jobber([]);
    const url = new URL(crm.authUrl('tenant.secret'));
    expect(url.origin + url.pathname).toBe('https://api.getjobber.com/api/oauth/authorize');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: 'client-id',
      redirect_uri: 'https://api.quotering.test/api/v1/integrations/jobber/callback',
      response_type: 'code',
      state: 'tenant.secret',
    });
  });

  it('exchanges the code, then reads the account name as a label', async () => {
    const { crm, calls } = jobber([
      { body: TOKENS },
      { body: { data: { account: { name: 'Bright Plumbing' } } } },
    ]);
    expect(await crm.connect('code-1')).toEqual({
      accessToken: 'at-1',
      refreshToken: 'rt-1',
      account: 'Bright Plumbing',
    });
    expect(calls[0]?.url).toBe('https://api.getjobber.com/api/oauth/token');
    expect(Object.fromEntries(new URLSearchParams(calls[0]?.body))).toEqual({
      client_id: 'client-id',
      client_secret: 'client-secret',
      grant_type: 'authorization_code',
      code: 'code-1',
      redirect_uri: 'https://api.quotering.test/api/v1/integrations/jobber/callback',
    });
    expect(calls[1]?.headers.authorization).toBe('Bearer at-1');
  });

  it('still connects when the account name cannot be read', async () => {
    const { crm } = jobber([{ body: TOKENS }, { status: 500 }]);
    expect((await crm.connect('code-1')).account).toBeNull();
  });

  it('treats a refused code or an answer without tokens as no access', async () => {
    await expect(jobber([{ status: 400 }]).crm.connect('bad')).rejects.toMatchObject({
      reconnect: true,
      retryable: false,
    });
    await expect(
      jobber([{ body: { access_token: 'x' } }]).crm.connect('code'),
    ).rejects.toBeInstanceOf(CrmError);
  });
});

describe('Jobber: refreshing access', () => {
  it('stores the new refresh token Jobber hands back, as rotation requires', async () => {
    const { crm, calls } = jobber([{ body: { access_token: 'at-2', refresh_token: 'rt-2' } }]);
    expect(await crm.refresh('rt-1')).toEqual({ accessToken: 'at-2', refreshToken: 'rt-2' });
    expect(Object.fromEntries(new URLSearchParams(calls[0]?.body))).toMatchObject({
      grant_type: 'refresh_token',
      refresh_token: 'rt-1',
    });
  });

  it('asks for a new connection when the refresh token was spent or withdrawn', async () => {
    for (const status of [400, 401]) {
      await expect(jobber([{ status }]).crm.refresh('rt-old')).rejects.toMatchObject({
        reconnect: true,
      });
    }
  });

  it('tries again later when Jobber is down or cannot be reached', async () => {
    await expect(jobber([{ status: 503 }]).crm.refresh('rt')).rejects.toMatchObject({
      retryable: true,
      reconnect: false,
    });
    await expect(jobber([new Error('socket hang up')]).crm.refresh('rt')).rejects.toMatchObject({
      retryable: true,
    });
  });
});

describe('Jobber: writing', () => {
  it('creates a client with the version header and the mapped fields', async () => {
    const { crm, calls } = jobber([
      {
        body: {
          data: { clientCreate: { client: { id: 'Z2lkOi8vQ2xpZW50LzE=' }, userErrors: [] } },
        },
      },
    ]);
    const id = await crm.upsertClient(
      'at-1',
      { firstName: 'Casey', lastName: 'Customer', phone: '+12125550100', email: 'c@example.com' },
      null,
    );
    expect(id).toBe('Z2lkOi8vQ2xpZW50LzE=');
    const call = calls[0];
    expect(call?.url).toBe('https://api.getjobber.com/api/graphql');
    expect(call?.headers['x-jobber-graphql-version']).toBe(JOBBER_API_VERSION);
    expect(call?.headers.authorization).toBe('Bearer at-1');
    const body = call ? graphqlBody(call) : null;
    expect(body?.query).toContain('clientCreate(input: $input)');
    expect(body?.query).toContain('userErrors');
    expect(body?.variables).toEqual({
      input: {
        firstName: 'Casey',
        lastName: 'Customer',
        phones: [{ number: '+12125550100', primary: true }],
        emails: [{ address: 'c@example.com', primary: true }],
      },
    });
  });

  it('changes a client it already made instead of making another', async () => {
    const { crm, calls } = jobber([
      { body: { data: { clientEdit: { client: { id: 'C1' }, userErrors: [] } } } },
    ]);
    expect(
      await crm.upsertClient(
        'at',
        { firstName: 'Casey', lastName: 'C', phone: null, email: null },
        'C1',
      ),
    ).toBe('C1');
    const body = calls[0] ? graphqlBody(calls[0]) : null;
    expect(body?.query).toContain('clientEdit(clientId: $clientId, input: $input)');
    expect(body?.variables).toEqual({
      clientId: 'C1',
      input: { firstName: 'Casey', lastName: 'C' },
    });
  });

  it('creates a request for work for the client', async () => {
    const { crm, calls } = jobber([
      { body: { data: { requestCreate: { request: { id: 'R1' }, userErrors: [] } } } },
    ]);
    expect(
      await crm.createRequest('at', { clientId: 'C1', title: 'Leak repair', details: 'Kitchen' }),
    ).toBe('R1');
    expect(calls[0] ? graphqlBody(calls[0]).variables : null).toEqual({
      input: { clientId: 'C1', title: 'Leak repair', details: 'Kitchen' },
    });
  });

  it('reports what Jobber did not accept by field name, without the value sent', async () => {
    const { crm } = jobber([
      {
        body: {
          data: {
            clientCreate: {
              client: null,
              userErrors: [
                { message: 'Last name "Smith<script>" is invalid', path: ['input', 'lastName'] },
              ],
            },
          },
        },
      },
    ]);
    const failure = crm.upsertClient(
      'at',
      { firstName: 'A', lastName: 'Smith<script>', phone: null, email: null },
      null,
    );
    await expect(failure).rejects.toMatchObject({ retryable: false });
    await expect(failure).rejects.toThrow('Jobber did not accept the client (lastName)');
  });

  it('waits and tries again when Jobber is being asked too often', async () => {
    const throttled = {
      errors: [
        {
          message: 'Throttled',
          extensions: { code: 'THROTTLED', cost: { requestedQueryCost: 50 } },
        },
      ],
    };
    for (const answer of [{ status: 429 }, { body: throttled }]) {
      await expect(
        jobber([answer]).crm.createRequest('at', { clientId: 'C', title: 't', details: 'd' }),
      ).rejects.toMatchObject({ retryable: true, rateLimited: true });
    }
  });

  it('asks for a new connection when the access is refused, and retries a timeout', async () => {
    await expect(
      jobber([{ status: 401 }]).crm.createRequest('at', {
        clientId: 'C',
        title: 't',
        details: 'd',
      }),
    ).rejects.toMatchObject({ reconnect: true });
    const timeout = Object.assign(new Error('The operation was aborted'), { name: 'TimeoutError' });
    await expect(
      jobber([timeout]).crm.createRequest('at', { clientId: 'C', title: 't', details: 'd' }),
    ).rejects.toMatchObject({ retryable: true });
  });

  it('never puts a response or a credential into an error message', async () => {
    const { crm } = jobber([{ status: 500, body: { secret: 'leaked-detail' } }]);
    const failure = await crm.refresh('rt-secret').then(
      () => null,
      (error: unknown) => error as Error,
    );
    expect(failure).toBeInstanceOf(CrmError);
    expect(failure?.message).not.toMatch(/leaked-detail|rt-secret|client-secret/);
  });
});

describe('the stand-in', () => {
  it('rotates refresh tokens: an old one stops working once used', async () => {
    const crm = new MockCrm();
    const { refreshToken } = await crm.connect('code');
    const next = await crm.refresh(refreshToken);
    await expect(crm.refresh(refreshToken)).rejects.toMatchObject({ reconnect: true });
    expect((await crm.refresh(next.refreshToken)).refreshToken).not.toBe(next.refreshToken);
  });
});

describe('webhook signatures', () => {
  it('signs the time and the body with the secret', () => {
    const at = new Date('2027-03-08T15:00:00Z');
    const header = signWebhook('whsec_test', '{"a":1}', at);
    const expected = createHmac('sha256', 'whsec_test').update('1804518000.{"a":1}').digest('hex');
    expect(header).toBe(`t=1804518000,v1=${expected}`);
    expect(signWebhook('whsec_other', '{"a":1}', at)).not.toBe(header);
  });
});

describe('private addresses', () => {
  it('are recognised in every form', () => {
    for (const address of [
      '127.0.0.1',
      '10.1.2.3',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '224.0.0.1',
      '::1',
      '::',
      'fd00::1',
      'fe80::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '64:ff9b::a9fe:a9fe',
      '64:ff9b::169.254.169.254',
      '2002:a9fe:a9fe::1',
      '::169.254.169.254',
      '2001:db8::1',
      'fe80::1%eth0',
      'not-an-address',
    ]) {
      expect(isPrivateAddress(address), address).toBe(true);
    }
    for (const address of [
      '203.0.113.10',
      '8.8.8.8',
      '172.32.0.1',
      '2606:4700::1111',
      '64:ff9b::808:808',
      '2002:808:808::1',
    ]) {
      expect(isPrivateAddress(address), address).toBe(false);
    }
  });
});
