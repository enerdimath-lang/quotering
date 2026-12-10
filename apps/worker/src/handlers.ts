import {
  identityPurgeJob,
  purgeExpiredAuthRecords,
  recoverCallJob,
  recoverMissedCall,
  sendMessageJob,
  sendQueuedMessage,
  systemPingJob,
  type ChannelSender,
  type JobQueue,
  type Logger,
  type MessagingDeps,
} from '@quotering/core';
import type { Database } from '@quotering/db';

export interface WorkerDependencies {
  jobs: JobQueue;
  logger: Logger;
  db: Database;
  sender: ChannelSender;
  whatsappEnabled: boolean;
}

/** Registers every job handler. Each later phase adds its handlers here. */
export async function registerHandlers({
  jobs,
  logger,
  db,
  sender,
  whatsappEnabled,
}: WorkerDependencies): Promise<void> {
  const messaging: MessagingDeps = { db, jobs, sender, whatsappEnabled };

  await jobs.work(systemPingJob, async (data) => {
    const lagMs = Date.now() - new Date(data.sentAt).getTime();
    logger.debug({ lagMs }, 'Queue ping');
  });

  await jobs.work(identityPurgeJob, async () => {
    const removed = await purgeExpiredAuthRecords({ db });
    logger.info(removed, 'Expired sessions and tokens removed');
  });

  await jobs.work(recoverCallJob, async (data) => {
    const result = await recoverMissedCall(messaging, data);
    logger.info({ callId: data.callId, result }, 'Missed call handled');
  });

  await jobs.work(sendMessageJob, async (data, context) => {
    const outcome = await sendQueuedMessage(messaging, data, { attempt: context.attempt });
    // No phone number and no text: the message id is enough to find them.
    logger.info({ messageId: data.messageId, outcome }, 'Message send finished');
  });
}

/** Recurring jobs. Called once at worker start; re-registering replaces the schedule. */
export async function registerSchedules(jobs: JobQueue): Promise<void> {
  await jobs.schedule(identityPurgeJob, '17 * * * *', {});
}
