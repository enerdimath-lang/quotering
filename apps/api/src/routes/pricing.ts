import {
  approveQuote,
  createEstimate,
  createQuote,
  decideQuote,
  getPricingRules,
  getPublicQuote,
  getQuote,
  listEstimates,
  listPricingRuleVersions,
  listQuotes,
  requestQuoteApproval,
  reviseQuote,
  savePricingRules,
  sendQuote,
} from '@quotering/core';
import {
  createQuoteRequestSchema,
  estimateListSchema,
  estimateRequestSchema,
  estimateSchema,
  idSchema,
  pricingRulesHistorySchema,
  pricingRulesSchema,
  pricingRulesVersionSchema,
  publicQuoteSchema,
  publicTokenSchema,
  quoteDecisionRequestSchema,
  quoteDetailSchema,
  quoteListQuerySchema,
  quoteListSchema,
  reviseQuoteRequestSchema,
  sendQuoteResponseSchema,
} from '@quotering/shared';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { access, requireActor } from '../plugins/access';

const tenantParams = z.object({ tenantId: idSchema });
const quoteParams = tenantParams.extend({ quoteId: idSchema });
const leadParams = tenantParams.extend({ leadId: idSchema });

/** Pricing rules, estimates and quotes, under /api/v1/t/:tenantId. */
export const pricingRoutes: FastifyPluginAsyncZod = async (app) => {
  const deps = app.pricing;
  const read = { access: access.tenant('quotes:read') };
  const write = { access: access.tenant('quotes:write') };

  app.get(
    '/pricing-rules',
    {
      config: { access: access.tenant('pricing:read') },
      schema: { params: tenantParams, response: { 200: pricingRulesVersionSchema } },
    },
    async (request) => getPricingRules(deps, requireActor(request)),
  );
  app.put(
    '/pricing-rules',
    {
      config: { access: access.tenant('pricing:write') },
      schema: {
        params: tenantParams,
        body: pricingRulesSchema,
        response: { 200: pricingRulesVersionSchema },
      },
    },
    async (request) => savePricingRules(deps, requireActor(request), request.body),
  );
  app.get(
    '/pricing-rules/versions',
    {
      config: { access: access.tenant('pricing:read') },
      schema: { params: tenantParams, response: { 200: pricingRulesHistorySchema } },
    },
    async (request) => listPricingRuleVersions(deps, requireActor(request)),
  );

  app.post(
    '/estimates',
    {
      config: write,
      schema: {
        params: tenantParams,
        body: estimateRequestSchema,
        response: { 201: estimateSchema },
      },
    },
    async (request, reply) =>
      reply.status(201).send(await createEstimate(deps, requireActor(request), request.body)),
  );
  app.get(
    '/leads/:leadId/estimates',
    { config: read, schema: { params: leadParams, response: { 200: estimateListSchema } } },
    async (request) => listEstimates(deps, requireActor(request), request.params.leadId),
  );

  app.get(
    '/quotes',
    {
      config: read,
      schema: {
        params: tenantParams,
        querystring: quoteListQuerySchema,
        response: { 200: quoteListSchema },
      },
    },
    async (request) => listQuotes(deps, requireActor(request), request.query),
  );
  app.post(
    '/quotes',
    {
      config: write,
      schema: {
        params: tenantParams,
        body: createQuoteRequestSchema,
        response: { 200: quoteDetailSchema, 201: quoteDetailSchema },
      },
    },
    async (request, reply) => {
      const result = await createQuote(deps, requireActor(request), request.body);
      return reply.status(result.created ? 201 : 200).send(result.detail);
    },
  );
  app.get(
    '/quotes/:quoteId',
    { config: read, schema: { params: quoteParams, response: { 200: quoteDetailSchema } } },
    async (request) => getQuote(deps, requireActor(request), request.params.quoteId),
  );
  app.put(
    '/quotes/:quoteId',
    {
      config: write,
      schema: {
        params: quoteParams,
        body: reviseQuoteRequestSchema,
        response: { 200: quoteDetailSchema },
      },
    },
    async (request) =>
      reviseQuote(deps, requireActor(request), request.params.quoteId, request.body),
  );
  app.post(
    '/quotes/:quoteId/request-approval',
    { config: write, schema: { params: quoteParams, response: { 200: quoteDetailSchema } } },
    async (request) => requestQuoteApproval(deps, requireActor(request), request.params.quoteId),
  );
  app.post(
    '/quotes/:quoteId/approve',
    {
      config: { access: access.tenant('quotes:approve') },
      schema: { params: quoteParams, response: { 200: quoteDetailSchema } },
    },
    async (request) => approveQuote(deps, requireActor(request), request.params.quoteId),
  );
  app.post(
    '/quotes/:quoteId/send',
    { config: write, schema: { params: quoteParams, response: { 200: sendQuoteResponseSchema } } },
    async (request) => sendQuote(deps, requireActor(request), request.params.quoteId),
  );
};

const slugParams = z.object({ slug: z.string().min(3).max(63) });
/** The link's token travels in a header, so it stays out of the API's addresses and logs. */
export const linkHeaders = z.object({ 'x-link-token': publicTokenSchema });

/** The customer's page for a quote, under /api/v1/public. The token is what opens one quote. */
export const quotePublicRoutes: FastifyPluginAsyncZod = async (app) => {
  const deps = app.pricing;
  const limit = app.deps.config.PUBLIC_FORM_RATE_LIMIT_PER_10_MIN;

  app.get(
    '/b/:slug/quote',
    {
      config: { access: access.public, rateLimit: { max: limit * 6, timeWindow: '10 minutes' } },
      schema: { params: slugParams, headers: linkHeaders, response: { 200: publicQuoteSchema } },
    },
    async (request) => getPublicQuote(deps, request.params.slug, request.headers['x-link-token']),
  );
  app.post(
    '/b/:slug/quote/decision',
    {
      config: { access: access.public, rateLimit: { max: limit, timeWindow: '10 minutes' } },
      bodyLimit: 4 * 1024,
      schema: {
        params: slugParams,
        headers: linkHeaders,
        body: quoteDecisionRequestSchema,
        response: { 200: publicQuoteSchema },
      },
    },
    async (request) =>
      decideQuote(deps, request.params.slug, request.headers['x-link-token'], request.body),
  );
};
