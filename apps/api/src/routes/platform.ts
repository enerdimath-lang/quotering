import { platform } from '@quotering/core';
import {
  idSchema,
  okResponseSchema,
  platformPhoneNumberListSchema,
  platformTenantPageSchema,
  platformUserPageSchema,
  searchQuerySchema,
  suspendTenantRequestSchema,
} from '@quotering/shared';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { access, requireSession } from '../plugins/access';

const OK = { ok: true as const };

/** Routes under /api/v1/platform. Each service call re-checks the platform role and writes an audit event. */
export const platformRoutes: FastifyPluginAsyncZod = async (app) => {
  const identity = app.identity;
  const config = { access: access.platform };

  app.get(
    '/tenants',
    {
      config,
      schema: { querystring: searchQuerySchema, response: { 200: platformTenantPageSchema } },
    },
    async (request) => platform.listTenants(identity, requireSession(request).user, request.query),
  );

  app.post(
    '/tenants/:tenantId/suspend',
    {
      config,
      schema: {
        params: z.object({ tenantId: idSchema }),
        body: suspendTenantRequestSchema,
        response: { 200: okResponseSchema },
      },
    },
    async (request) => {
      await platform.setTenantStatus(
        identity,
        requireSession(request).user,
        request.params.tenantId,
        {
          status: 'suspended',
          reason: request.body.reason,
        },
      );
      return OK;
    },
  );

  app.post(
    '/tenants/:tenantId/reactivate',
    {
      config,
      schema: { params: z.object({ tenantId: idSchema }), response: { 200: okResponseSchema } },
    },
    async (request) => {
      await platform.setTenantStatus(
        identity,
        requireSession(request).user,
        request.params.tenantId,
        {
          status: 'active',
        },
      );
      return OK;
    },
  );

  app.get(
    '/phone-numbers',
    { config, schema: { response: { 200: platformPhoneNumberListSchema } } },
    async (request) => ({
      items: await platform.listWaitingNumbers(identity, requireSession(request).user),
    }),
  );
  for (const decision of ['approve', 'reject'] as const) {
    app.post(
      `/phone-numbers/:numberId/${decision}`,
      {
        config,
        schema: { params: z.object({ numberId: idSchema }), response: { 200: okResponseSchema } },
      },
      async (request) => {
        await platform.decideNumber(
          identity,
          requireSession(request).user,
          request.params.numberId,
          decision,
        );
        return OK;
      },
    );
  }

  app.get(
    '/users',
    {
      config,
      schema: { querystring: searchQuerySchema, response: { 200: platformUserPageSchema } },
    },
    async (request) => platform.listUsers(identity, requireSession(request).user, request.query),
  );

  app.post(
    '/users/:userId/disable',
    {
      config,
      schema: { params: z.object({ userId: idSchema }), response: { 200: okResponseSchema } },
    },
    async (request) => {
      await platform.setUserStatus(
        identity,
        requireSession(request).user,
        request.params.userId,
        'disabled',
      );
      return OK;
    },
  );

  app.post(
    '/users/:userId/reset-two-step',
    {
      config,
      schema: { params: z.object({ userId: idSchema }), response: { 200: okResponseSchema } },
    },
    async (request) => {
      await platform.resetTwoStep(identity, requireSession(request).user, request.params.userId);
      return OK;
    },
  );

  app.post(
    '/users/:userId/enable',
    {
      config,
      schema: { params: z.object({ userId: idSchema }), response: { 200: okResponseSchema } },
    },
    async (request) => {
      await platform.setUserStatus(
        identity,
        requireSession(request).user,
        request.params.userId,
        'active',
      );
      return OK;
    },
  );
};
