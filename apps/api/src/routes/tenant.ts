import {
  createInvitation,
  getTenant,
  listAuditEvents,
  listInvitations,
  listMembers,
  removeMember,
  revokeInvitation,
  updateMember,
  updateTenant,
} from '@quotering/core';
import {
  auditEventPageSchema,
  createInvitationRequestSchema,
  idSchema,
  invitationListSchema,
  invitationSchema,
  memberListSchema,
  memberSchema,
  okResponseSchema,
  pageQuerySchema,
  tenantSchema,
  updateMemberRequestSchema,
  updateTenantRequestSchema,
} from '@quotering/shared';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { access, requireActor } from '../plugins/access';

const OK = { ok: true as const };
const tenantParams = z.object({ tenantId: idSchema });

/** Routes under /api/v1/t/:tenantId. The access hook has already verified membership and permission. */
export const tenantRoutes: FastifyPluginAsyncZod = async (app) => {
  const identity = app.identity;

  app.get(
    '/',
    {
      config: { access: access.tenant('tenant:read') },
      schema: { params: tenantParams, response: { 200: tenantSchema } },
    },
    async (request) => getTenant(identity, requireActor(request)),
  );

  app.patch(
    '/',
    {
      config: { access: access.tenant('tenant:update') },
      schema: {
        params: tenantParams,
        body: updateTenantRequestSchema,
        response: { 200: tenantSchema },
      },
    },
    async (request) => updateTenant(identity, requireActor(request), request.body),
  );

  app.get(
    '/members',
    {
      config: { access: access.tenant('members:read') },
      schema: { params: tenantParams, response: { 200: memberListSchema } },
    },
    async (request) => ({ items: await listMembers(identity, requireActor(request)) }),
  );

  app.patch(
    '/members/:membershipId',
    {
      config: { access: access.tenant('members:manage') },
      schema: {
        params: tenantParams.extend({ membershipId: idSchema }),
        body: updateMemberRequestSchema,
        response: { 200: memberSchema },
      },
    },
    async (request) =>
      updateMember(identity, requireActor(request), request.params.membershipId, request.body),
  );

  app.delete(
    '/members/:membershipId',
    {
      config: { access: access.tenant('members:manage') },
      schema: {
        params: tenantParams.extend({ membershipId: idSchema }),
        response: { 200: okResponseSchema },
      },
    },
    async (request) => {
      await removeMember(identity, requireActor(request), request.params.membershipId);
      return OK;
    },
  );

  app.get(
    '/invitations',
    {
      config: { access: access.tenant('members:manage') },
      schema: { params: tenantParams, response: { 200: invitationListSchema } },
    },
    async (request) => ({ items: await listInvitations(identity, requireActor(request)) }),
  );

  app.post(
    '/invitations',
    {
      config: { access: access.tenant('members:manage') },
      schema: {
        params: tenantParams,
        body: createInvitationRequestSchema,
        response: { 201: invitationSchema },
      },
    },
    async (request, reply) => {
      const invitation = await createInvitation(identity, requireActor(request), request.body);
      return reply.status(201).send(invitation);
    },
  );

  app.delete(
    '/invitations/:invitationId',
    {
      config: { access: access.tenant('members:manage') },
      schema: {
        params: tenantParams.extend({ invitationId: idSchema }),
        response: { 200: okResponseSchema },
      },
    },
    async (request) => {
      await revokeInvitation(identity, requireActor(request), request.params.invitationId);
      return OK;
    },
  );

  app.get(
    '/audit-events',
    {
      config: { access: access.tenant('audit:read') },
      schema: {
        params: tenantParams,
        querystring: pageQuerySchema,
        response: { 200: auditEventPageSchema },
      },
    },
    async (request) => listAuditEvents(identity, requireActor(request), request.query),
  );
};
