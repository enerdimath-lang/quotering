import {
  accountEmailJob,
  sendAccountEmail,
  aiTurnJob,
  deliverWebhook,
  reviewRequestJob,
  retentionJob,
  runRetention,
  sendReviewRequest,
  dispatchOutboundEvents,
  eventsDispatchJob,
  integrationSyncJob,
  runIntegrationSync,
  webhookDeliverJob,
  type CrmProvider,
  type IntegrationDeps,
  analyseEvidence,
  evidenceAnalyseJob,
  evidencePurgeJob,
  purgeExpiredEvidence,
  quoteFollowUpJob,
  runQuoteFollowUp,
  type EvidenceDeps,
  type FileStorage,
  type QuoteDeps,
  calendarReconcileJob,
  calendarSyncJob,
  reconcileCalendar,
  reminderJob,
  sendReminder,
  syncAppointment,
  type CalendarProvider,
  type SchedulingDeps,
  followUpJob,
  identityPurgeJob,
  purgeExpiredAuthRecords,
  recoverCallJob,
  recoverMissedCall,
  runAiTurn,
  runFollowUp,
  sendMessageJob,
  sendQueuedMessage,
  systemPingJob,
  emergencyCallOutJob,
  runEmergencyCallOut,
  sendStaffEmail,
  sendStaffText,
  staffEmailJob,
  staffTextJob,
  type Mailer,
  type StaffAlertDeps,
  type AiDeps,
  type AiProvider,
  type ChannelSender,
  type JobQueue,
  type Logger,
  type MessagingDeps,
  tracedFetch,
} from '@quotering/core';
import type { Database } from '@quotering/db';

export interface WorkerDependencies {
  jobs: JobQueue;
  logger: Logger;
  db: Database;
  sender: ChannelSender;
  /** Sends account emails, and notifications to the business's own people. */
  mailer: Mailer;
  whatsappEnabled: boolean;
  ai: AiProvider;
  calendar: CalendarProvider | null;
  credentialsKey: Buffer | null;
  storage: FileStorage;
  fileKey: Buffer;
  webOrigin: string;
  apiUrl: string;
  crm: CrmProvider | null;
  /** Encrypts integration credentials and webhook secrets. Set even without Google Calendar. */
  integrationKey: Buffer | null;
}

/** Registers every job handler. Each later phase adds its handlers here. */
export async function registerHandlers({
  jobs,
  logger,
  db,
  sender,
  mailer,
  whatsappEnabled,
  ai,
  calendar,
  credentialsKey,
  storage,
  fileKey,
  webOrigin,
  apiUrl,
  crm,
  integrationKey,
}: WorkerDependencies): Promise<void> {
  const messaging: MessagingDeps = { db, jobs, sender, whatsappEnabled };
  const assistant: AiDeps = { ...messaging, ai };
  const scheduling: SchedulingDeps = { ...messaging, calendar, credentialsKey };
  const quoting: QuoteDeps = { ...messaging, webOrigin };
  const evidence: EvidenceDeps = { ...messaging, storage, fileKey, ai, webOrigin, apiUrl };
  const integrations: IntegrationDeps = {
    ...messaging,
    crm,
    credentialsKey: integrationKey,
    webhookFetch: tracedFetch(logger, 'webhook'),
  };

  const alerts: StaffAlertDeps = { ...messaging, mailer, webOrigin };

  await jobs.work(accountEmailJob, async (data) => {
    const outcome = await sendAccountEmail({ db, mailer, webOrigin }, data);
    logger.info({ event: 'account.email', kind: data.kind, outcome }, 'Account email');
  });

  await jobs.work(staffEmailJob, async (data) => {
    const outcome = await sendStaffEmail(alerts, data);
    logger.info(
      { event: 'alert.staff_email', alert: data.event, membershipId: data.membershipId, outcome },
      'Staff email',
    );
  });

  await jobs.work(staffTextJob, async (data) => {
    const outcome = await sendStaffText(alerts, data);
    logger.info({ event: 'alert.staff_text', alert: data.event, outcome }, 'Staff text');
  });

  await jobs.work(emergencyCallOutJob, async (data, context) => {
    const outcome = await runEmergencyCallOut(alerts, data, { attempt: context.attempt });
    const details = { event: 'alert.call_out', alertId: data.alertId, step: data.step, outcome };
    if (outcome === 'exhausted') logger.warn(details, 'Nobody responded to an emergency');
    else logger.info(details, 'Emergency call-out');
  });

  // Finishing is the point: the platform console and /metrics read when this last happened.
  await jobs.work(systemPingJob, async () => {
    logger.debug('Queue ping');
  });

  await jobs.work(identityPurgeJob, async () => {
    const removed = await purgeExpiredAuthRecords({ db });
    logger.info({ event: 'identity.purged', ...removed }, 'Expired sessions and tokens removed');
  });

  await jobs.work(recoverCallJob, async (data) => {
    const result = await recoverMissedCall(messaging, data);
    logger.info({ event: 'call.recovered', callId: data.callId, result }, 'Missed call handled');
  });

  await jobs.work(sendMessageJob, async (data, context) => {
    const outcome = await sendQueuedMessage(messaging, data, { attempt: context.attempt });
    // No phone number and no text: the message id is enough to find them.
    logger.info(
      { event: 'message.send', messageId: data.messageId, outcome },
      'Message send finished',
    );
  });

  await jobs.work(aiTurnJob, async (data, context) => {
    const outcome = await runAiTurn(assistant, data, {
      attempt: context.attempt,
      // On the last attempt a provider failure is recorded for a person instead of thrown.
      lastAttempt: context.attempt >= (aiTurnJob.retryLimit ?? 0),
    });
    // Ids and the outcome only. Nothing the customer or the model wrote is logged.
    logger.info(
      { event: 'assistant.turn', conversationId: data.conversationId, outcome },
      'Assistant turn finished',
    );
  });

  await jobs.work(calendarSyncJob, async (data, context) => {
    const outcome = await syncAppointment(scheduling, data, {
      lastAttempt: context.attempt >= (calendarSyncJob.retryLimit ?? 0),
    });
    logger.info(
      { event: 'calendar.write', appointmentId: data.appointmentId, outcome },
      'Calendar write finished',
    );
  });

  await jobs.work(calendarReconcileJob, async () => {
    const queued = await reconcileCalendar(scheduling);
    if (queued > 0) {
      logger.warn(
        { event: 'calendar.requeued', queued },
        'Calendar writes were waiting and have been queued again',
      );
    }
  });

  await jobs.work(reminderJob, async (data) => {
    const outcome = await sendReminder(scheduling, data);
    logger.info(
      { event: 'appointment.reminder', appointmentId: data.appointmentId, outcome },
      'Appointment reminder handled',
    );
  });

  await jobs.work(quoteFollowUpJob, async (data) => {
    const outcome = await runQuoteFollowUp(quoting, data);
    logger.info(
      { event: 'quote.reminder', quoteId: data.quoteId, outcome },
      'Quote reminder handled',
    );
  });

  await jobs.work(evidenceAnalyseJob, async (data, context) => {
    const outcome = await analyseEvidence(evidence, data, {
      lastAttempt: context.attempt >= (evidenceAnalyseJob.retryLimit ?? 0),
    });
    logger.info(
      { event: 'evidence.read', evidenceId: data.evidenceId, outcome },
      'Photo reading finished',
    );
  });

  await jobs.work(evidencePurgeJob, async () => {
    const removed = await purgeExpiredEvidence(evidence);
    if (removed > 0) {
      logger.info(
        { event: 'evidence.purged', removed },
        'Files past their keeping period were removed',
      );
    }
  });

  await jobs.work(eventsDispatchJob, async () => {
    const handled = await dispatchOutboundEvents(integrations);
    if (handled > 0) logger.info({ event: 'events.dispatched', handled }, 'Events handed on');
  });

  await jobs.work(integrationSyncJob, async (data, context) => {
    const outcome = await runIntegrationSync(integrations, data, {
      lastAttempt: context.attempt >= (integrationSyncJob.retryLimit ?? 0),
    });
    logger.info(
      { event: 'integration.sync', syncRecordId: data.syncRecordId, outcome },
      'Lead copy handled',
    );
  });

  await jobs.work(webhookDeliverJob, async (data, context) => {
    const outcome = await deliverWebhook(integrations, data, {
      lastAttempt: context.attempt >= (webhookDeliverJob.retryLimit ?? 0),
    });
    logger.info(
      { event: 'webhook.delivery', deliveryId: data.deliveryId, outcome },
      'Notification handled',
    );
  });

  await jobs.work(reviewRequestJob, async (data) => {
    const outcome = await sendReviewRequest({ ...messaging, webOrigin }, data);
    logger.info(
      { event: 'review.request', appointmentId: data.appointmentId, outcome },
      'Review request handled',
    );
  });

  await jobs.work(retentionJob, async () => {
    const removed = await runRetention({ db, ...(messaging.now ? { now: messaging.now } : {}) });
    logger.info({ event: 'retention.purged', ...removed }, 'Old provider records removed');
  });

  await jobs.work(followUpJob, async (data) => {
    const outcome = await runFollowUp(assistant, data);
    logger.info(
      { event: 'assistant.follow_up', conversationId: data.conversationId, outcome },
      'Follow-up handled',
    );
  });
}

/** Recurring jobs. Called once at worker start; re-registering replaces the schedule. */
export async function registerSchedules(jobs: JobQueue): Promise<void> {
  await jobs.schedule(systemPingJob, '* * * * *', {});
  await jobs.schedule(identityPurgeJob, '17 * * * *', {});
  await jobs.schedule(calendarReconcileJob, '*/10 * * * *', {});
  await jobs.schedule(evidencePurgeJob, '41 3 * * *', {});
  await jobs.schedule(eventsDispatchJob, '* * * * *', {});
  await jobs.schedule(retentionJob, '23 4 * * *', {});
}
