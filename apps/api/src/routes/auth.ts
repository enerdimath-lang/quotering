import {
  acceptInvitation,
  AppError,
  changePassword,
  getMe,
  hashToken,
  listSessions,
  login,
  logout,
  previewInvitation,
  register,
  requestPasswordReset,
  resendVerification,
  resetPassword,
  revokeSession,
  verifyEmail,
} from '@quotering/core';
import {
  acceptInvitationRequestSchema,
  changePasswordRequestSchema,
  forgotPasswordRequestSchema,
  idSchema,
  invitationPreviewSchema,
  loginRequestSchema,
  meResponseSchema,
  okResponseSchema,
  registerRequestSchema,
  resetPasswordRequestSchema,
  sessionListSchema,
  tokenSchema,
  verifyEmailRequestSchema,
} from '@quotering/shared';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  access,
  clearSessionCookie,
  requestMeta,
  requireSession,
  setSessionCookie,
} from '../plugins/access';
import { FailureThrottle } from '../plugins/throttle';

const OK = { ok: true as const };

export const authRoutes: FastifyPluginAsyncZod = async (app) => {
  const identity = app.identity;
  const strict = {
    rateLimit: { max: app.deps.config.AUTH_RATE_LIMIT_PER_5_MIN, timeWindow: '5 minutes' },
  };
  // Eight wrong passwords for one address in fifteen minutes pauses sign-in for that address.
  const loginFailures = new FailureThrottle(8, 15 * 60 * 1000);

  app.post(
    '/register',
    {
      config: { access: access.public, ...strict },
      schema: { body: registerRequestSchema, response: { 201: meResponseSchema } },
    },
    async (request, reply) => {
      const result = await register(identity, request.body, requestMeta(request));
      setSessionCookie(app, reply, result.session.token);
      const me = await getMe(identity, {
        id: result.userId,
        email: request.body.email,
        name: request.body.name,
        emailVerified: false,
        isPlatformAdmin: false,
      });
      return reply.status(201).send(me);
    },
  );

  app.post(
    '/login',
    {
      config: { access: access.public, ...strict },
      schema: { body: loginRequestSchema, response: { 200: meResponseSchema } },
    },
    async (request, reply) => {
      const key = hashToken(request.body.email);
      if (loginFailures.isBlocked(key)) {
        throw new AppError(
          'rate_limited',
          'Too many sign-in attempts. Try again in a few minutes.',
        );
      }
      try {
        const result = await login(identity, request.body, requestMeta(request));
        loginFailures.reset(key);
        setSessionCookie(app, reply, result.session.token);
        return await getMe(identity, result.user);
      } catch (error) {
        if (error instanceof AppError && error.code === 'unauthenticated') {
          loginFailures.recordFailure(key);
        }
        throw error;
      }
    },
  );

  app.post(
    '/logout',
    { config: { access: access.public }, schema: { response: { 200: okResponseSchema } } },
    async (request, reply) => {
      if (request.session) {
        await logout(identity, request.session.sessionId, request.session.user.id);
      }
      clearSessionCookie(app, reply);
      return OK;
    },
  );

  app.get(
    '/me',
    { config: { access: access.user }, schema: { response: { 200: meResponseSchema } } },
    async (request) => getMe(identity, requireSession(request).user),
  );

  app.post(
    '/password/forgot',
    {
      config: { access: access.public, ...strict },
      schema: { body: forgotPasswordRequestSchema, response: { 200: okResponseSchema } },
    },
    async (request) => {
      await requestPasswordReset(identity, request.body.email);
      return OK;
    },
  );

  app.post(
    '/password/reset',
    {
      config: { access: access.public, ...strict },
      schema: { body: resetPasswordRequestSchema, response: { 200: okResponseSchema } },
    },
    async (request, reply) => {
      await resetPassword(identity, request.body, requestMeta(request));
      clearSessionCookie(app, reply);
      return OK;
    },
  );

  app.post(
    '/password/change',
    {
      config: { access: access.user, ...strict },
      schema: { body: changePasswordRequestSchema, response: { 200: okResponseSchema } },
    },
    async (request) => {
      await changePassword(identity, requireSession(request), request.body);
      return OK;
    },
  );

  app.post(
    '/email/verify',
    {
      config: { access: access.public, ...strict },
      schema: { body: verifyEmailRequestSchema, response: { 200: okResponseSchema } },
    },
    async (request) => {
      await verifyEmail(identity, request.body.token);
      return OK;
    },
  );

  app.post(
    '/email/resend',
    {
      config: { access: access.user, ...strict },
      schema: { response: { 200: okResponseSchema } },
    },
    async (request) => {
      await resendVerification(identity, requireSession(request).user);
      return OK;
    },
  );

  app.get(
    '/sessions',
    { config: { access: access.user }, schema: { response: { 200: sessionListSchema } } },
    async (request) => {
      const session = requireSession(request);
      return { items: await listSessions(identity, session.user.id, session.sessionId) };
    },
  );

  app.delete(
    '/sessions/:sessionId',
    {
      config: { access: access.user },
      schema: { params: z.object({ sessionId: idSchema }), response: { 200: okResponseSchema } },
    },
    async (request, reply) => {
      const session = requireSession(request);
      const removed = await revokeSession(identity, session.user.id, request.params.sessionId);
      if (!removed) throw new AppError('not_found', 'Session not found');
      if (request.params.sessionId === session.sessionId) clearSessionCookie(app, reply);
      return OK;
    },
  );

  // The token travels in the body, not the URL, so it does not end up in access logs.
  app.post(
    '/invitations/preview',
    {
      config: { access: access.public, ...strict },
      schema: {
        body: z.object({ token: tokenSchema }),
        response: { 200: invitationPreviewSchema },
      },
    },
    async (request) => previewInvitation(identity, request.body.token),
  );

  app.post(
    '/invitations/accept',
    {
      config: { access: access.public, ...strict },
      schema: {
        body: acceptInvitationRequestSchema,
        response: { 200: z.object({ tenantId: idSchema }) },
      },
    },
    async (request, reply) => {
      const result = await acceptInvitation(
        identity,
        request.body,
        request.session?.user ?? null,
        requestMeta(request),
      );
      if (result.session) setSessionCookie(app, reply, result.session.token);
      return { tenantId: result.tenantId };
    },
  );
};
