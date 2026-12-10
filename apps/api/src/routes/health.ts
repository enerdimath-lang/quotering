import {
  healthResponseSchema,
  metaResponseSchema,
  readinessResponseSchema,
} from '@quotering/shared';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { access } from '../plugins/access';

export const APP_VERSION = '0.1.0';

export const healthRoutes: FastifyPluginAsyncZod = async (app) => {
  /** Liveness: the process is up. Touches nothing external, so it cannot be dragged down by a dependency. */
  app.get(
    '/healthz',
    { logLevel: 'warn', schema: { response: { 200: healthResponseSchema } } },
    async () => ({ status: 'ok' as const }),
  );

  /** Readiness: the process can serve requests. 503 tells the load balancer to stop sending traffic. */
  app.get(
    '/readyz',
    {
      logLevel: 'warn',
      schema: { response: { 200: readinessResponseSchema, 503: readinessResponseSchema } },
    },
    async (_request, reply) => {
      const { pool, jobs } = app.deps;
      const database = await pool
        .query('select 1')
        .then(() => true)
        .catch(() => false);
      const queue = database ? await jobs.isHealthy() : false;
      const checks = [
        { name: 'database', ok: database },
        { name: 'job_queue', ok: queue },
      ];
      const ready = checks.every((check) => check.ok);
      return reply
        .status(ready ? 200 : 503)
        .send({ status: ready ? ('ready' as const) : ('not_ready' as const), checks });
    },
  );

  app.get(
    '/api/v1/meta',
    { config: { access: access.public }, schema: { response: { 200: metaResponseSchema } } },
    async () => ({
      name: 'quotering-api',
      version: APP_VERSION,
      environment: app.deps.config.NODE_ENV,
    }),
  );
};
