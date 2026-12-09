import { z } from 'zod';
import { defineJob, type JobDefinition } from './jobs';

/**
 * Queue health probe. The worker runs it on a schedule; it proves that jobs are being picked up.
 */
export const systemPingJob = defineJob({
  name: 'system.ping',
  schema: z.object({ sentAt: z.iso.datetime() }),
  retryLimit: 1,
  retryDelaySeconds: 1,
  expireInSeconds: 30,
});

/** Every job the platform knows. `npm run db:migrate` creates a queue for each. */
export const JOBS: ReadonlyArray<JobDefinition<unknown>> = [systemPingJob];
