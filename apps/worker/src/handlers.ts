import { systemPingJob, type JobQueue, type Logger } from '@quotering/core';

export interface WorkerDependencies {
  jobs: JobQueue;
  logger: Logger;
}

/** Registers every job handler. Each later phase adds its handlers here. */
export async function registerHandlers({ jobs, logger }: WorkerDependencies): Promise<void> {
  await jobs.work(systemPingJob, async (data) => {
    const lagMs = Date.now() - new Date(data.sentAt).getTime();
    logger.debug({ lagMs }, 'Queue ping');
  });
}
