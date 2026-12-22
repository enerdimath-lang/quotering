import { z } from 'zod';
import { CURRENCIES } from './business';
import { CONVERSATION_STATUSES } from './conversations';
import { idSchema } from './identity';
import { CONVERSATION_CHANNELS } from './messaging';
import { QUOTE_STATUSES } from './pricing';
import { APPOINTMENT_STATUSES } from './scheduling';

/** What else exists for a lead's customer: short lines that link to the full record. */
export const leadRelatedSchema = z.object({
  quotes: z.array(
    z.object({
      id: idSchema,
      number: z.number().int(),
      status: z.enum(QUOTE_STATUSES),
      totalCents: z.number().int(),
      currency: z.enum(CURRENCIES).nullable(),
    }),
  ),
  visits: z.array(
    z.object({
      id: idSchema,
      serviceName: z.string().nullable(),
      startsAt: z.iso.datetime(),
      timeZone: z.string(),
      status: z.enum(APPOINTMENT_STATUSES),
    }),
  ),
  conversations: z.array(
    z.object({
      id: idSchema,
      channel: z.enum(CONVERSATION_CHANNELS),
      status: z.enum(CONVERSATION_STATUSES),
      unreadCount: z.number().int(),
      lastMessageAt: z.iso.datetime().nullable(),
    }),
  ),
});
export type LeadRelated = z.infer<typeof leadRelatedSchema>;
