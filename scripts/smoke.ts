/**
 * Smoke test: checks that a running API is alive, ready, and still guarding its doors.
 *
 *   npm run test:smoke                              # the local API from .env (API_HOST, API_PORT)
 *   npm run test:smoke -- https://api.example.com   # any deployment
 *
 * Safe against production. It signs in as nobody and creates nothing: every request either reads
 * a public address or is one the API must refuse before it does any work. The refusals are the
 * point: an API that answers these with 200 has lost its access control.
 */
import { loadRootEnv } from './env';

loadRootEnv();

const base = (
  process.argv.slice(2).find((arg) => /^https?:\/\//.test(arg)) ??
  `http://${process.env.API_HOST ?? '127.0.0.1'}:${process.env.API_PORT ?? '4000'}`
).replace(/\/+$/, '');

interface Answer {
  status: number;
  json: unknown;
}

async function call(path: string, init?: RequestInit): Promise<Answer> {
  const response = await fetch(`${base}${path}`, {
    ...init,
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
  });
  const text = await response.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text) as unknown;
  } catch {
    // Not every answer is JSON (the unsigned webhook, a proxy's error page). The status decides.
  }
  return { status: response.status, json };
}

const field = (value: unknown, ...path: string[]): unknown =>
  path.reduce<unknown>(
    (current, key) =>
      current !== null && typeof current === 'object'
        ? (current as Record<string, unknown>)[key]
        : undefined,
    value,
  );

/** Returns null when the answer is right, or what was wrong with it. */
type Check = () => Promise<string | null>;

const expectError =
  (path: string, status: number, code: string, init?: RequestInit): Check =>
  async () => {
    const answer = await call(path, init);
    if (answer.status !== status) return `expected ${status}, got ${answer.status}`;
    const got = field(answer.json, 'error', 'code');
    return got === code ? null : `expected error code ${code}, got ${String(got)}`;
  };

// A well-formed id that belongs to no business.
const NO_TENANT = '00000000-0000-7000-8000-000000000000';

const checks: [name: string, check: Check][] = [
  [
    'health: the process is up (/healthz)',
    async () => {
      const answer = await call('/healthz');
      return answer.status === 200 && field(answer.json, 'status') === 'ok'
        ? null
        : `status ${answer.status}`;
    },
  ],
  [
    'health: database and job queue are reachable (/readyz)',
    async () => {
      const answer = await call('/readyz');
      const failed = ((field(answer.json, 'checks') as { name: string; ok: boolean }[]) ?? [])
        .filter((item) => !item.ok)
        .map((item) => item.name);
      if (failed.length > 0) return `not ready: ${failed.join(', ')}`;
      return answer.status === 200 ? null : `status ${answer.status}`;
    },
  ],
  [
    'meta: the API names itself and its version',
    async () => {
      const answer = await call('/api/v1/meta');
      return answer.status === 200 && field(answer.json, 'name') === 'quotering-api'
        ? null
        : `status ${answer.status}`;
    },
  ],
  ['auth: no session means 401', expectError('/api/v1/auth/me', 401, 'unauthenticated')],
  [
    'auth: a write without the CSRF header is refused before it is read',
    expectError('/api/v1/auth/login', 403, 'csrf_failed', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    }),
  ],
  [
    'tenancy: a business route needs a session',
    expectError(`/api/v1/t/${NO_TENANT}/leads`, 401, 'unauthenticated'),
  ],
  [
    'platform: the console needs a session',
    expectError('/api/v1/platform/tenants', 401, 'unauthenticated'),
  ],
  [
    'public API: a request without a key is refused',
    expectError('/api/v1/ext/leads', 401, 'unauthenticated'),
  ],
  [
    'intake: an unknown business has no request form',
    expectError('/api/v1/public/b/smoke-test-no-such-business/request-form', 404, 'not_found'),
  ],
  [
    'webhooks: an unsigned provider request is refused and nothing is stored',
    async () => {
      const answer = await call('/webhooks/twilio/sms', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'MessageSid=SMsmoke&From=%2B15005550006&To=%2B15005550006&Body=smoke',
      });
      return answer.status === 403 ? null : `expected 403, got ${answer.status}`;
    },
  ],
  [
    'errors: an unknown route answers in the standard shape, with a request id',
    async () => {
      const answer = await call('/api/v1/smoke-test-no-such-route');
      if (answer.status !== 404) return `expected 404, got ${answer.status}`;
      return typeof field(answer.json, 'error', 'requestId') === 'string'
        ? null
        : 'the error has no requestId';
    },
  ],
];

console.log(`Smoke test against ${base}\n`);
let failures = 0;
for (const [name, check] of checks) {
  const problem = await check().catch((error: unknown) =>
    error instanceof Error ? `${error.name}: ${error.message}` : 'request failed',
  );
  if (problem) failures += 1;
  console.log(`${problem ? 'FAIL' : ' ok '}  ${name}${problem ? `\n        ${problem}` : ''}`);
}
console.log(
  failures === 0
    ? `\nAll ${checks.length} checks passed.`
    : `\n${failures} of ${checks.length} checks failed.`,
);
process.exit(failures === 0 ? 0 : 1);
