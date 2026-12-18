import {
  exportDataset,
  exportSummaryPdf,
  getReportSummary,
  type ExportedFile,
} from '@quotering/core';
import {
  exportQuerySchema,
  idSchema,
  reportPeriodSchema,
  reportSummarySchema,
} from '@quotering/shared';
import type { FastifyReply } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { access, requireActor } from '../plugins/access';

const tenantParams = z.object({ tenantId: idSchema });

const sendFile = (reply: FastifyReply, file: ExportedFile) =>
  reply
    .header('content-type', file.contentType)
    .header('content-disposition', `attachment; filename="${file.filename}"`)
    .header('x-content-type-options', 'nosniff')
    .header('cache-control', 'no-store')
    .send(file.body);

/** The dashboard's figures and exports, under /api/v1/t/:tenantId. */
export const reportRoutes: FastifyPluginAsyncZod = async (app) => {
  const deps = app.identity;

  app.get(
    '/reports/summary',
    {
      config: { access: access.tenant('reports:read') },
      schema: {
        params: tenantParams,
        querystring: reportPeriodSchema,
        response: { 200: reportSummarySchema },
      },
    },
    async (request) => getReportSummary(deps, requireActor(request), request.query),
  );

  app.get(
    '/reports/export',
    {
      config: { access: access.tenant('reports:export', 'reports_export') },
      schema: { params: tenantParams, querystring: exportQuerySchema },
    },
    async (request, reply) => {
      const { dataset, from, to } = request.query;
      return sendFile(
        reply,
        await exportDataset(deps, requireActor(request), dataset, { from, to }),
      );
    },
  );

  app.get(
    '/reports/summary.pdf',
    {
      config: { access: access.tenant('reports:export', 'reports_export') },
      schema: { params: tenantParams, querystring: reportPeriodSchema },
    },
    async (request, reply) =>
      sendFile(reply, await exportSummaryPdf(deps, requireActor(request), request.query)),
  );
};
