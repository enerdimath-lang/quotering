import { publicApiUrl, type AppConfig } from '../config';
import { tracedFetch, type AdapterOptions } from '../vendorFetch';
import { createGoogleCalendar, parseCredentialsKey, type CalendarProvider } from './calendar';

/** Where Google sends a person back to after they give access. */
export const GOOGLE_CALLBACK_PATH = '/api/v1/integrations/google/callback';

/**
 * The calendar service the configuration provides, with the key for its stored credentials, or
 * nulls when none is configured. Appointments work the same either way.
 */
export function createCalendar(
  config: AppConfig,
  options: AdapterOptions = {},
): {
  calendar: CalendarProvider | null;
  credentialsKey: Buffer | null;
} {
  const credentialsKey = config.CREDENTIALS_ENCRYPTION_KEY
    ? parseCredentialsKey(config.CREDENTIALS_ENCRYPTION_KEY)
    : null;
  if (!config.GOOGLE_CLIENT_ID || !config.GOOGLE_CLIENT_SECRET || !credentialsKey) {
    return { calendar: null, credentialsKey: null };
  }
  return {
    calendar: createGoogleCalendar({
      clientId: config.GOOGLE_CLIENT_ID,
      clientSecret: config.GOOGLE_CLIENT_SECRET,
      redirectUrl: `${publicApiUrl(config)}${GOOGLE_CALLBACK_PATH}`,
      ...(options.logger ? { fetch: tracedFetch(options.logger, 'google_calendar') } : {}),
    }),
    credentialsKey,
  };
}
