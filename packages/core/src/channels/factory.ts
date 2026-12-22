import { publicApiUrl, type AppConfig } from '../config';
import { createTwilioSender } from './twilio';
import { MockSender, type ChannelSender } from './types';

export const TWILIO_WEBHOOK_PATHS = {
  voice: '/webhooks/twilio/voice',
  dial: '/webhooks/twilio/voice/dial',
  screen: '/webhooks/twilio/voice/screen',
  callStatus: '/webhooks/twilio/voice/status',
  sms: '/webhooks/twilio/sms',
  smsStatus: '/webhooks/twilio/sms/status',
} as const;

/** The sender the configuration asks for. Without provider credentials, the mock. */
export function createSender(config: AppConfig): ChannelSender {
  if (
    config.CHANNEL_PROVIDER === 'twilio' &&
    config.TWILIO_ACCOUNT_SID &&
    config.TWILIO_AUTH_TOKEN
  ) {
    return createTwilioSender({
      accountSid: config.TWILIO_ACCOUNT_SID,
      authToken: config.TWILIO_AUTH_TOKEN,
      statusCallbackUrl: `${publicApiUrl(config)}${TWILIO_WEBHOOK_PATHS.smsStatus}`,
    });
  }
  return new MockSender();
}
