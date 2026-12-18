import { createHash } from 'node:crypto';
import {
  AppError,
  completeIntegrationConnection,
  createApiKey,
  createLeadForApi,
  createWebhookEndpoint,
  deleteWebhookEndpoint,
  disconnectIntegration,
  listApiKeys,
  listIntegrations,
  listLeadsForApi,
  listSyncRecords,
  listWebhookDeliveries,
  listWebhookEndpoints,
  resolveTenantAccess,
  retrySyncRecord,
  retryWebhookDelivery,
  revokeApiKey,
  startIntegrationConnection,
  tenantOfState,
} from '@quotering/core';
import {
  apiKeyListSchema,
  createApiKeyRequestSchema,
  createApiKeyResponseSchema,
  createWebhookRequestSchema,
  createWebhookResponseSchema,
  idSchema,
  INTEGRATION_PROVIDERS,
  integrationConnectionSchema,
  integrationConnectResponseSchema,
  okResponseSchema,
  publicApiCreateLeadSchema,
  publicApiLeadListSchema,
  publicApiLeadSchema,
  roleHasPermission,
  syncListQuerySchema,
  syncRecordListSchema,
  webhookDeliveryListSchema,
  webhookEndpointListSchema,
} from '@quotering/shared';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { access, requireActor, requireApiActor, requireSession } from '../plugins/access';

const tenantParams = z.object({ tenantId: idSchema });
const providerParams = tenantParams.extend({ provider: z.enum(INTEGRATION_PROVIDERS) });
const idParams = tenantParams.extend({ id: idSchema });
const ok = { ok: true } as const;

/** Connections, webhooks and API keys, under /api/v1/t/:tenantId. */
export const integrationRoutes: FastifyPluginAsyncZod = async (app) => {
  const deps = app.integrations;
  const read = { access: access.tenant('integrations:read', 'integrations') };
  const manage = { access: access.tenant('integrations:manage', 'integrations') };

  app.get(
    '/integrations',
    {
      config: read,
      schema: {
        params: tenantParams,
        response: { 200: z.object({ items: z.array(integrationConnectionSchema) }) },
      },
    },
    async (request) => listIntegrations(deps, requireActor(request)),
  );
  app.post(
    '/integrations/:provider/connect',
    {
      config: manage,
      schema: { params: providerParams, response: { 200: integrationConnectResponseSchema } },
    },
    async (request) =>
      startIntegrationConnection(deps, requireActor(request), request.params.provider),
  );
  app.delete(
    '/integrations/:provider',
    { config: manage, schema: { params: providerParams, response: { 200: okResponseSchema } } },
    async (request) => {
      await disconnectIntegration(deps, requireActor(request), request.params.provider);
      return ok;
    },
  );
  app.get(
    '/integrations/sync-records',
    {
      config: read,
      schema: {
        params: tenantParams,
        querystring: syncListQuerySchema,
        response: { 200: syncRecordListSchema },
      },
    },
    async (request) => listSyncRecords(deps, requireActor(request), request.query),
  );
  app.post(
    '/integrations/sync-records/:id/retry',
    { config: manage, schema: { params: idParams, response: { 200: okResponseSchema } } },
    async (request) => {
      await retrySyncRecord(deps, requireActor(request), request.params.id);
      return ok;
    },
  );

  app.get(
    '/webhooks',
    {
      config: read,
      schema: { params: tenantParams, response: { 200: webhookEndpointListSchema } },
    },
    async (request) => listWebhookEndpoints(deps, requireActor(request)),
  );
  app.post(
    '/webhooks',
    {
      config: manage,
      schema: {
        params: tenantParams,
        body: createWebhookRequestSchema,
        response: { 201: createWebhookResponseSchema },
      },
    },
    async (request, reply) =>
      reply
        .status(201)
        .send(await createWebhookEndpoint(deps, requireActor(request), request.body)),
  );
  app.delete(
    '/webhooks/:id',
    { config: manage, schema: { params: idParams, response: { 200: okResponseSchema } } },
    async (request) => {
      await deleteWebhookEndpoint(deps, requireActor(request), request.params.id);
      return ok;
    },
  );
  app.get(
    '/webhooks/:id/deliveries',
    { config: read, schema: { params: idParams, response: { 200: webhookDeliveryListSchema } } },
    async (request) => listWebhookDeliveries(deps, requireActor(request), request.params.id),
  );
  app.post(
    '/webhook-deliveries/:id/retry',
    { config: manage, schema: { params: idParams, response: { 200: okResponseSchema } } },
    async (request) => {
      await retryWebhookDelivery(deps, requireActor(request), request.params.id);
      return ok;
    },
  );

  app.get(
    '/api-keys',
    { config: read, schema: { params: tenantParams, response: { 200: apiKeyListSchema } } },
    async (request) => listApiKeys(app.identity, requireActor(request)),
  );
  app.post(
    '/api-keys',
    {
      config: manage,
      schema: {
        params: tenantParams,
        body: createApiKeyRequestSchema,
        response: { 201: createApiKeyResponseSchema },
      },
    },
    async (request, reply) =>
      reply.status(201).send(await createApiKey(app.identity, requireActor(request), request.body)),
  );
  app.delete(
    '/api-keys/:id',
    { config: manage, schema: { params: idParams, response: { 200: okResponseSchema } } },
    async (request) => {
      await revokeApiKey(app.identity, requireActor(request), request.params.id);
      return ok;
    },
  );
};

const callbackQuery = z.object({
  state: z.string().max(200).optional(),
  code: z.string().max(2000).optional(),
  error: z.string().max(200).optional(),
});

/** Where a customer system sends the person back to, under /api/v1/integrations. */
export const integrationCallbackRoutes: FastifyPluginAsyncZod = async (app) => {
  const web = app.deps.config.WEB_ORIGIN;
  app.get(
    '/jobber/callback',
    { config: { access: access.user }, schema: { querystring: callbackQuery } },
    async (request, reply) => {
      const { state = '', code, error } = request.query;
      const tenantId = tenantOfState(state);
      if (!tenantId) return reply.redirect(`${web}/`);
      const page = `${web}/t/${tenantId}/integrations`;
      try {
        const actor = await resolveTenantAccess(
          app.identity,
          requireSession(request).user,
          tenantId,
        );
        if (!roleHasPermission(actor.role, 'integrations:manage')) {
          return await reply.redirect(`${page}?jobber=refused`);
        }
        if (error || !code) return await reply.redirect(`${page}?jobber=cancelled`);
        await completeIntegrationConnection(app.integrations, actor, 'jobber', { state, code });
        return await reply.redirect(`${page}?jobber=connected`);
      } catch (failure) {
        if (!(failure instanceof AppError)) throw failure;
        request.log.info({ event: 'integration.connect_failed', code: failure.code });
        return reply.redirect(`${page}?jobber=failed`);
      }
    },
  );
};

const keyOf = (header: string | undefined) =>
  createHash('sha256')
    .update(header ?? '')
    .digest('hex');

/**
 * The public API, under /api/v1/ext. A business's own systems call it with a key in the
 * `Authorization` header. It carries no cookies and needs no CSRF header.
 */
export const publicApiRoutes: FastifyPluginAsyncZod = async (app) => {
  const limit = {
    max: 120,
    timeWindow: '1 minute',
    keyGenerator: (request: { headers: { authorization?: string } }) =>
      keyOf(request.headers.authorization),
  };

  app.get(
    '/leads',
    {
      config: { access: access.apiKey('leads:read', 'integrations'), rateLimit: limit },
      schema: {
        querystring: z.object({
          cursor: z.string().max(200).optional(),
          limit: z.coerce.number().int().min(1).max(100).default(50),
        }),
        response: { 200: publicApiLeadListSchema },
      },
    },
    async (request) => listLeadsForApi(app.identity, requireApiActor(request), request.query),
  );

  app.post(
    '/leads',
    {
      config: { access: access.apiKey('leads:write', 'integrations'), rateLimit: limit },
      bodyLimit: 16 * 1024,
      schema: {
        headers: z.object({ 'idempotency-key': z.string().min(8).max(100).optional() }),
        body: publicApiCreateLeadSchema,
        response: { 200: publicApiLeadSchema, 201: publicApiLeadSchema },
      },
    },
    async (request, reply) => {
      const result = await createLeadForApi(
        app.identity,
        requireApiActor(request),
        request.body,
        request.headers['idempotency-key'] ?? null,
      );
      return reply.status(result.created ? 201 : 200).send(result.lead);
    },
  );
};
