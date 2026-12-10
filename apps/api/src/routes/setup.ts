import {
  applyTemplate,
  checkServiceArea,
  createHoliday,
  createLocation,
  createPriceItem,
  createService,
  deleteHoliday,
  deleteLocation,
  deletePriceItem,
  getAiSettings,
  getEmergencySettings,
  getHours,
  getNotificationSettings,
  getOnboarding,
  getOpenStatus,
  getProfile,
  listHolidays,
  listLocations,
  listPriceItems,
  listServiceAreas,
  listServices,
  listTeamSkills,
  listTemplates,
  putHours,
  putServiceAreas,
  putServiceQuestions,
  saveAiSettings,
  saveEmergencySettings,
  saveNotificationSettings,
  saveProfile,
  setMemberSkills,
  setMode,
  updateHoliday,
  updateLocation,
  updatePriceItem,
  updateService,
} from '@quotering/core';
import {
  aiSettingsResponseSchema,
  aiSettingsSchema,
  applyTemplateRequestSchema,
  applyTemplateResponseSchema,
  areaCheckQuerySchema,
  areaCheckResponseSchema,
  businessProfileInputSchema,
  businessProfileSchema,
  createServiceRequestSchema,
  emergencySettingsResponseSchema,
  emergencySettingsSchema,
  formatTimeOfDay,
  holidayInputSchema,
  holidayListSchema,
  holidaySchema,
  hoursResponseSchema,
  idSchema,
  locationInputSchema,
  locationListSchema,
  locationSchema,
  memberSkillsSchema,
  notificationSettingsResponseSchema,
  notificationSettingsSchema,
  okResponseSchema,
  onboardingSchema,
  openStatusQuerySchema,
  openStatusResponseSchema,
  priceItemInputSchema,
  priceItemListSchema,
  priceItemSchema,
  putHoursRequestSchema,
  putQuestionsRequestSchema,
  putServiceAreasRequestSchema,
  serviceAreaListSchema,
  serviceListSchema,
  serviceSchema,
  setModeRequestSchema,
  teamSkillsSchema,
  templateListSchema,
  updateServiceRequestSchema,
} from '@quotering/shared';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { access, requireActor } from '../plugins/access';

const OK = { ok: true as const };
const tenantParams = z.object({ tenantId: idSchema });
const withId = <K extends string>(name: K) =>
  tenantParams.extend({ [name]: idSchema } as Record<K, typeof idSchema>);

/**
 * Business setup, under /api/v1/t/:tenantId. Reading needs `settings:read`; changing needs
 * `settings:write`. Prices and assistant settings have their own permissions, because fewer
 * people may see or change them.
 */
export const setupRoutes: FastifyPluginAsyncZod = async (app) => {
  const deps = app.identity;
  const read = { access: access.tenant('settings:read') };
  const write = { access: access.tenant('settings:write') };

  // ---- Profile ----

  app.get(
    '/profile',
    { config: read, schema: { params: tenantParams, response: { 200: businessProfileSchema } } },
    async (request) => getProfile(deps, requireActor(request)),
  );

  app.put(
    '/profile',
    {
      config: write,
      schema: {
        params: tenantParams,
        body: businessProfileInputSchema,
        response: { 200: businessProfileSchema },
      },
    },
    async (request) => saveProfile(deps, requireActor(request), request.body),
  );

  // ---- Locations ----

  app.get(
    '/locations',
    { config: read, schema: { params: tenantParams, response: { 200: locationListSchema } } },
    async (request) => ({ items: await listLocations(deps, requireActor(request)) }),
  );

  app.post(
    '/locations',
    {
      config: write,
      schema: {
        params: tenantParams,
        body: locationInputSchema,
        response: { 201: locationSchema },
      },
    },
    async (request, reply) =>
      reply.status(201).send(await createLocation(deps, requireActor(request), request.body)),
  );

  app.put(
    '/locations/:locationId',
    {
      config: write,
      schema: {
        params: withId('locationId'),
        body: locationInputSchema,
        response: { 200: locationSchema },
      },
    },
    async (request) =>
      updateLocation(deps, requireActor(request), request.params.locationId, request.body),
  );

  app.delete(
    '/locations/:locationId',
    {
      config: write,
      schema: { params: withId('locationId'), response: { 200: okResponseSchema } },
    },
    async (request) => {
      await deleteLocation(deps, requireActor(request), request.params.locationId);
      return OK;
    },
  );

  // ---- Templates ----

  app.get(
    '/templates',
    { config: read, schema: { params: tenantParams, response: { 200: templateListSchema } } },
    async (request) => ({ items: await listTemplates(deps, requireActor(request)) }),
  );

  app.post(
    '/templates/apply',
    {
      config: write,
      schema: {
        params: tenantParams,
        body: applyTemplateRequestSchema,
        response: { 200: applyTemplateResponseSchema },
      },
    },
    async (request) => applyTemplate(deps, requireActor(request), request.body.key),
  );

  // ---- Services ----

  app.get(
    '/services',
    { config: read, schema: { params: tenantParams, response: { 200: serviceListSchema } } },
    async (request) => ({ items: await listServices(deps, requireActor(request)) }),
  );

  app.post(
    '/services',
    {
      config: write,
      schema: {
        params: tenantParams,
        body: createServiceRequestSchema,
        response: { 201: serviceSchema },
      },
    },
    async (request, reply) =>
      reply.status(201).send(await createService(deps, requireActor(request), request.body)),
  );

  app.patch(
    '/services/:serviceId',
    {
      config: write,
      schema: {
        params: withId('serviceId'),
        body: updateServiceRequestSchema,
        response: { 200: serviceSchema },
      },
    },
    async (request) =>
      updateService(deps, requireActor(request), request.params.serviceId, request.body),
  );

  app.put(
    '/services/:serviceId/questions',
    {
      config: write,
      schema: {
        params: withId('serviceId'),
        body: putQuestionsRequestSchema,
        response: { 200: serviceSchema },
      },
    },
    async (request) =>
      putServiceQuestions(deps, requireActor(request), request.params.serviceId, request.body),
  );

  // ---- Service areas ----

  app.get(
    '/service-areas',
    { config: read, schema: { params: tenantParams, response: { 200: serviceAreaListSchema } } },
    async (request) => ({ items: await listServiceAreas(deps, requireActor(request)) }),
  );

  app.put(
    '/service-areas',
    {
      config: write,
      schema: {
        params: tenantParams,
        body: putServiceAreasRequestSchema,
        response: { 200: serviceAreaListSchema },
      },
    },
    async (request) => ({
      items: await putServiceAreas(deps, requireActor(request), request.body.areas),
    }),
  );

  app.get(
    '/service-areas/check',
    {
      config: read,
      schema: {
        params: tenantParams,
        querystring: areaCheckQuerySchema,
        response: { 200: areaCheckResponseSchema },
      },
    },
    async (request) => {
      const match = await checkServiceArea(deps, requireActor(request), request.query);
      return match.covered
        ? { covered: true, reason: 'matched' as const, matchedBy: match.matchedBy }
        : { covered: false, reason: match.reason, matchedBy: null };
    },
  );

  // ---- Hours and holidays ----

  app.get(
    '/hours',
    { config: read, schema: { params: tenantParams, response: { 200: hoursResponseSchema } } },
    async (request) => getHours(deps, requireActor(request)),
  );

  app.put(
    '/hours',
    {
      config: write,
      schema: {
        params: tenantParams,
        body: putHoursRequestSchema,
        response: { 200: hoursResponseSchema },
      },
    },
    async (request) => putHours(deps, requireActor(request), request.body.intervals),
  );

  app.get(
    '/hours/status',
    {
      config: read,
      schema: {
        params: tenantParams,
        querystring: openStatusQuerySchema,
        response: { 200: openStatusResponseSchema },
      },
    },
    async (request) => {
      const at = request.query.at ? new Date(request.query.at) : undefined;
      const answer = await getOpenStatus(deps, requireActor(request), at);
      return {
        open: answer.status?.open ?? false,
        reason: answer.status?.reason ?? ('not_configured' as const),
        at: answer.at.toISOString(),
        localDate: answer.status?.local.date ?? null,
        localTime: answer.status ? formatTimeOfDay(answer.status.local.minutes) : null,
        timeZone: answer.timeZone,
      };
    },
  );

  app.get(
    '/holidays',
    { config: read, schema: { params: tenantParams, response: { 200: holidayListSchema } } },
    async (request) => ({ items: await listHolidays(deps, requireActor(request)) }),
  );

  app.post(
    '/holidays',
    {
      config: write,
      schema: { params: tenantParams, body: holidayInputSchema, response: { 201: holidaySchema } },
    },
    async (request, reply) =>
      reply.status(201).send(await createHoliday(deps, requireActor(request), request.body)),
  );

  app.put(
    '/holidays/:holidayId',
    {
      config: write,
      schema: {
        params: withId('holidayId'),
        body: holidayInputSchema,
        response: { 200: holidaySchema },
      },
    },
    async (request) =>
      updateHoliday(deps, requireActor(request), request.params.holidayId, request.body),
  );

  app.delete(
    '/holidays/:holidayId',
    { config: write, schema: { params: withId('holidayId'), response: { 200: okResponseSchema } } },
    async (request) => {
      await deleteHoliday(deps, requireActor(request), request.params.holidayId);
      return OK;
    },
  );

  // ---- Pricebook: its own permissions ----

  app.get(
    '/price-items',
    {
      config: { access: access.tenant('pricing:read') },
      schema: { params: tenantParams, response: { 200: priceItemListSchema } },
    },
    async (request) => listPriceItems(deps, requireActor(request)),
  );

  app.post(
    '/price-items',
    {
      config: { access: access.tenant('pricing:write') },
      schema: {
        params: tenantParams,
        body: priceItemInputSchema,
        response: { 201: priceItemSchema },
      },
    },
    async (request, reply) =>
      reply.status(201).send(await createPriceItem(deps, requireActor(request), request.body)),
  );

  app.put(
    '/price-items/:priceItemId',
    {
      config: { access: access.tenant('pricing:write') },
      schema: {
        params: withId('priceItemId'),
        body: priceItemInputSchema,
        response: { 200: priceItemSchema },
      },
    },
    async (request) =>
      updatePriceItem(deps, requireActor(request), request.params.priceItemId, request.body),
  );

  app.delete(
    '/price-items/:priceItemId',
    {
      config: { access: access.tenant('pricing:write') },
      schema: { params: withId('priceItemId'), response: { 200: okResponseSchema } },
    },
    async (request) => {
      await deletePriceItem(deps, requireActor(request), request.params.priceItemId);
      return OK;
    },
  );

  // ---- Assistant, emergency and notification settings ----

  app.get(
    '/ai-settings',
    { config: read, schema: { params: tenantParams, response: { 200: aiSettingsResponseSchema } } },
    async (request) => getAiSettings(deps, requireActor(request)),
  );

  app.put(
    '/ai-settings',
    {
      config: { access: access.tenant('ai:configure') },
      schema: {
        params: tenantParams,
        body: aiSettingsSchema,
        response: { 200: aiSettingsResponseSchema },
      },
    },
    async (request) => saveAiSettings(deps, requireActor(request), request.body),
  );

  app.get(
    '/emergency-settings',
    {
      config: read,
      schema: { params: tenantParams, response: { 200: emergencySettingsResponseSchema } },
    },
    async (request) => getEmergencySettings(deps, requireActor(request)),
  );

  app.put(
    '/emergency-settings',
    {
      config: write,
      schema: {
        params: tenantParams,
        body: emergencySettingsSchema,
        response: { 200: emergencySettingsResponseSchema },
      },
    },
    async (request) => saveEmergencySettings(deps, requireActor(request), request.body),
  );

  app.get(
    '/notification-settings',
    {
      config: read,
      schema: { params: tenantParams, response: { 200: notificationSettingsResponseSchema } },
    },
    async (request) => getNotificationSettings(deps, requireActor(request)),
  );

  app.put(
    '/notification-settings',
    {
      config: write,
      schema: {
        params: tenantParams,
        body: notificationSettingsSchema,
        response: { 200: notificationSettingsResponseSchema },
      },
    },
    async (request) => saveNotificationSettings(deps, requireActor(request), request.body),
  );

  // ---- Team skills ----

  app.get(
    '/team-skills',
    {
      config: { access: access.tenant('members:read') },
      schema: { params: tenantParams, response: { 200: teamSkillsSchema } },
    },
    async (request) => ({ items: await listTeamSkills(deps, requireActor(request)) }),
  );

  app.put(
    '/members/:membershipId/skills',
    {
      config: { access: access.tenant('members:manage') },
      schema: {
        params: withId('membershipId'),
        body: memberSkillsSchema,
        response: { 200: memberSkillsSchema },
      },
    },
    async (request) => ({
      serviceIds: await setMemberSkills(
        deps,
        requireActor(request),
        request.params.membershipId,
        request.body.serviceIds,
      ),
    }),
  );

  // ---- Setup checklist and going live ----

  app.get(
    '/onboarding',
    { config: read, schema: { params: tenantParams, response: { 200: onboardingSchema } } },
    async (request) => getOnboarding(deps, requireActor(request)),
  );

  app.post(
    '/mode',
    {
      config: { access: access.tenant('tenant:update') },
      schema: {
        params: tenantParams,
        body: setModeRequestSchema,
        response: { 200: onboardingSchema },
      },
    },
    async (request) => setMode(deps, requireActor(request), request.body.mode),
  );
};
