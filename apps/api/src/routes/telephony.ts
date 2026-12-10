import {
  addPhoneNumber,
  addSuppression,
  getCall,
  getRecoverySettings,
  liftSuppression,
  listCalls,
  listPhoneNumbers,
  listSuppressions,
  publicApiUrl,
  removePhoneNumber,
  saveRecoverySettings,
  TWILIO_WEBHOOK_PATHS,
  updatePhoneNumber,
} from '@quotering/core';
import {
  addSuppressionSchema,
  callDetailSchema,
  callListQuerySchema,
  callPageSchema,
  idSchema,
  okResponseSchema,
  phoneNumberInputSchema,
  phoneNumberListSchema,
  phoneNumberSchema,
  recoverySettingsResponseSchema,
  recoverySettingsSchema,
  suppressionListSchema,
  suppressionSchema,
  updatePhoneNumberSchema,
} from '@quotering/shared';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { access, requireActor } from '../plugins/access';

const OK = { ok: true as const };
const tenantParams = z.object({ tenantId: idSchema });
const numberParams = tenantParams.extend({ numberId: idSchema });
const callParams = tenantParams.extend({ callId: idSchema });
const suppressionParams = tenantParams.extend({ suppressionId: idSchema });

/** Phone numbers, missed-call replies, calls and opt-outs, under /api/v1/t/:tenantId. */
export const telephonyRoutes: FastifyPluginAsyncZod = async (app) => {
  const deps = app.messaging;
  const { config } = app.deps;
  const base = publicApiUrl(config);
  const numbersRead = { access: access.tenant('integrations:read') };
  const numbersManage = { access: access.tenant('integrations:manage') };

  app.get(
    '/phone-numbers',
    {
      config: numbersRead,
      schema: { params: tenantParams, response: { 200: phoneNumberListSchema } },
    },
    async (request) => ({
      items: await listPhoneNumbers(deps, requireActor(request)),
      webhooks: {
        voice: `${base}${TWILIO_WEBHOOK_PATHS.voice}`,
        sms: `${base}${TWILIO_WEBHOOK_PATHS.sms}`,
        status: `${base}${TWILIO_WEBHOOK_PATHS.callStatus}`,
      },
    }),
  );

  app.post(
    '/phone-numbers',
    {
      config: numbersManage,
      schema: {
        params: tenantParams,
        body: phoneNumberInputSchema,
        response: { 201: phoneNumberSchema },
      },
    },
    async (request, reply) =>
      reply.status(201).send(await addPhoneNumber(deps, requireActor(request), request.body)),
  );

  app.put(
    '/phone-numbers/:numberId',
    {
      config: numbersManage,
      schema: {
        params: numberParams,
        body: updatePhoneNumberSchema,
        response: { 200: phoneNumberSchema },
      },
    },
    async (request) =>
      updatePhoneNumber(deps, requireActor(request), request.params.numberId, request.body),
  );

  app.delete(
    '/phone-numbers/:numberId',
    {
      config: numbersManage,
      schema: { params: numberParams, response: { 200: okResponseSchema } },
    },
    async (request) => {
      await removePhoneNumber(deps, requireActor(request), request.params.numberId);
      return OK;
    },
  );

  app.get(
    '/recovery-settings',
    {
      config: { access: access.tenant('settings:read') },
      schema: { params: tenantParams, response: { 200: recoverySettingsResponseSchema } },
    },
    async (request) => getRecoverySettings(deps, requireActor(request)),
  );

  app.put(
    '/recovery-settings',
    {
      config: { access: access.tenant('settings:write') },
      schema: {
        params: tenantParams,
        body: recoverySettingsSchema,
        response: { 200: recoverySettingsResponseSchema },
      },
    },
    async (request) => saveRecoverySettings(deps, requireActor(request), request.body),
  );

  const callsRead = { access: access.tenant('calls:read') };

  app.get(
    '/calls',
    {
      config: callsRead,
      schema: {
        params: tenantParams,
        querystring: callListQuerySchema,
        response: { 200: callPageSchema },
      },
    },
    async (request) => listCalls(deps, requireActor(request), request.query),
  );

  app.get(
    '/calls/:callId',
    { config: callsRead, schema: { params: callParams, response: { 200: callDetailSchema } } },
    async (request) => getCall(deps, requireActor(request), request.params.callId),
  );

  app.get(
    '/suppressions',
    {
      config: { access: access.tenant('conversations:read') },
      schema: { params: tenantParams, response: { 200: suppressionListSchema } },
    },
    async (request) => ({ items: await listSuppressions(deps, requireActor(request)) }),
  );

  const suppressionsWrite = { access: access.tenant('conversations:write') };

  app.post(
    '/suppressions',
    {
      config: suppressionsWrite,
      schema: {
        params: tenantParams,
        body: addSuppressionSchema,
        response: { 201: suppressionSchema },
      },
    },
    async (request, reply) =>
      reply.status(201).send(await addSuppression(deps, requireActor(request), request.body)),
  );

  app.delete(
    '/suppressions/:suppressionId',
    {
      config: suppressionsWrite,
      schema: { params: suppressionParams, response: { 200: okResponseSchema } },
    },
    async (request) => {
      await liftSuppression(deps, requireActor(request), request.params.suppressionId);
      return OK;
    },
  );
};
