import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import { allowedOrigins, type AppConfig, type JobQueue, type Logger } from '@quotering/core';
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
import { healthRoutes } from './routes/health';

export interface AppDependencies {
  config: AppConfig;
  logger: Logger;
  pool: pg.Pool;
  db: Database;
  jobs: JobQueue;
}

declare module 'fastify' {
  interface FastifyInstance {
    deps: AppDependencies;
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

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.decorate('deps', deps);

  registerErrorHandling(app);

  await app.register(helmet, {
    // The API returns JSON only. The web app sets its own content security policy.
    contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
    crossOriginResourcePolicy: { policy: 'same-site' },
  });

  await app.register(cors, {
    origin: allowedOrigins(config),
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
    allowedHeaders: ['content-type', 'x-quotering-csrf', 'idempotency-key'],
    maxAge: 600,
  });

  await app.register(rateLimit, {
    global: true,
    max: config.RATE_LIMIT_PER_MINUTE,
    timeWindow: '1 minute',
    // Probes must keep answering while clients are being limited.
    allowList: (request) => request.url === '/healthz' || request.url === '/readyz',
  });

  await app.register(healthRoutes);

  return app;
}
