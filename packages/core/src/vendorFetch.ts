import type { Logger } from './logger';

function hostOf(input: Parameters<typeof fetch>[0]): string | undefined {
  try {
    if (typeof input === 'string') return new URL(input).host;
    return input instanceof URL ? input.host : new URL(input.url).host;
  } catch {
    return undefined;
  }
}

function methodOf(input: Parameters<typeof fetch>[0], init: RequestInit | undefined): string {
  const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
  return method.toUpperCase();
}

/**
 * A `fetch` that logs one `vendor.call` line per request: who was called, how long it took and
 * what came back. Only the host is logged. Paths carry account and record ids, query strings and
 * headers carry tokens, and bodies carry customer data, so none of them reach the log.
 *
 * The request itself is untouched: same arguments, same response, same thrown error.
 */
export function tracedFetch(logger: Logger, vendor: string, base?: typeof fetch): typeof fetch {
  return async (input, init) => {
    const startedAt = performance.now();
    const context = { vendor, method: methodOf(input, init), host: hostOf(input) };
    const elapsed = () => Math.round(performance.now() - startedAt);
    try {
      // The global is read on each call, so a test that replaces it afterwards is still honoured.
      const response = await (base ?? fetch)(input, init);
      const line = {
        event: 'vendor.call',
        ...context,
        status: response.status,
        durationMs: elapsed(),
      };
      if (response.status >= 500) logger.warn(line, 'Vendor call failed');
      else logger.info(line, 'Vendor call');
      return response;
    } catch (error) {
      // A timeout or a refused connection. The name only: messages can quote the address.
      logger.warn(
        {
          event: 'vendor.call_failed',
          ...context,
          durationMs: elapsed(),
          reason: error instanceof Error ? error.name : 'unknown',
        },
        'Vendor could not be reached',
      );
      throw error;
    }
  };
}

/** What a factory needs to make its adapter observable. Without a logger, calls are not logged. */
export interface AdapterOptions {
  logger?: Logger;
}
