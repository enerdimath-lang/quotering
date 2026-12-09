import { z } from 'zod';

export const healthResponseSchema = z.object({
  status: z.literal('ok'),
});

export const readinessCheckSchema = z.object({
  name: z.string(),
  ok: z.boolean(),
});

export const readinessResponseSchema = z.object({
  status: z.enum(['ready', 'not_ready']),
  checks: z.array(readinessCheckSchema),
});
export type ReadinessResponse = z.infer<typeof readinessResponseSchema>;

export const metaResponseSchema = z.object({
  name: z.string(),
  version: z.string(),
  environment: z.string(),
});
export type MetaResponse = z.infer<typeof metaResponseSchema>;
