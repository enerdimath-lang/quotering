import {
  identityPurgeJob,
  purgeExpiredAuthRecords,
  systemPingJob,
  type JobQueue,
  type Logger,
} from '@quotering/core';
import type { Database } from '@quotering/db';

export interface WorkerDependencies {
  jobs: JobQueue;
  logger: Logger;
  db: Database;
}

/** Registers every job handler. Each later phase adds its handlers here. */
export async function registerHandlers({ jobs, logger, db }: WorkerDependencies): Promise<void> {
  await jobs.work(systemPingJob, async (data) => {
    const lagMs = Date.now() - new Date(data.sentAt).getTime();
    logger.debug({ lagMs }, 'Queue ping');
  });

  await jobs.work(identityPurgeJob, async () => {
    const removed = await purgeExpiredAuthRecords({ db });
    logger.info(removed, 'Expired sessions and tokens removed');
  });
}

/** Recurring jobs. Called once at worker start; re-registering replaces the schedule. */
export async function registerSchedules(jobs: JobQueue): Promise<void> {
  await jobs.schedule(identityPurgeJob, '17 * * * *', {});
}
