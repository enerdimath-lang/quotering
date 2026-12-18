import {
  AppError,
  createCampaign,
  getCampaignResults,
  getFeedbackPage,
  getPaymentConnection,
  getReviewSettings,
  handleStripeEvent,
  listCampaigns,
  listPayments,
  listReviewRequests,
  previewAudience,
  removePaymentConnection,
  requestPayment,
  savePaymentConnection,
  saveReviewSettings,
  sendCampaign,
  submitFeedback,
} from '@quotering/core';
import { isUuid } from '@quotering/db';
import {
  audiencePreviewSchema,
  campaignAudienceSchema,
  campaignListSchema,
  campaignRequestSchema,
  campaignResultsSchema,
  feedbackRequestSchema,
  idSchema,
  okResponseSchema,
  paymentConnectionSchema,
  paymentListQuerySchema,
  paymentListSchema,
  publicFeedbackPageSchema,
  publicTokenSchema,
  requestPaymentResponseSchema,
  requestPaymentSchema,
  reviewRequestListSchema,
  reviewSettingsResponseSchema,
  reviewSettingsSchema,
  savePaymentConnectionSchema,
} from '@quotering/shared';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { access, requireActor } from '../plugins/access';

const tenantParams = z.object({ tenantId: idSchema });
const idParams = tenantParams.extend({ id: idSchema });
const ok = { ok: true } as const;

/** Payments, review requests and campaigns, under /api/v1/t/:tenantId. */
export const growthRoutes: FastifyPluginAsyncZod = async (app) => {
  const payments = app.payments;
  const reviews = app.reviews;
  const messaging = app.messaging;

  app.get(
    '/payment-connection',
    {
      config: { access: access.tenant('integrations:read', 'payments') },
      schema: { params: tenantParams, response: { 200: paymentConnectionSchema } },
    },
    async (request) => getPaymentConnection(payments, requireActor(request)),
  );
  app.put(
    '/payment-connection',
    {
      config: { access: access.tenant('integrations:manage', 'payments') },
      schema: {
        params: tenantParams,
        body: savePaymentConnectionSchema,
        response: { 200: paymentConnectionSchema },
      },
    },
    async (request) => savePaymentConnection(payments, requireActor(request), request.body),
  );
  app.delete(
    '/payment-connection',
    {
      config: { access: access.tenant('integrations:manage', 'payments') },
      schema: { params: tenantParams, response: { 200: okResponseSchema } },
    },
    async (request) => {
      await removePaymentConnection(payments, requireActor(request));
      return ok;
    },
  );
  app.get(
    '/payments',
    {
      config: { access: access.tenant('quotes:read') },
      schema: {
        params: tenantParams,
        querystring: paymentListQuerySchema,
        response: { 200: paymentListSchema },
      },
    },
    async (request) => listPayments(payments, requireActor(request), request.query),
  );
  app.post(
    '/payments',
    {
      config: { access: access.tenant('quotes:write', 'payments') },
      schema: {
        params: tenantParams,
        body: requestPaymentSchema,
        response: { 200: requestPaymentResponseSchema },
      },
    },
    async (request) => requestPayment(payments, requireActor(request), request.body),
  );

  app.get(
    '/review-settings',
    {
      config: { access: access.tenant('settings:read') },
      schema: { params: tenantParams, response: { 200: reviewSettingsResponseSchema } },
    },
    async (request) => getReviewSettings(reviews, requireActor(request)),
  );
  app.put(
    '/review-settings',
    {
      config: { access: access.tenant('settings:write') },
      schema: {
        params: tenantParams,
        body: reviewSettingsSchema,
        response: { 200: reviewSettingsResponseSchema },
      },
    },
    async (request) => saveReviewSettings(reviews, requireActor(request), request.body),
  );
  app.get(
    '/review-requests',
    {
      config: { access: access.tenant('leads:read') },
      schema: { params: tenantParams, response: { 200: reviewRequestListSchema } },
    },
    async (request) => listReviewRequests(reviews, requireActor(request)),
  );

  app.get(
    '/campaigns',
    {
      config: { access: access.tenant('reports:read', 'campaigns') },
      schema: { params: tenantParams, response: { 200: campaignListSchema } },
    },
    async (request) => listCampaigns(messaging, requireActor(request)),
  );
  app.post(
    '/campaigns/preview',
    {
      config: { access: access.tenant('campaigns:manage', 'campaigns') },
      schema: {
        params: tenantParams,
        body: z.object({ audience: campaignAudienceSchema }),
        response: { 200: audiencePreviewSchema },
      },
    },
    async (request) => previewAudience(messaging, requireActor(request), request.body.audience),
  );
  app.post(
    '/campaigns',
    {
      config: { access: access.tenant('campaigns:manage', 'campaigns') },
      schema: {
        params: tenantParams,
        body: campaignRequestSchema,
        response: { 201: campaignResultsSchema.shape.campaign },
      },
    },
    async (request, reply) =>
      reply.status(201).send(await createCampaign(messaging, requireActor(request), request.body)),
  );
  app.get(
    '/campaigns/:id',
    {
      config: { access: access.tenant('reports:read', 'campaigns') },
      schema: { params: idParams, response: { 200: campaignResultsSchema } },
    },
    async (request) => getCampaignResults(messaging, requireActor(request), request.params.id),
  );
  app.post(
    '/campaigns/:id/send',
    {
      config: { access: access.tenant('campaigns:manage', 'campaigns') },
      schema: { params: idParams, response: { 200: campaignResultsSchema } },
    },
    async (request) => sendCampaign(messaging, requireActor(request), request.params.id),
  );
};

const slugParams = z.object({ slug: z.string().min(3).max(63) });
const linkHeaders = z.object({ 'x-link-token': publicTokenSchema });

/** The customer's feedback page, under /api/v1/public. */
export const feedbackPublicRoutes: FastifyPluginAsyncZod = async (app) => {
  const limit = app.deps.config.PUBLIC_FORM_RATE_LIMIT_PER_10_MIN;
  app.get(
    '/b/:slug/feedback',
    {
      config: { access: access.public, rateLimit: { max: limit * 6, timeWindow: '10 minutes' } },
      schema: {
        params: slugParams,
        headers: linkHeaders,
        response: { 200: publicFeedbackPageSchema },
      },
    },
    async (request) =>
      getFeedbackPage(app.reviews, request.params.slug, request.headers['x-link-token']),
  );
  app.post(
    '/b/:slug/feedback',
    {
      config: { access: access.public, rateLimit: { max: limit, timeWindow: '10 minutes' } },
      bodyLimit: 4 * 1024,
      schema: {
        params: slugParams,
        headers: linkHeaders,
        body: feedbackRequestSchema,
        response: { 200: publicFeedbackPageSchema },
      },
    },
    async (request) =>
      submitFeedback(
        app.reviews,
        request.params.slug,
        request.headers['x-link-token'],
        request.body,
      ),
  );
};

/**
 * Stripe's notifications for one business, at /webhooks/stripe/:tenantId. The body is kept as
 * bytes, because the signature covers them exactly; it is verified with that business's own
 * secret before anything in it is read.
 */
export const stripeWebhookRoutes: FastifyPluginAsyncZod = async (app) => {
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_request, body, done) => {
    done(null, body);
  });
  app.post(
    '/webhooks/stripe/:tenantId',
    { bodyLimit: 256 * 1024, schema: { params: z.object({ tenantId: z.string().max(64) }) } },
    async (request, reply) => {
      const { tenantId } = request.params;
      if (!isUuid(tenantId) || !Buffer.isBuffer(request.body)) return reply.status(400).send();
      try {
        const outcome = await handleStripeEvent(
          app.payments,
          tenantId,
          request.body,
          typeof request.headers['stripe-signature'] === 'string'
            ? request.headers['stripe-signature']
            : undefined,
        );
        request.log.info({ event: 'stripe.notification', outcome });
        return await reply.status(200).send({ received: true });
      } catch (error) {
        if (
          error instanceof AppError ||
          (error instanceof Error && error.name === 'PaymentError')
        ) {
          request.log.info({ event: 'stripe.notification_refused', reason: error.message });
          return reply.status(400).send();
        }
        throw error;
      }
    },
  );
};
