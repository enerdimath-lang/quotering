import {
  addVisitNote,
  AppError,
  approveAppointment,
  cancelAppointment,
  completeCalendarConnection,
  createAppointment,
  disconnectCalendar,
  getAppointment,
  getCalendarConnection,
  getSchedulingSettings,
  listAppointments,
  listSlots,
  recordOutcome,
  rescheduleAppointment,
  resolveTenantAccess,
  retryCalendarSync,
  saveSchedulingSettings,
  startCalendarConnection,
  tenantOfState,
} from '@quotering/core';
import {
  addNoteRequestSchema,
  appointmentDetailSchema,
  appointmentListQuerySchema,
  appointmentListSchema,
  appointmentOutcomeRequestSchema,
  appointmentSchema,
  calendarConnectionSchema,
  calendarConnectResponseSchema,
  cancelAppointmentRequestSchema,
  createAppointmentRequestSchema,
  idSchema,
  okResponseSchema,
  rescheduleAppointmentRequestSchema,
  roleHasPermission,
  schedulingSettingsResponseSchema,
  schedulingSettingsSchema,
  slotListSchema,
  slotQuerySchema,
} from '@quotering/shared';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { access, requireActor, requireSession } from '../plugins/access';

const OK = { ok: true as const };
const tenantParams = z.object({ tenantId: idSchema });
const appointmentParams = tenantParams.extend({ appointmentId: idSchema });
const approveBody = z.object({ technicianMembershipId: idSchema.nullable().default(null) });

/** Booking rules, appointments and the calendar connection, under /api/v1/t/:tenantId. */
export const schedulingRoutes: FastifyPluginAsyncZod = async (app) => {
  const deps = app.scheduling;
  const write = { access: access.tenant('appointments:write') };
  // Technicians reach these routes too. The services show them only their own visits.
  const own = { access: access.tenant('appointments:read_assigned') };

  app.get(
    '/scheduling-settings',
    {
      config: { access: access.tenant('settings:read') },
      schema: { params: tenantParams, response: { 200: schedulingSettingsResponseSchema } },
    },
    async (request) => getSchedulingSettings(deps, requireActor(request)),
  );
  app.put(
    '/scheduling-settings',
    {
      config: { access: access.tenant('settings:write') },
      schema: {
        params: tenantParams,
        body: schedulingSettingsSchema,
        response: { 200: schedulingSettingsResponseSchema },
      },
    },
    async (request) => saveSchedulingSettings(deps, requireActor(request), request.body),
  );

  app.get(
    '/appointments/slots',
    {
      config: write,
      schema: {
        params: tenantParams,
        querystring: slotQuerySchema,
        response: { 200: slotListSchema },
      },
    },
    async (request) => listSlots(deps, requireActor(request), request.query),
  );

  app.get(
    '/appointments',
    {
      config: own,
      schema: {
        params: tenantParams,
        querystring: appointmentListQuerySchema,
        response: { 200: appointmentListSchema },
      },
    },
    async (request) => {
      const actor = requireActor(request);
      return {
        items: await listAppointments(
          deps,
          actor,
          request.query,
          roleHasPermission(actor.role, 'appointments:read'),
        ),
      };
    },
  );

  app.post(
    '/appointments',
    {
      config: write,
      schema: {
        params: tenantParams,
        body: createAppointmentRequestSchema,
        response: { 200: appointmentSchema, 201: appointmentSchema },
      },
    },
    async (request, reply) => {
      const result = await createAppointment(deps, requireActor(request), request.body);
      // A repeated request gets the appointment it made the first time.
      return reply.status(result.created ? 201 : 200).send(result.appointment);
    },
  );

  app.get(
    '/appointments/:appointmentId',
    {
      config: own,
      schema: { params: appointmentParams, response: { 200: appointmentDetailSchema } },
    },
    async (request) => {
      const actor = requireActor(request);
      return getAppointment(
        deps,
        actor,
        request.params.appointmentId,
        roleHasPermission(actor.role, 'appointments:read'),
      );
    },
  );

  app.put(
    '/appointments/:appointmentId/time',
    {
      config: write,
      schema: {
        params: appointmentParams,
        body: rescheduleAppointmentRequestSchema,
        response: { 200: appointmentSchema },
      },
    },
    async (request) =>
      rescheduleAppointment(
        deps,
        requireActor(request),
        request.params.appointmentId,
        request.body,
      ),
  );

  app.post(
    '/appointments/:appointmentId/approve',
    {
      config: write,
      schema: {
        params: appointmentParams,
        body: approveBody,
        response: { 200: appointmentSchema },
      },
    },
    async (request) =>
      approveAppointment(
        deps,
        requireActor(request),
        request.params.appointmentId,
        request.body.technicianMembershipId,
      ),
  );

  app.post(
    '/appointments/:appointmentId/cancel',
    {
      config: write,
      schema: {
        params: appointmentParams,
        body: cancelAppointmentRequestSchema,
        response: { 200: appointmentSchema },
      },
    },
    async (request) =>
      cancelAppointment(
        deps,
        requireActor(request),
        request.params.appointmentId,
        request.body.reason,
      ),
  );

  app.post(
    '/appointments/:appointmentId/notes',
    {
      config: own,
      schema: {
        params: appointmentParams,
        body: addNoteRequestSchema,
        response: { 200: appointmentDetailSchema },
      },
    },
    async (request) => {
      const actor = requireActor(request);
      return addVisitNote(
        deps,
        actor,
        request.params.appointmentId,
        request.body.text,
        roleHasPermission(actor.role, 'appointments:read'),
      );
    },
  );

  app.post(
    '/appointments/:appointmentId/outcome',
    {
      config: own,
      schema: {
        params: appointmentParams,
        body: appointmentOutcomeRequestSchema,
        response: { 200: appointmentSchema },
      },
    },
    async (request) => {
      const actor = requireActor(request);
      return recordOutcome(
        deps,
        actor,
        request.params.appointmentId,
        request.body.outcome,
        roleHasPermission(actor.role, 'appointments:write'),
      );
    },
  );

  app.post(
    '/appointments/:appointmentId/calendar-retry',
    { config: write, schema: { params: appointmentParams, response: { 200: okResponseSchema } } },
    async (request) => {
      await retryCalendarSync(deps, requireActor(request), request.params.appointmentId);
      return OK;
    },
  );

  // ---- Calendar connection ----

  app.get(
    '/calendar-connection',
    {
      config: { access: access.tenant('integrations:read') },
      schema: { params: tenantParams, response: { 200: calendarConnectionSchema } },
    },
    async (request) => getCalendarConnection(deps, requireActor(request)),
  );
  app.post(
    '/calendar-connection',
    {
      config: { access: access.tenant('integrations:manage') },
      schema: { params: tenantParams, response: { 200: calendarConnectResponseSchema } },
    },
    async (request) => startCalendarConnection(deps, requireActor(request)),
  );
  app.delete(
    '/calendar-connection',
    {
      config: { access: access.tenant('integrations:manage') },
      schema: { params: tenantParams, response: { 200: okResponseSchema } },
    },
    async (request) => {
      await disconnectCalendar(deps, requireActor(request));
      return OK;
    },
  );
};

const callbackQuery = z.object({
  state: z.string().max(200).optional(),
  code: z.string().max(2000).optional(),
  error: z.string().max(200).optional(),
});

/**
 * Where the calendar service sends a person back to, under /api/v1/integrations. The person's own
 * session says who they are; the `state` says which business, and is believed only after the
 * person's membership and the one-time value in it have both been checked.
 */
export const calendarCallbackRoutes: FastifyPluginAsyncZod = async (app) => {
  const web = app.deps.config.WEB_ORIGIN;

  app.get(
    '/google/callback',
    { config: { access: access.user }, schema: { querystring: callbackQuery } },
    async (request, reply) => {
      const { state = '', code, error } = request.query;
      const tenantId = tenantOfState(state);
      if (!tenantId) return reply.redirect(`${web}/`);
      const page = `${web}/t/${tenantId}/calendar`;
      try {
        const actor = await resolveTenantAccess(
          app.identity,
          requireSession(request).user,
          tenantId,
        );
        if (!roleHasPermission(actor.role, 'integrations:manage')) {
          return await reply.redirect(`${page}?calendar=refused`);
        }
        if (error || !code) return await reply.redirect(`${page}?calendar=cancelled`);
        await completeCalendarConnection(app.scheduling, actor, { state, code });
        return await reply.redirect(`${page}?calendar=connected`);
      } catch (failure) {
        if (!(failure instanceof AppError)) throw failure;
        request.log.info({ event: 'calendar.connect_failed', code: failure.code });
        return reply.redirect(`${page}?calendar=failed`);
      }
    },
  );
};
