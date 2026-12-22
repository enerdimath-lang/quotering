import {
  assertUploadOpen,
  createEvidenceRequest,
  deleteEvidence,
  getEvidenceSettings,
  getPublicUpload,
  listEvidence,
  notFound,
  publicUpload,
  readEvidenceFile,
  reviewEvidence,
  saveEvidenceSettings,
  uploadEvidence,
  type UploadInput,
} from '@quotering/core';
import {
  createEvidenceRequestSchema,
  EVIDENCE_CONTENT_TYPES,
  evidenceItemSchema,
  evidenceListSchema,
  evidenceRequestResponseSchema,
  evidenceSettingsResponseSchema,
  evidenceSettingsSchema,
  idSchema,
  MAX_VIDEO_BYTES,
  okResponseSchema,
  publicUploadPageSchema,
  publicUploadResponseSchema,
  reviewEvidenceRequestSchema,
  roleHasPermission,
} from '@quotering/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { access, requireActor } from '../plugins/access';
import { linkHeaders } from './pricing';

const OK = { ok: true as const };
const tenantParams = z.object({ tenantId: idSchema });
const leadParams = tenantParams.extend({ leadId: idSchema });
const itemParams = tenantParams.extend({ evidenceId: idSchema });

/**
 * Lets the routes of one plugin receive a photo or video as the request body. Only the accepted
 * types are read at all; anything else is refused by the server before a byte is kept.
 */
function acceptFiles(app: FastifyInstance): void {
  app.addContentTypeParser(
    EVIDENCE_CONTENT_TYPES,
    { parseAs: 'buffer', bodyLimit: MAX_VIDEO_BYTES },
    (_request, body, done) => done(null, body),
  );
}

/** The file in a request, with the name the uploader gave it. */
function fileOf(request: FastifyRequest): UploadInput {
  const name = request.headers['x-file-name'];
  let originalName: string | null = null;
  if (typeof name === 'string') {
    try {
      originalName = decodeURIComponent(name).slice(0, 200);
    } catch {
      // A name that cannot be decoded is dropped. The file itself is still taken.
    }
  }
  return {
    bytes: Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0),
    declaredType: request.headers['content-type'] ?? '',
    originalName,
  };
}

/** Photos and videos of a lead, under /api/v1/t/:tenantId. */
export const evidenceRoutes: FastifyPluginAsyncZod = async (app) => {
  const deps = app.evidence;
  acceptFiles(app);

  app.get(
    '/leads/:leadId/evidence',
    {
      config: { access: access.tenant('evidence:read') },
      schema: { params: leadParams, response: { 200: evidenceListSchema } },
    },
    async (request) => {
      const actor = requireActor(request);
      return listEvidence(
        deps,
        actor,
        request.params.leadId,
        roleHasPermission(actor.role, 'leads:read'),
      );
    },
  );

  app.post(
    '/leads/:leadId/evidence',
    {
      config: { access: access.tenant('evidence:add') },
      bodyLimit: MAX_VIDEO_BYTES,
      schema: {
        params: leadParams,
        response: { 200: evidenceItemSchema, 201: evidenceItemSchema },
      },
    },
    async (request, reply) => {
      const actor = requireActor(request);
      const result = await uploadEvidence(
        deps,
        actor,
        request.params.leadId,
        fileOf(request),
        roleHasPermission(actor.role, 'leads:read'),
      );
      // The same file again is answered with the one already held.
      return reply.status(result.created ? 201 : 200).send(result.item);
    },
  );

  app.post(
    '/evidence-requests',
    {
      config: { access: access.tenant('leads:write') },
      schema: {
        params: tenantParams,
        body: createEvidenceRequestSchema,
        response: { 201: evidenceRequestResponseSchema },
      },
    },
    async (request, reply) =>
      reply
        .status(201)
        .send(await createEvidenceRequest(deps, requireActor(request), request.body)),
  );

  app.put(
    '/evidence/:evidenceId/review',
    {
      config: { access: access.tenant('evidence:review') },
      schema: {
        params: itemParams,
        body: reviewEvidenceRequestSchema,
        response: { 200: evidenceItemSchema },
      },
    },
    async (request) =>
      reviewEvidence(deps, requireActor(request), request.params.evidenceId, request.body),
  );

  app.delete(
    '/evidence/:evidenceId',
    {
      config: { access: access.tenant('evidence:review') },
      schema: { params: itemParams, response: { 200: okResponseSchema } },
    },
    async (request) => {
      await deleteEvidence(deps, requireActor(request), request.params.evidenceId);
      return OK;
    },
  );

  app.get(
    '/evidence-settings',
    {
      config: { access: access.tenant('settings:read') },
      schema: { params: tenantParams, response: { 200: evidenceSettingsResponseSchema } },
    },
    async (request) => getEvidenceSettings(deps, requireActor(request)),
  );
  app.put(
    '/evidence-settings',
    {
      config: { access: access.tenant('settings:write') },
      schema: {
        params: tenantParams,
        body: evidenceSettingsSchema,
        response: { 200: evidenceSettingsResponseSchema },
      },
    },
    async (request) => saveEvidenceSettings(deps, requireActor(request), request.body),
  );
};

const slugParams = z.object({ slug: z.string().min(3).max(63) });

/** The customer's upload page, under /api/v1/public. The token is what opens one request. */
export const evidencePublicRoutes: FastifyPluginAsyncZod = async (app) => {
  const deps = app.evidence;
  const limit = app.deps.config.PUBLIC_FORM_RATE_LIMIT_PER_10_MIN;
  acceptFiles(app);

  app.get(
    '/b/:slug/upload',
    {
      config: { access: access.public, rateLimit: { max: limit * 6, timeWindow: '10 minutes' } },
      schema: {
        params: slugParams,
        headers: linkHeaders,
        response: { 200: publicUploadPageSchema },
      },
    },
    async (request) => getPublicUpload(deps, request.params.slug, request.headers['x-link-token']),
  );
  app.post(
    '/b/:slug/upload',
    {
      // A link takes a fixed number of files, so this only has to stop a flood of refused ones.
      config: { access: access.public, rateLimit: { max: limit * 3, timeWindow: '10 minutes' } },
      bodyLimit: MAX_VIDEO_BYTES,
      // Before the file is read, so a made-up link cannot fill the server's memory.
      preParsing: async (request) => {
        const params = slugParams.safeParse(request.params);
        const headers = linkHeaders.safeParse(request.headers);
        if (!params.success || !headers.success) throw notFound('Page');
        await assertUploadOpen(deps, params.data.slug, headers.data['x-link-token']);
      },
      schema: {
        params: slugParams,
        headers: linkHeaders,
        response: { 201: publicUploadResponseSchema },
      },
    },
    async (request, reply) =>
      reply
        .status(201)
        .send(
          await publicUpload(
            deps,
            request.params.slug,
            request.headers['x-link-token'],
            fileOf(request),
          ),
        ),
  );
};

const fileParams = z.object({ tenantId: idSchema, evidenceId: idSchema });
const fileQuery = z.object({
  exp: z.coerce.number().int().positive(),
  sig: z.string().min(20).max(100),
});

/**
 * Serves one file to whoever holds a link this API signed, under /api/v1/files. An `<img>` cannot
 * send a session header, so the link itself is the permission: it names one file, was handed out
 * only to someone allowed to see it, and stops working after a few minutes.
 */
export const fileRoutes: FastifyPluginAsyncZod = async (app) => {
  const deps = app.evidence;

  app.get(
    '/:tenantId/:evidenceId',
    {
      config: { access: access.public },
      schema: { params: fileParams, querystring: fileQuery },
    },
    async (request, reply) => {
      const file = await readEvidenceFile(deps, {
        tenantId: request.params.tenantId,
        itemId: request.params.evidenceId,
        expires: request.query.exp,
        signature: request.query.sig,
      });
      return (
        reply
          .header('content-type', file.contentType)
          .header('content-disposition', 'inline')
          // The stored type was read from the file's own bytes. The browser must not guess another.
          .header('x-content-type-options', 'nosniff')
          .header('content-security-policy', "default-src 'none'; sandbox")
          // The web app is served from another origin and shows these files.
          .header('cross-origin-resource-policy', 'cross-origin')
          .header('cache-control', 'private, max-age=300')
          .send(file.bytes)
      );
    },
  );
};
