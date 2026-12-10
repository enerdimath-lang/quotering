import { getPublicRequestForm, submitPublicRequest } from '@quotering/core';
import {
  publicLeadRequestSchema,
  publicLeadResponseSchema,
  publicRequestFormSchema,
} from '@quotering/shared';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { access } from '../plugins/access';

const slugParams = z.object({ slug: z.string().min(3).max(63) });

/**
 * Pages anyone can reach without signing in, under /api/v1/public. The business is named by the
 * slug in the address and by nothing else: no tenant id is accepted from the caller.
 */
export const publicRoutes: FastifyPluginAsyncZod = async (app) => {
  const deps = app.identity;
  const perAddress = {
    rateLimit: {
      max: app.deps.config.PUBLIC_FORM_RATE_LIMIT_PER_10_MIN,
      timeWindow: '10 minutes',
    },
  };

  app.get(
    '/b/:slug/request-form',
    {
      config: { access: access.public },
      schema: { params: slugParams, response: { 200: publicRequestFormSchema } },
    },
    async (request) => getPublicRequestForm(deps, request.params.slug),
  );

  app.post(
    '/b/:slug/requests',
    {
      config: { access: access.public, ...perAddress },
      // A request for work is small. Refuse anything larger before reading it.
      bodyLimit: 16 * 1024,
      schema: {
        params: slugParams,
        body: publicLeadRequestSchema,
        response: { 202: publicLeadResponseSchema },
      },
    },
    async (request, reply) => {
      const result = await submitPublicRequest(deps, request.params.slug, request.body);
      if (!result.stored) {
        // Counted for monitoring. Nothing the sender typed is logged.
        request.log.info({ event: 'public_request.discarded', reason: result.reason });
      }
      // The same answer in every case: a bot cannot tell that it was recognised, and a repeated
      // submission cannot be told apart from the first.
      return reply.status(202).send({ received: true as const });
    },
  );
};
