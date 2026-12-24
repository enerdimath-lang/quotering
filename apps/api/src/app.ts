import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import {
  allowedOrigins,
  createSender,
  type ChannelSender,
  type MessagingDeps,
  type AppConfig,
  type MfaDeps,
  type JobQueue,
  type Logger,
  createAiProvider,
  createCalendar,
  createFileStorage,
  createIntegrations,
  type CrmProvider,
  type IntegrationDeps,
  type PaymentDeps,
  type ReviewDeps,
  publicApiUrl,
  type AiProvider,
  type EvidenceDeps,
  type FileStorage,
  type QuoteDeps,
  parseCredentialsKey,
  type CalendarProvider,
  type SchedulingDeps,
  tracedFetch,
} from '@quotering/core';
import { newId, type Database } from '@quotering/db';
import Fastify, {
  type FastifyBaseLogger,
  type FastifyInstance,
  type RawReplyDefaultExpression,
  type RawRequestDefaultExpression,
  type RawServerDefault,
} from 'fastify';
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import type pg from 'pg';
import { registerErrorHandling } from './errors';
import { registerAccessControl } from './plugins/access';
import { authRoutes } from './routes/auth';
import { healthRoutes } from './routes/health';
import { platformRoutes } from './routes/platform';
import { leadRoutes } from './routes/leads';
import { chatRoutes, conversationRoutes } from './routes/conversations';
import { publicRoutes } from './routes/public';
import { evidencePublicRoutes, evidenceRoutes, fileRoutes } from './routes/evidence';
import { pricingRoutes, quotePublicRoutes } from './routes/pricing';
import { reportRoutes } from './routes/reports';
import { metricsRoutes, operationsRoutes, platformOperationsRoutes } from './routes/operations';
import { MetricsRegistry, registerMetrics } from './plugins/metrics';
import { feedbackPublicRoutes, growthRoutes, stripeWebhookRoutes } from './routes/growth';
import {
  integrationCallbackRoutes,
  integrationRoutes,
  publicApiRoutes,
} from './routes/integrations';
import { calendarCallbackRoutes, schedulingRoutes } from './routes/scheduling';
import { setupRoutes } from './routes/setup';
import { telephonyRoutes } from './routes/telephony';
import { twilioWebhookRoutes } from './routes/twilioWebhooks';
import { tenantRoutes } from './routes/tenant';

export interface AppDependencies {
  config: AppConfig;
  logger: Logger;
  pool: pg.Pool;
  db: Database;
  jobs: JobQueue;
  /** Sends text messages. Defaults to what the configuration asks for. */
  sender?: ChannelSender;
  /** The external calendar service. Defaults to what the configuration provides. */
  calendar?: CalendarProvider | null;
  /** Where uploaded files are kept. Defaults to what the configuration asks for. */
  storage?: FileStorage;
  /** The customer system to copy leads to. Defaults to what the configuration provides. */
  crm?: CrmProvider | null;
  /** Sends webhook notifications and resolves their hosts. Replaceable in tests. */
  webhookFetch?: typeof fetch;
  lookupHost?: (host: string) => Promise<string[]>;
  /** Reaches Stripe. Replaceable in tests. */
  stripeFetch?: typeof fetch;
  /** Looks at photos. Defaults to what the configuration asks for. */
  ai?: AiProvider;
  /** Replaceable in tests, to see which jobs were enqueued. */
  enqueuer?: Pick<JobQueue, 'enqueue'>;
  /** Overridable clock for tests. */
  now?: () => Date;
}

declare module 'fastify' {
  interface FastifyInstance {
    deps: AppDependencies;
    identity: MfaDeps;
    messaging: MessagingDeps;
    scheduling: SchedulingDeps;
    pricing: QuoteDeps;
    evidence: EvidenceDeps;
    integrations: IntegrationDeps;
    payments: PaymentDeps;
    reviews: ReviewDeps;
  }
}

export type App = FastifyInstance<
  RawServerDefault,
  RawRequestDefaultExpression,
  RawReplyDefaultExpression,
  FastifyBaseLogger,
  ZodTypeProvider
>;

/** Builds the HTTP application. Does not listen; tests drive it with `app.inject`. */
export async function buildApp(deps: AppDependencies): Promise<App> {
  const { config } = deps;
  const hops = config.TRUST_PROXY_HOPS;
  const app: App = Fastify<
    RawServerDefault,
    RawRequestDefaultExpression,
    RawReplyDefaultExpression,
    FastifyBaseLogger
  >({
    loggerInstance: deps.logger,
    genReqId: () => newId(),
    bodyLimit: 1024 * 1024,
    // Trust forwarded headers only from the configured number of proxies nearest to the API.
    trustProxy: hops > 0 ? (_address: string, hop: number) => hop < hops : false,
    routerOptions: { ignoreTrailingSlash: true },
  }).withTypeProvider<ZodTypeProvider>();

  // Each vendor adapter logs its calls through the process logger: see tracedFetch.
  const adapters = { logger: deps.logger };

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.decorate('deps', deps);
  app.decorate('identity', {
    db: deps.db,
    jobs: deps.enqueuer ?? deps.jobs,
    logger: deps.logger,
    webOrigin: config.WEB_ORIGIN,
    secretsKey: createIntegrations(config).credentialsKey,
    ...(deps.now ? { now: deps.now } : {}),
  });

  app.decorate('messaging', {
    db: deps.db,
    jobs: deps.enqueuer ?? deps.jobs,
    sender: deps.sender ?? createSender(config, adapters),
    whatsappEnabled: config.WHATSAPP_ENABLED,
    ...(deps.now ? { now: deps.now } : {}),
  });

  const configured = createCalendar(config, adapters);
  app.decorate('scheduling', {
    ...app.messaging,
    calendar: deps.calendar === undefined ? configured.calendar : deps.calendar,
    // A calendar supplied directly, as tests do, still needs a key for what it stores.
    credentialsKey:
      configured.credentialsKey ??
      (config.CREDENTIALS_ENCRYPTION_KEY
        ? parseCredentialsKey(config.CREDENTIALS_ENCRYPTION_KEY)
        : null),
  });

  app.decorate('pricing', { ...app.messaging, webOrigin: config.WEB_ORIGIN });
  const files = createFileStorage(config, adapters);
  app.decorate('evidence', {
    ...app.messaging,
    storage: deps.storage ?? files.storage,
    fileKey: files.fileKey,
    ai: deps.ai ?? createAiProvider(config, adapters),
    webOrigin: config.WEB_ORIGIN,
    apiUrl: publicApiUrl(config),
  });

  const integrations = createIntegrations(config, adapters);
  app.decorate('integrations', {
    ...app.messaging,
    crm: deps.crm === undefined ? integrations.crm : deps.crm,
    credentialsKey: integrations.credentialsKey,
    webhookFetch: deps.webhookFetch ?? tracedFetch(deps.logger, 'webhook'),
    ...(deps.lookupHost ? { lookupHost: deps.lookupHost } : {}),
  });

  app.decorate('payments', {
    ...app.messaging,
    credentialsKey: integrations.credentialsKey,
    webOrigin: config.WEB_ORIGIN,
    apiUrl: publicApiUrl(config),
    stripeFetch: deps.stripeFetch ?? tracedFetch(deps.logger, 'stripe'),
  });
  app.decorate('reviews', { ...app.messaging, webOrigin: config.WEB_ORIGIN });

  registerErrorHandling(app);
  // The id on every log line of a request, handed back so a person reporting a problem can quote
  // it. Always our own: an id supplied by the caller is never adopted.
  app.addHook('onRequest', async (request, reply) => {
    reply.header('x-request-id', request.id);
  });
  const metrics = new MetricsRegistry();
  registerMetrics(app, metrics);

  await app.register(helmet, {
    // The API returns JSON only. The web app sets its own content security policy.
    contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
    crossOriginResourcePolicy: { policy: 'same-site' },
  });

  await app.register(cors, {
    origin: allowedOrigins(config),
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
    allowedHeaders: [
      'content-type',
      'x-quotering-csrf',
      'idempotency-key',
      'x-chat-token',
      'x-link-token',
      'x-file-name',
    ],
    exposedHeaders: ['x-request-id'],
    maxAge: 600,
  });

  await app.register(rateLimit, {
    global: true,
    max: config.RATE_LIMIT_PER_MINUTE,
    timeWindow: '1 minute',
    // Probes must keep answering while clients are being limited.
    allowList: (request) => request.url === '/healthz' || request.url === '/readyz',
  });

  await app.register(cookie);
  registerAccessControl(app);

  await app.register(healthRoutes);
  await app.register(authRoutes, { prefix: '/api/v1/auth' });
  await app.register(tenantRoutes, { prefix: '/api/v1/t/:tenantId' });
  await app.register(setupRoutes, { prefix: '/api/v1/t/:tenantId' });
  await app.register(leadRoutes, { prefix: '/api/v1/t/:tenantId' });
  await app.register(telephonyRoutes, { prefix: '/api/v1/t/:tenantId' });
  await app.register(schedulingRoutes, { prefix: '/api/v1/t/:tenantId' });
  await app.register(calendarCallbackRoutes, { prefix: '/api/v1/integrations' });
  await app.register(pricingRoutes, { prefix: '/api/v1/t/:tenantId' });
  await app.register(evidenceRoutes, { prefix: '/api/v1/t/:tenantId' });
  await app.register(reportRoutes, { prefix: '/api/v1/t/:tenantId' });
  await app.register(integrationRoutes, { prefix: '/api/v1/t/:tenantId' });
  await app.register(growthRoutes, { prefix: '/api/v1/t/:tenantId' });
  await app.register(operationsRoutes, { prefix: '/api/v1/t/:tenantId' });
  await app.register(platformOperationsRoutes, { prefix: '/api/v1/platform' });
  await app.register(metricsRoutes(metrics));
  await app.register(feedbackPublicRoutes, { prefix: '/api/v1/public' });
  await app.register(stripeWebhookRoutes);
  await app.register(integrationCallbackRoutes, { prefix: '/api/v1/integrations' });
  await app.register(publicApiRoutes, { prefix: '/api/v1/ext' });
  await app.register(fileRoutes, { prefix: '/api/v1/files' });
  await app.register(conversationRoutes, { prefix: '/api/v1/t/:tenantId' });
  await app.register(twilioWebhookRoutes);
  await app.register(publicRoutes, { prefix: '/api/v1/public' });
  await app.register(chatRoutes, { prefix: '/api/v1/public' });
  await app.register(quotePublicRoutes, { prefix: '/api/v1/public' });
  await app.register(evidencePublicRoutes, { prefix: '/api/v1/public' });
  await app.register(platformRoutes, { prefix: '/api/v1/platform' });

  return app;
}
