import { publicApiUrl, type AppConfig } from '../config';
import { parseCredentialsKey } from '../scheduling/calendar';
import { tracedFetch, type AdapterOptions } from '../vendorFetch';
import { createJobber, type CrmProvider } from './crm';

/** Where Jobber sends a person back to after they give access. */
export const JOBBER_CALLBACK_PATH = '/api/v1/integrations/jobber/callback';

/**
 * The customer system the configuration provides, with the key for stored credentials. Without
 * Jobber credentials the connection is off; webhooks and API keys still work when the key is set.
 */
export function createIntegrations(
  config: AppConfig,
  options: AdapterOptions = {},
): {
  crm: CrmProvider | null;
  credentialsKey: Buffer | null;
} {
  const credentialsKey = config.CREDENTIALS_ENCRYPTION_KEY
    ? parseCredentialsKey(config.CREDENTIALS_ENCRYPTION_KEY)
    : null;
  if (!config.JOBBER_CLIENT_ID || !config.JOBBER_CLIENT_SECRET || !credentialsKey) {
    return { crm: null, credentialsKey };
  }
  return {
    crm: createJobber({
      clientId: config.JOBBER_CLIENT_ID,
      clientSecret: config.JOBBER_CLIENT_SECRET,
      redirectUrl: `${publicApiUrl(config)}${JOBBER_CALLBACK_PATH}`,
      ...(options.logger ? { fetch: tracedFetch(options.logger, 'jobber') } : {}),
    }),
    credentialsKey,
  };
}
