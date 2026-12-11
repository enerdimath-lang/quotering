import {
  assignConversation,
  getChat,
  getConversation,
  getInboxCounts,
  listAssignableMembers,
  listConversations,
  markConversationRead,
  postChatMessage,
  sendStaffMessage,
  setAiMode,
  setConversationStatus,
  startChat,
} from '@quotering/core';
import {
  assignConversationRequestSchema,
  chatPostRequestSchema,
  chatStartRequestSchema,
  chatStartResponseSchema,
  chatStateSchema,
  chatTokenSchema,
  conversationDetailSchema,
  conversationListQuerySchema,
  conversationPageSchema,
  idSchema,
  inboxCountsSchema,
  okResponseSchema,
  sendMessageRequestSchema,
  setAiModeRequestSchema,
  setConversationStatusRequestSchema,
} from '@quotering/shared';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { access, requireActor } from '../plugins/access';

const tenantParams = z.object({ tenantId: idSchema });
const conversationParams = tenantParams.extend({ conversationId: idSchema });
const assigneeListSchema = z.object({
  items: z.array(z.object({ membershipId: idSchema, name: z.string() })),
});

/** The inbox, under /api/v1/t/:tenantId. */
export const conversationRoutes: FastifyPluginAsyncZod = async (app) => {
  const deps = app.messaging;
  const read = { access: access.tenant('conversations:read') };
  const write = { access: access.tenant('conversations:write') };
  const detail = { 200: conversationDetailSchema };

  app.get(
    '/conversations',
    {
      config: read,
      schema: {
        params: tenantParams,
        querystring: conversationListQuerySchema,
        response: { 200: conversationPageSchema },
      },
    },
    async (request) => listConversations(deps, requireActor(request), request.query),
  );

  app.get(
    '/conversations/counts',
    { config: read, schema: { params: tenantParams, response: { 200: inboxCountsSchema } } },
    async (request) => getInboxCounts(deps, requireActor(request)),
  );

  app.get(
    '/conversations/assignees',
    { config: read, schema: { params: tenantParams, response: { 200: assigneeListSchema } } },
    async (request) => ({ items: await listAssignableMembers(deps, requireActor(request)) }),
  );

  app.get(
    '/conversations/:conversationId',
    { config: read, schema: { params: conversationParams, response: detail } },
    async (request) => getConversation(deps, requireActor(request), request.params.conversationId),
  );

  app.post(
    '/conversations/:conversationId/messages',
    {
      config: write,
      schema: { params: conversationParams, body: sendMessageRequestSchema, response: detail },
    },
    async (request) =>
      sendStaffMessage(
        deps,
        requireActor(request),
        request.params.conversationId,
        request.body.body,
      ),
  );

  app.put(
    '/conversations/:conversationId/ai-mode',
    {
      config: write,
      schema: { params: conversationParams, body: setAiModeRequestSchema, response: detail },
    },
    async (request) =>
      setAiMode(deps, requireActor(request), request.params.conversationId, request.body.mode),
  );

  app.put(
    '/conversations/:conversationId/assignee',
    {
      config: write,
      schema: {
        params: conversationParams,
        body: assignConversationRequestSchema,
        response: detail,
      },
    },
    async (request) =>
      assignConversation(
        deps,
        requireActor(request),
        request.params.conversationId,
        request.body.membershipId,
      ),
  );

  app.put(
    '/conversations/:conversationId/status',
    {
      config: write,
      schema: {
        params: conversationParams,
        body: setConversationStatusRequestSchema,
        response: detail,
      },
    },
    async (request) =>
      setConversationStatus(
        deps,
        requireActor(request),
        request.params.conversationId,
        request.body.status,
      ),
  );

  app.post(
    '/conversations/:conversationId/read',
    { config: write, schema: { params: conversationParams, response: { 200: okResponseSchema } } },
    async (request) => {
      await markConversationRead(deps, requireActor(request), request.params.conversationId);
      return { ok: true as const };
    },
  );
};

const slugParams = z.object({ slug: z.string().min(3).max(63) });
/** The chat's access token travels in a header, so it never appears in an address or a log. */
const chatHeaders = z.object({ 'x-chat-token': chatTokenSchema });

/** Website chat, under /api/v1/public. Anyone can reach it; the token is what opens one chat. */
export const chatRoutes: FastifyPluginAsyncZod = async (app) => {
  const deps = app.messaging;
  const limit = app.deps.config.PUBLIC_FORM_RATE_LIMIT_PER_10_MIN;
  const starting = { rateLimit: { max: limit, timeWindow: '10 minutes' } };
  const talking = { rateLimit: { max: limit * 6, timeWindow: '10 minutes' } };
  const reading = { rateLimit: { max: 400, timeWindow: '10 minutes' } };

  app.post(
    '/b/:slug/chat',
    {
      config: { access: access.public, ...starting },
      bodyLimit: 16 * 1024,
      schema: {
        params: slugParams,
        body: chatStartRequestSchema,
        response: { 201: chatStartResponseSchema },
      },
    },
    async (request, reply) => {
      const { stored, ...chat } = await startChat(deps, request.params.slug, request.body);
      if (!stored) request.log.info({ event: 'public_chat.discarded' });
      return reply.status(201).send(chat);
    },
  );

  app.get(
    '/b/:slug/chat/messages',
    {
      config: { access: access.public, ...reading },
      schema: { params: slugParams, headers: chatHeaders, response: { 200: chatStateSchema } },
    },
    async (request) => getChat(deps, request.params.slug, request.headers['x-chat-token']),
  );

  app.post(
    '/b/:slug/chat/messages',
    {
      config: { access: access.public, ...talking },
      bodyLimit: 16 * 1024,
      schema: {
        params: slugParams,
        headers: chatHeaders,
        body: chatPostRequestSchema,
        response: { 200: chatStateSchema },
      },
    },
    async (request) =>
      postChatMessage(deps, request.params.slug, request.headers['x-chat-token'], request.body),
  );
};
