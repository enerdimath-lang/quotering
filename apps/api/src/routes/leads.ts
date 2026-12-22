import {
  addLeadNote,
  assignLead,
  createLead,
  dismissDuplicate,
  getLead,
  getLeadCounts,
  getLeadRelated,
  listDuplicates,
  listLeads,
  mergeDuplicate,
  recordContactConsent,
  textLead,
  updateLeadStatus,
} from '@quotering/core';
import {
  addNoteRequestSchema,
  assignLeadRequestSchema,
  conversationDetailSchema,
  createLeadRequestSchema,
  duplicateListSchema,
  idSchema,
  leadCountsSchema,
  leadDetailSchema,
  leadListQuerySchema,
  leadPageSchema,
  leadRelatedSchema,
  leadSchema,
  mergeRequestSchema,
  okResponseSchema,
  recordConsentRequestSchema,
  sendMessageRequestSchema,
  timelineEventSchema,
  updateLeadRequestSchema,
} from '@quotering/shared';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { access, requireActor } from '../plugins/access';

const OK = { ok: true as const };
const tenantParams = z.object({ tenantId: idSchema });
const leadParams = tenantParams.extend({ leadId: idSchema });
const duplicateParams = tenantParams.extend({ duplicateId: idSchema });

/** Leads, their history and duplicate review, under /api/v1/t/:tenantId. */
export const leadRoutes: FastifyPluginAsyncZod = async (app) => {
  const deps = app.identity;
  const read = { access: access.tenant('leads:read') };
  const write = { access: access.tenant('leads:write') };

  app.get(
    '/leads',
    {
      config: read,
      schema: {
        params: tenantParams,
        querystring: leadListQuerySchema,
        response: { 200: leadPageSchema },
      },
    },
    async (request) => listLeads(deps, requireActor(request), request.query),
  );

  app.post(
    '/leads/:leadId/consent',
    {
      config: { access: access.tenant('contacts:write') },
      schema: {
        params: leadParams,
        body: recordConsentRequestSchema,
        response: { 200: leadDetailSchema },
      },
    },
    async (request) =>
      recordContactConsent(deps, requireActor(request), request.params.leadId, request.body),
  );

  app.get(
    '/leads/counts',
    { config: read, schema: { params: tenantParams, response: { 200: leadCountsSchema } } },
    async (request) => getLeadCounts(deps, requireActor(request)),
  );

  app.post(
    '/leads',
    {
      config: write,
      schema: {
        params: tenantParams,
        body: createLeadRequestSchema,
        response: { 201: leadDetailSchema },
      },
    },
    async (request, reply) => {
      const actor = requireActor(request);
      const created = await createLead(deps, actor, request.body);
      return reply.status(201).send(await getLead(deps, actor, created.leadId));
    },
  );

  app.get(
    '/leads/:leadId',
    { config: read, schema: { params: leadParams, response: { 200: leadDetailSchema } } },
    async (request) => getLead(deps, requireActor(request), request.params.leadId),
  );

  app.get(
    '/leads/:leadId/related',
    { config: read, schema: { params: leadParams, response: { 200: leadRelatedSchema } } },
    async (request) => getLeadRelated(app.messaging, requireActor(request), request.params.leadId),
  );

  app.post(
    '/leads/:leadId/messages',
    {
      config: { access: access.tenant('conversations:write') },
      schema: {
        params: leadParams,
        body: sendMessageRequestSchema,
        response: { 200: conversationDetailSchema },
      },
    },
    async (request) =>
      textLead(app.messaging, requireActor(request), request.params.leadId, request.body.body),
  );

  app.patch(
    '/leads/:leadId',
    {
      config: write,
      schema: {
        params: leadParams,
        body: updateLeadRequestSchema,
        response: { 200: leadSchema },
      },
    },
    async (request) =>
      updateLeadStatus(deps, requireActor(request), request.params.leadId, request.body),
  );

  app.put(
    '/leads/:leadId/assignee',
    {
      config: { access: access.tenant('leads:assign') },
      schema: {
        params: leadParams,
        body: assignLeadRequestSchema,
        response: { 200: leadSchema },
      },
    },
    async (request) =>
      assignLead(deps, requireActor(request), request.params.leadId, request.body.membershipId),
  );

  app.post(
    '/leads/:leadId/notes',
    {
      config: write,
      schema: {
        params: leadParams,
        body: addNoteRequestSchema,
        response: { 201: timelineEventSchema },
      },
    },
    async (request, reply) =>
      reply
        .status(201)
        .send(
          await addLeadNote(deps, requireActor(request), request.params.leadId, request.body.text),
        ),
  );

  // ---- Possible duplicates ----

  app.get(
    '/duplicates',
    {
      config: { access: access.tenant('contacts:read') },
      schema: { params: tenantParams, response: { 200: duplicateListSchema } },
    },
    async (request) => ({ items: await listDuplicates(deps, requireActor(request)) }),
  );

  app.post(
    '/duplicates/:duplicateId/merge',
    {
      config: { access: access.tenant('contacts:write') },
      schema: {
        params: duplicateParams,
        body: mergeRequestSchema,
        response: { 200: okResponseSchema },
      },
    },
    async (request) => {
      await mergeDuplicate(
        deps,
        requireActor(request),
        request.params.duplicateId,
        request.body.keepContactId,
      );
      return OK;
    },
  );

  app.post(
    '/duplicates/:duplicateId/dismiss',
    {
      config: { access: access.tenant('contacts:write') },
      schema: { params: duplicateParams, response: { 200: okResponseSchema } },
    },
    async (request) => {
      await dismissDuplicate(deps, requireActor(request), request.params.duplicateId);
      return OK;
    },
  );
};
