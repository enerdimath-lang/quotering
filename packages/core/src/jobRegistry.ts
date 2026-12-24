import { NOTIFICATION_EVENTS } from '@quotering/shared';
import { z } from 'zod';
import { defineJob, type JobDefinition } from './jobs';

/**
 * Queue health probe, scheduled every minute. The last one done says when a worker was last alive.
 */
export const systemPingJob = defineJob({
  name: 'system.ping',
  schema: z.object({}),
  retryLimit: 1,
  retryDelaySeconds: 1,
  expireInSeconds: 30,
});

/** Housekeeping: deletes expired sessions and spent email tokens. Scheduled hourly. */
export const identityPurgeJob = defineJob({
  name: 'identity.purge-expired',
  schema: z.object({}),
  retryLimit: 2,
  retryDelaySeconds: 60,
  expireInSeconds: 300,
});

const tenantJob = { tenantId: z.uuid() };

/**
 * One email about an account: a link to confirm an address or reset a password, an invitation, or
 * a notice. `id` is the user, or the invitation. The link itself is made when the email is sent.
 */
export const accountEmailJob = defineJob({
  name: 'account.email',
  schema: z.object({
    kind: z.enum([
      'verify_email',
      'reset_password',
      'already_registered',
      'invitation',
      'two_step_reset',
    ]),
    id: z.uuid(),
    /** The business, for an invitation. */
    tenantId: z.uuid().nullable(),
    requestedAt: z.iso.datetime(),
  }),
  retryLimit: 6,
  retryDelaySeconds: 10,
  expireInSeconds: 120,
});

/** Turns a missed call into a lead and a reply decision. Enqueued with the call's status change. */
export const recoverCallJob = defineJob({
  name: 'telephony.recover-call',
  schema: z.object({ ...tenantJob, callId: z.uuid() }),
  retryLimit: 5,
  retryDelaySeconds: 5,
  expireInSeconds: 60,
});

/** Attempts after the first for a message the provider refused for a reason that may pass. */
export const SEND_RETRY_LIMIT = 4;

/** Hands one queued message to the provider. Enqueued with the message. */
export const sendMessageJob = defineJob({
  name: 'messaging.send',
  schema: z.object({ ...tenantJob, messageId: z.uuid() }),
  retryLimit: SEND_RETRY_LIMIT,
  retryDelaySeconds: 10,
  expireInSeconds: 60,
});

/**
 * Lets the assistant answer one customer message. Enqueued with the message. Retried only when
 * the provider failed; a turn that was applied is never applied again.
 */
export const aiTurnJob = defineJob({
  name: 'ai.turn',
  schema: z.object({ ...tenantJob, conversationId: z.uuid(), messageId: z.uuid() }),
  retryLimit: 2,
  retryDelaySeconds: 15,
  // One turn can call the model several times, 45 seconds each. An attempt the queue gives up
  // on while it is still running would be started again beside itself.
  expireInSeconds: 300,
});

/** Sends one reminder when a customer went quiet after the assistant's question. */
export const followUpJob = defineJob({
  name: 'conversation.follow-up',
  schema: z.object({ ...tenantJob, conversationId: z.uuid(), afterMessageId: z.uuid() }),
  retryLimit: 2,
  retryDelaySeconds: 60,
  expireInSeconds: 60,
});

const staffEvent = {
  ...tenantJob,
  event: z.enum(NOTIFICATION_EVENTS),
  conversationId: z.uuid().nullable(),
  leadId: z.uuid().nullable(),
  appointmentId: z.uuid().nullable(),
  quoteId: z.uuid().nullable(),
};

/** Emails one team member that something happened. */
export const staffEmailJob = defineJob({
  name: 'staff.email',
  schema: z.object({ ...staffEvent, membershipId: z.uuid() }),
  retryLimit: 5,
  retryDelaySeconds: 15,
  expireInSeconds: 120,
});

/** Texts the first emergency contact that something happened. */
export const staffTextJob = defineJob({
  name: 'staff.text',
  schema: z.object(staffEvent),
  retryLimit: 4,
  retryDelaySeconds: 10,
  expireInSeconds: 60,
});

/** Texts the next emergency contact about reported danger, until somebody responds. */
export const emergencyCallOutJob = defineJob({
  name: 'staff.emergency',
  schema: z.object({ ...tenantJob, alertId: z.uuid(), step: z.number().int().min(0) }),
  retryLimit: 3,
  retryDelaySeconds: 5,
  expireInSeconds: 60,
});

/** Writes one appointment to the business's connected calendar, or removes its entry. */
export const calendarSyncJob = defineJob({
  name: 'calendar.sync',
  schema: z.object({ ...tenantJob, appointmentId: z.uuid() }),
  retryLimit: 5,
  retryDelaySeconds: 30,
  expireInSeconds: 60,
});

/** Housekeeping: queues calendar writes that have waited too long. Scheduled every ten minutes. */
export const calendarReconcileJob = defineJob({
  name: 'calendar.reconcile',
  schema: z.object({}),
  retryLimit: 1,
  retryDelaySeconds: 60,
  expireInSeconds: 300,
});

/** Reminds a customer of a visit. Enqueued for the reminder time when the visit is scheduled. */
export const reminderJob = defineJob({
  name: 'appointment.reminder',
  schema: z.object({
    ...tenantJob,
    appointmentId: z.uuid(),
    hoursBefore: z.number().int(),
    startsAt: z.iso.datetime(),
  }),
  retryLimit: 3,
  retryDelaySeconds: 60,
  expireInSeconds: 60,
});

/** Reminds a customer once of a quote that is still waiting for an answer. */
export const quoteFollowUpJob = defineJob({
  name: 'quote.follow-up',
  schema: z.object({ ...tenantJob, quoteId: z.uuid(), sentAt: z.iso.datetime() }),
  retryLimit: 3,
  retryDelaySeconds: 60,
  expireInSeconds: 60,
});

/** Has an image model describe one uploaded photo. */
export const evidenceAnalyseJob = defineJob({
  name: 'evidence.analyse',
  schema: z.object({ ...tenantJob, evidenceId: z.uuid() }),
  retryLimit: 3,
  retryDelaySeconds: 60,
  // Fetching the file and two model calls can outlast two minutes.
  expireInSeconds: 300,
});

/** Housekeeping: removes files older than each business keeps them. Scheduled daily. */
export const evidencePurgeJob = defineJob({
  name: 'evidence.purge',
  schema: z.object({}),
  retryLimit: 1,
  retryDelaySeconds: 300,
  expireInSeconds: 900,
});

/** Copies one lead to a connected customer system. */
export const integrationSyncJob = defineJob({
  name: 'integration.sync',
  schema: z.object({ ...tenantJob, syncRecordId: z.uuid() }),
  retryLimit: 5,
  retryDelaySeconds: 60,
  expireInSeconds: 120,
});

/** Sends one signed notification to a business's own address. */
export const webhookDeliverJob = defineJob({
  name: 'webhook.deliver',
  schema: z.object({ ...tenantJob, deliveryId: z.uuid() }),
  retryLimit: 6,
  retryDelaySeconds: 30,
  expireInSeconds: 60,
});

/** Hands recorded events on to webhooks and connected systems. Scheduled every minute. */
export const eventsDispatchJob = defineJob({
  name: 'events.dispatch',
  schema: z.object({}),
  retryLimit: 1,
  retryDelaySeconds: 30,
  expireInSeconds: 120,
});

/** Asks a customer for a review some hours after a completed visit. */
export const reviewRequestJob = defineJob({
  name: 'review.request',
  schema: z.object({ ...tenantJob, appointmentId: z.uuid() }),
  retryLimit: 3,
  retryDelaySeconds: 60,
  expireInSeconds: 60,
});

/** Housekeeping: removes provider event records past their keeping period. Scheduled daily. */
export const retentionJob = defineJob({
  name: 'data.retention',
  schema: z.object({}),
  retryLimit: 1,
  retryDelaySeconds: 300,
  expireInSeconds: 900,
});

/** Every job the platform knows. `npm run db:migrate` creates a queue for each. */
export const JOBS: ReadonlyArray<JobDefinition<unknown>> = [
  systemPingJob,
  identityPurgeJob,
  accountEmailJob,
  recoverCallJob,
  sendMessageJob,
  aiTurnJob,
  followUpJob,
  staffEmailJob,
  staffTextJob,
  emergencyCallOutJob,
  calendarSyncJob,
  calendarReconcileJob,
  reminderJob,
  quoteFollowUpJob,
  evidenceAnalyseJob,
  evidencePurgeJob,
  integrationSyncJob,
  webhookDeliverJob,
  eventsDispatchJob,
  reviewRequestJob,
  retentionJob,
];
