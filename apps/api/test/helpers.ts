import type { InjectOptions } from 'fastify';
import {
  createLogger,
  JobQueue,
  accountEmailJob,
  sendAccountEmail,
  loadConfig,
  MemoryMailer,
  aiTurnJob,
  deliverWebhook,
  reviewRequestJob,
  sendReviewRequest,
  integrationSyncJob,
  MockCrm,
  runIntegrationSync,
  webhookDeliverJob,
  analyseEvidence,
  calendarSyncJob,
  evidenceAnalyseJob,
  MemoryStorage,
  quoteFollowUpJob,
  runQuoteFollowUp,
  MockCalendar,
  reminderJob,
  sendReminder,
  syncAppointment,
  followUpJob,
  emergencyCallOutJob,
  runEmergencyCallOut,
  sendStaffEmail,
  sendStaffText,
  staffEmailJob,
  staffTextJob,
  MockAiProvider,
  MockSender,
  recoverCallJob,
  recoverMissedCall,
  sendMessageJob,
  runAiTurn,
  runFollowUp,
  sendQueuedMessage,
  type AppConfig,
} from '@quotering/core';
import { createDatabase, createPool } from '@quotering/db';
import { testUrls, withAdmin } from '@quotering/db/testing';
import type pg from 'pg';
import { buildApp, type App } from '../src/app';

/** Not a real credential: signs provider events in tests. */
export const TEST_TWILIO_TOKEN = 'test-twilio-auth-token';

export interface TestApp {
  app: App;
  pool: pg.Pool;
  jobs: JobQueue;
  mailer: MemoryMailer;
  config: AppConfig;
  /** Records every text message the app tried to send. Reaches nobody. */
  sender: MockSender;
  /** Holds uploaded files in memory. */
  storage: MemoryStorage;
  /** Stands in for Google Calendar. */
  calendar: MockCalendar;
  /** Stands in for Jobber. */
  crm: MockCrm;
  /** Every notification the app tried to send, and the answers to give, in order. */
  webhooks: {
    calls: Array<{ url: string; headers: Record<string, string>; body: string }>;
    answers: Array<number | Error>;
  };
  /** Stands in for Stripe: the calls made, and the statuses to answer with, in order. */
  stripe: {
    calls: Array<{ url: string; headers: Record<string, string>; body: string }>;
    answers: number[];
    /** Runs while Stripe is "answering", once. */
    during?: (() => Promise<unknown>) | undefined;
  };
  /** The rule-based assistant. Tests can queue exact outputs on it. */
  ai: MockAiProvider;
  /** Jobs enqueued through the messaging services and not yet run. */
  pendingJobs: Array<{ name: string; data: unknown; startAfter?: Date | undefined }>;
  /** Runs pending telephony jobs the way the worker would: all of them, or the first `limit`. */
  runJobs: (limit?: number) => Promise<string[]>;
  /** Notifications to the business's own people that wait. Kept apart from `pendingJobs`. */
  staffJobs: Array<{ name: string; data: unknown; startAfter?: Date | undefined }>;
  /** Runs the waiting staff notifications whose time has come. */
  runStaffJobs: () => Promise<string[]>;
  /** Sends the account emails that wait, as the worker would. `call` does this after each request. */
  runMailJobs: () => Promise<void>;
  numbersWait: boolean;
  emailsUnconfirmed: boolean;
  close: () => Promise<void>;
}

export interface TestAppOptions {
  env?: Record<string, string>;
  /** Replace the pool, for example with one that cannot connect. */
  pool?: pg.Pool;
  /** Fixed clock, for expiry tests. */
  now?: () => Date;
  /** Leave added phone numbers waiting for the platform. By default `call` approves them. */
  numbersWait?: boolean;
  /** Hold people to confirming their address. By default `call` confirms it when that is needed. */
  emailsUnconfirmed?: boolean;
  /** Register extra routes before the app is ready. */
  configure?: (app: App) => void | Promise<void>;
}

export async function createTestApp(options: TestAppOptions = {}): Promise<TestApp> {
  const { appUrl } = testUrls();
  const config = loadConfig({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL: appUrl,
    WEB_ORIGIN: 'http://localhost:5173',
    RATE_LIMIT_PER_MINUTE: '10000',
    AUTH_RATE_LIMIT_PER_5_MIN: '10000',
    PUBLIC_FORM_RATE_LIMIT_PER_10_MIN: '10000',
    PUBLIC_API_URL: 'https://api.quotering.test',
    // A fixed test key, so the app and the job runner below read each other's stored credentials.
    CREDENTIALS_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
    TWILIO_AUTH_TOKEN: TEST_TWILIO_TOKEN,
    ...options.env,
  });
  const logger = createLogger({ name: 'api-test', level: 'silent' });
  const pool = options.pool ?? createPool(appUrl, { max: 4 });
  const jobs = new JobQueue({ connectionString: appUrl, logger, max: 2 });
  await jobs.start();
  const mailer = new MemoryMailer();
  // Stands in for Twilio, so signed delivery reports find the messages it "sent".
  const sender = new MockSender('twilio');
  const pendingJobs: TestApp['pendingJobs'] = [];
  const staffJobs: TestApp['staffJobs'] = [];
  const mailJobs: unknown[] = [];
  // Enqueues for real, in the caller's transaction, and remembers the job so a test can run it.
  const enqueuer: Pick<JobQueue, 'enqueue'> = {
    enqueue: async (job, data, enqueueOptions) => {
      // Not put in the shared queue: a worker test running beside this one would make a new link.
      if (job.name === accountEmailJob.name) {
        mailJobs.push(data);
        return 'test-mail';
      }
      const id = await jobs.enqueue(job, data, enqueueOptions);
      const startAfter = enqueueOptions?.startAfter;
      (job.name.startsWith('staff.') ? staffJobs : pendingJobs).push({
        name: job.name,
        data,
        startAfter: startAfter instanceof Date ? startAfter : undefined,
      });
      return id;
    },
  };
  const messaging = {
    db: createDatabase(pool),
    jobs: enqueuer,
    sender,
    whatsappEnabled: config.WHATSAPP_ENABLED,
    ...(options.now ? { now: options.now } : {}),
  };
  const ai = new MockAiProvider();
  const calendar = new MockCalendar();
  const scheduling = {
    ...messaging,
    calendar,
    credentialsKey: Buffer.alloc(32, 7),
  };
  const assistant = { ...messaging, ai };
  const storage = new MemoryStorage();
  const quoting = { ...messaging, webOrigin: config.WEB_ORIGIN };
  const evidence = {
    ...messaging,
    storage,
    // Links are signed by the app, which draws its own key. The job runner only reads files.
    fileKey: Buffer.alloc(32, 9),
    ai,
    webOrigin: config.WEB_ORIGIN,
    apiUrl: 'https://api.quotering.test',
  };
  const crm = new MockCrm();
  const webhooks: TestApp['webhooks'] = { calls: [], answers: [] };
  const webhookFetch = ((url: string, init: RequestInit) => {
    webhooks.calls.push({
      url,
      headers: init.headers as Record<string, string>,
      body: typeof init.body === 'string' ? init.body : '',
    });
    const answer = webhooks.answers.shift() ?? 200;
    if (answer instanceof Error) return Promise.reject(answer);
    return Promise.resolve(new Response(null, { status: answer }));
  }) as typeof fetch;
  // Test hosts resolve to a public documentation address; "private.example" to a private one.
  const lookupHost = (host: string) =>
    Promise.resolve(host.startsWith('private.') ? ['10.0.0.5'] : ['203.0.113.10']);
  const integrations = {
    ...messaging,
    crm,
    credentialsKey: Buffer.alloc(32, 7),
    webhookFetch,
    lookupHost,
  };
  const stripe: TestApp['stripe'] = { calls: [], answers: [] };
  let sessions = 0;
  const stripeFetch = (async (url: string, init: RequestInit) => {
    const during = stripe.during;
    stripe.during = undefined;
    await during?.();
    stripe.calls.push({
      url,
      headers: init.headers as Record<string, string>,
      body: typeof init.body === 'string' ? init.body : '',
    });
    const status = stripe.answers.shift() ?? 200;
    if (status !== 200) {
      return new Response('{"error":{"message":"refused"}}', { status });
    }
    sessions += 1;
    const id = `cs_test_${Date.now().toString(36)}${sessions}`;
    return Promise.resolve(
      new Response(JSON.stringify({ id, url: `https://checkout.stripe.test/${id}` }), {
        status: 200,
      }),
    );
  }) as typeof fetch;
  const reviews = { ...messaging, webOrigin: config.WEB_ORIGIN };
  const runJobs = async (limit = Number.POSITIVE_INFINITY) => {
    const outcomes: string[] = [];
    while (outcomes.length < limit) {
      // A job scheduled for later waits until the test's clock reaches it.
      const current = (options.now ?? (() => new Date()))();
      const index = pendingJobs.findIndex((job) => !job.startAfter || job.startAfter <= current);
      const next = index === -1 ? undefined : pendingJobs.splice(index, 1)[0];
      if (!next) break;
      if (next.name === recoverCallJob.name) {
        outcomes.push(await recoverMissedCall(messaging, recoverCallJob.schema.parse(next.data)));
      } else if (next.name === sendMessageJob.name) {
        outcomes.push(await sendQueuedMessage(messaging, sendMessageJob.schema.parse(next.data)));
      } else if (next.name === aiTurnJob.name) {
        outcomes.push(await runAiTurn(assistant, aiTurnJob.schema.parse(next.data)));
      } else if (next.name === calendarSyncJob.name) {
        outcomes.push(await syncAppointment(scheduling, calendarSyncJob.schema.parse(next.data)));
      } else if (next.name === reminderJob.name) {
        outcomes.push(await sendReminder(scheduling, reminderJob.schema.parse(next.data)));
      } else if (next.name === quoteFollowUpJob.name) {
        outcomes.push(await runQuoteFollowUp(quoting, quoteFollowUpJob.schema.parse(next.data)));
      } else if (next.name === evidenceAnalyseJob.name) {
        outcomes.push(await analyseEvidence(evidence, evidenceAnalyseJob.schema.parse(next.data)));
      } else if (next.name === integrationSyncJob.name) {
        outcomes.push(
          await runIntegrationSync(integrations, integrationSyncJob.schema.parse(next.data)),
        );
      } else if (next.name === webhookDeliverJob.name) {
        outcomes.push(
          await deliverWebhook(integrations, webhookDeliverJob.schema.parse(next.data)),
        );
      } else if (next.name === reviewRequestJob.name) {
        outcomes.push(await sendReviewRequest(reviews, reviewRequestJob.schema.parse(next.data)));
      } else if (next.name === followUpJob.name) {
        outcomes.push(await runFollowUp(assistant, followUpJob.schema.parse(next.data)));
      }
    }
    return outcomes;
  };
  const alerts = { ...messaging, mailer, webOrigin: config.WEB_ORIGIN };
  const runStaffJobs = async () => {
    const outcomes: string[] = [];
    for (;;) {
      const current = (options.now ?? (() => new Date()))();
      const index = staffJobs.findIndex((job) => !job.startAfter || job.startAfter <= current);
      const next = index === -1 ? undefined : staffJobs.splice(index, 1)[0];
      if (!next) return outcomes;
      if (next.name === staffEmailJob.name) {
        outcomes.push(await sendStaffEmail(alerts, staffEmailJob.schema.parse(next.data)));
      } else if (next.name === staffTextJob.name) {
        outcomes.push(await sendStaffText(alerts, staffTextJob.schema.parse(next.data)));
      } else if (next.name === emergencyCallOutJob.name) {
        outcomes.push(
          await runEmergencyCallOut(alerts, emergencyCallOutJob.schema.parse(next.data)),
        );
      }
    }
  };
  const runMailJobs = async () => {
    for (const data of mailJobs.splice(0)) {
      await sendAccountEmail(alerts, accountEmailJob.schema.parse(data));
    }
  };
  const app = await buildApp({
    sender,
    crm,
    webhookFetch,
    lookupHost,
    stripeFetch,
    calendar,
    storage,
    ai,
    enqueuer,
    config,
    logger,
    pool,
    db: createDatabase(pool),
    jobs,
    ...(options.now ? { now: options.now } : {}),
  });
  await options.configure?.(app);
  await app.ready();
  return {
    app,
    pool,
    jobs,
    mailer,
    config,
    sender,
    ai,
    calendar,
    storage,
    crm,
    webhooks,
    stripe,
    pendingJobs,
    runJobs,
    staffJobs,
    runStaffJobs,
    runMailJobs,
    numbersWait: options.numbersWait ?? false,
    emailsUnconfirmed: options.emailsUnconfirmed ?? false,
    close: async () => {
      await app.close();
      await jobs.stop();
      await pool.end().catch(() => undefined);
    },
  };
}

// ---- Identity helpers ----

let counter = 0;
export const uniqueEmail = (label = 'user') =>
  `${label}-${Date.now().toString(36)}-${(counter += 1)}-${Math.random().toString(36).slice(2, 8)}@example.test`;

export const STRONG_PASSWORD = 'correct horse battery staple 42';

export interface Actor {
  cookie: string;
  email: string;
  password: string;
  userId: string;
  tenantId: string;
}

/** Extracts the session cookie pair (`name=value`) from a response. */
export function sessionCookie(response: {
  cookies: Array<{ name: string; value: string }>;
}): string {
  const found = response.cookies.find((c) => c.name.endsWith('qr_session'));
  if (!found?.value) throw new Error('No session cookie was set');
  return `${found.name}=${found.value}`;
}

export function tokenFromMail(mail: { text: string } | undefined): string {
  const match = mail ? /token=([\w%.~-]+)/.exec(mail.text) : null;
  if (!match?.[1]) throw new Error('No token link in mail');
  return decodeURIComponent(match[1]);
}

/** Sends a request the way the web app does: with the CSRF header, and a cookie when given. */
export async function call(
  t: TestApp,
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  url: string,
  options: { cookie?: string | undefined; body?: unknown; headers?: Record<string, string> } = {},
) {
  const request: InjectOptions = {
    method,
    url,
    headers: {
      'x-quotering-csrf': '1',
      ...(options.cookie ? { cookie: options.cookie } : {}),
      ...options.headers,
    },
    ...(options.body !== undefined ? { payload: options.body as object } : {}),
  };
  // Stands in for opening the emailed link, which most tests are not about.
  const tenant = /\/t\/([\w-]+)\/(invitations|mode)$/.exec(url)?.[1];
  if (method === 'POST' && tenant && !t.emailsUnconfirmed) {
    await withAdmin((admin) =>
      admin.query(
        `update users set email_verified_at = now() where email_verified_at is null
           and id in (select user_id from memberships where tenant_id::text = $1)`,
        [tenant],
      ),
    );
  }
  const response = await t.app.inject(request);
  await t.runMailJobs();
  // Stands in for the platform confirming the number, which most tests are not about.
  if (
    method === 'POST' &&
    url.endsWith('/phone-numbers') &&
    response.statusCode === 201 &&
    !t.numbersWait
  ) {
    const { id } = response.json<{ id: string }>();
    await withAdmin((admin) =>
      admin.query('update phone_numbers set approved_at = now() where id = $1', [id]),
    );
  }
  return response;
}

/** Registers a new user with a new business and returns their session. */
export async function signUp(
  t: TestApp,
  overrides: { email?: string; businessName?: string; name?: string } = {},
): Promise<Actor> {
  const email = overrides.email ?? uniqueEmail('owner');
  const response = await call(t, 'POST', '/api/v1/auth/register', {
    body: {
      name: overrides.name ?? 'Olivia Owner',
      email,
      password: STRONG_PASSWORD,
      businessName:
        overrides.businessName ?? `Acme Plumbing ${Math.random().toString(36).slice(2, 8)}`,
    },
  });
  if (response.statusCode !== 201) {
    throw new Error(`Sign-up failed: ${response.statusCode} ${response.body}`);
  }
  const body = response.json<{ user: { id: string }; memberships: Array<{ tenantId: string }> }>();
  const tenantId = body.memberships[0]?.tenantId;
  if (!tenantId) throw new Error('Sign-up returned no membership');
  return {
    cookie: sessionCookie(response),
    email,
    password: STRONG_PASSWORD,
    userId: body.user.id,
    tenantId,
  };
}

/** Invites a new person into the owner's business and accepts as a brand-new account. */
export async function addMember(
  t: TestApp,
  owner: Actor,
  role: 'owner' | 'admin' | 'dispatcher' | 'technician' | 'analyst',
): Promise<Actor & { membershipId: string }> {
  const email = uniqueEmail(role);
  const invite = await call(t, 'POST', `/api/v1/t/${owner.tenantId}/invitations`, {
    cookie: owner.cookie,
    body: { email, role },
  });
  if (invite.statusCode !== 201)
    throw new Error(`Invite failed: ${invite.statusCode} ${invite.body}`);
  const token = tokenFromMail(t.mailer.last(email));
  const accept = await call(t, 'POST', '/api/v1/auth/invitations/accept', {
    body: { token, name: `Test ${role}`, password: STRONG_PASSWORD },
  });
  if (accept.statusCode !== 200)
    throw new Error(`Accept failed: ${accept.statusCode} ${accept.body}`);
  const cookie = sessionCookie(accept);
  const members = await call(t, 'GET', `/api/v1/t/${owner.tenantId}/members`, {
    cookie: owner.cookie,
  });
  const member = members
    .json<{ items: Array<{ id: string; userId: string; email: string }> }>()
    .items.find((m) => m.email === email);
  if (!member) throw new Error('New member not listed');
  return {
    cookie,
    email,
    password: STRONG_PASSWORD,
    userId: member.userId,
    tenantId: owner.tenantId,
    membershipId: member.id,
  };
}
