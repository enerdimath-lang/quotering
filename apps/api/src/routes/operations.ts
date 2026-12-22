import { createHash, timingSafeEqual } from 'node:crypto';
import {
  deleteContactData,
  exportAuditEvents,
  getPlan,
  jobQueueStatus,
  platformJobStatus,
  retryDeadJobs,
  setTenantPlan,
  workerLastSeen,
} from '@quotering/core';
import {
  idSchema,
  planResponseSchema,
  reportPeriodSchema,
  setPlanRequestSchema,
} from '@quotering/shared';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { MetricsRegistry } from '../plugins/metrics';
import { access, requireActor, requireSession } from '../plugins/access';

const tenantParams = z.object({ tenantId: idSchema });

const queueStatusSchema = z.object({
  name: z.string(),
  waiting: z.number().int(),
  active: z.number().int(),
  retrying: z.number().int(),
  failed: z.number().int(),
  completed: z.number().int(),
  dead: z.number().int(),
});

/** Plan and usage, removing a customer's data, and the activity log file, under /api/v1/t/:tenantId. */
export const operationsRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '/plan',
    {
      config: { access: access.tenant('settings:read') },
      schema: { params: tenantParams, response: { 200: planResponseSchema } },
    },
    async (request) => getPlan(app.identity, requireActor(request)),
  );

  app.delete(
    '/contacts/:contactId',
    {
      config: { access: access.tenant('contacts:delete') },
      schema: {
        params: tenantParams.extend({ contactId: idSchema }),
        response: {
          200: z.object({
            contacts: z.number().int(),
            identities: z.number().int(),
            messages: z.number().int(),
            files: z.number().int(),
          }),
        },
      },
    },
    async (request) =>
      deleteContactData(app.evidence, requireActor(request), request.params.contactId),
  );

  app.get(
    '/audit-events/export',
    {
      config: { access: access.tenant('audit:read') },
      schema: {
        params: tenantParams,
        querystring: z
          .object({
            from: z.string(),
            to: z.string(),
            action: z.string().trim().min(1).max(60).optional(),
            actorUserId: idSchema.optional(),
          })
          .superRefine((value, context) => {
            const period = reportPeriodSchema.safeParse({ from: value.from, to: value.to });
            for (const issue of period.error?.issues ?? []) {
              context.addIssue({ code: 'custom', path: issue.path, message: issue.message });
            }
          }),
      },
    },
    async (request, reply) => {
      const { from, to, action, actorUserId } = request.query;
      const file = await exportAuditEvents(
        app.identity,
        requireActor(request),
        { from, to },
        { action, actorUserId },
      );
      return reply
        .header('content-type', file.contentType)
        .header('content-disposition', `attachment; filename="${file.filename}"`)
        .header('x-content-type-options', 'nosniff')
        .header('cache-control', 'no-store')
        .send(file.body);
    },
  );
};

/** The platform's plan changes and queue view, under /api/v1/platform. */
export const platformOperationsRoutes: FastifyPluginAsyncZod = async (app) => {
  app.put(
    '/tenants/:tenantId/plan',
    {
      config: { access: access.platform },
      schema: {
        params: tenantParams,
        body: setPlanRequestSchema,
        response: { 200: z.object({ ok: z.literal(true) }) },
      },
    },
    async (request) => {
      await setTenantPlan(
        app.identity,
        requireSession(request).user,
        request.params.tenantId,
        request.body,
      );
      return { ok: true as const };
    },
  );

  app.get(
    '/jobs',
    {
      config: { access: access.platform },
      schema: {
        response: {
          200: z.object({
            items: z.array(queueStatusSchema),
            worker: z.object({ running: z.boolean(), lastSeenAt: z.iso.datetime().nullable() }),
          }),
        },
      },
    },
    async (request) => platformJobStatus(app.identity, requireSession(request).user),
  );

  app.post(
    '/jobs/:queue/retry',
    {
      config: { access: access.platform },
      schema: {
        params: z.object({ queue: z.string().max(60) }),
        response: { 200: z.object({ retried: z.number().int() }) },
      },
    },
    async (request) =>
      retryDeadJobs(app.identity, requireSession(request).user, request.params.queue),
  );
};

const digest = (value: string) => createHash('sha256').update(value).digest();

/**
 * Prometheus text at /metrics, for a scraper that presents `METRICS_TOKEN`. Without the setting the
 * address does not exist. It shows counts and timings only: no tenant, user or customer data.
 */
export function metricsRoutes(registry: MetricsRegistry): FastifyPluginAsyncZod {
  return async (app) => {
    const token = app.deps.config.METRICS_TOKEN;
    if (!token) return;
    const expected = digest(`Bearer ${token}`);
    app.get('/metrics', { config: { rateLimit: false } }, async (request, reply) => {
      const given = digest(request.headers.authorization ?? '');
      if (!timingSafeEqual(given, expected)) return reply.status(401).send();
      const queues = await jobQueueStatus(app.deps).catch(() => []);
      const seen = await workerLastSeen(app.deps).catch(() => null);
      return reply
        .header('content-type', 'text/plain; version=0.0.4; charset=utf-8')
        .header('cache-control', 'no-store')
        .send(registry.render(queues, seen));
    });
  };
}
