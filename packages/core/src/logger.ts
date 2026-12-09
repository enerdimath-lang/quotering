import { pino, type DestinationStream, type Logger } from 'pino';
import { isSensitiveKey, redact, REDACTED, redactString } from './redact';

export type { Logger };

export interface LoggerOptions {
  level?: string;
  /** Service name added to every line: api, worker. */
  name: string;
  /** Human-readable output for local development. Never used in production. */
  pretty?: boolean;
  destination?: DestinationStream;
}

interface RequestLike {
  id?: unknown;
  method?: unknown;
  url?: unknown;
}

/** Query strings can carry tokens, so only the path of a request is logged. */
function summariseRequest(req: RequestLike): Record<string, unknown> {
  return {
    id: req.id,
    method: req.method,
    path: typeof req.url === 'string' ? req.url.split('?')[0] : undefined,
  };
}

function summariseResponse(res: { statusCode?: unknown }): Record<string, unknown> {
  return { statusCode: res.statusCode };
}

/**
 * Reduces framework objects to a few safe fields, then redacts everything else. Request and
 * response objects are summarised first so the redactor never walks sockets and buffers.
 */
function prepare(object: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(object)) {
    if (key === 'req' && value !== null && typeof value === 'object') {
      out.req = summariseRequest(value);
    } else if (key === 'res' && value !== null && typeof value === 'object') {
      out.res = summariseResponse(value);
    } else {
      out[key] = isSensitiveKey(key) && value != null ? REDACTED : redact(value);
    }
  }
  return out;
}

/**
 * Structured JSON logger. Every object and message passes through redaction, so call sites cannot
 * leak a phone number or token by logging the wrong variable.
 */
export function createLogger(options: LoggerOptions): Logger {
  const base = {
    name: options.name,
    level: options.level ?? 'info',
    formatters: { log: prepare },
    hooks: {
      logMethod(this: Logger, args: Parameters<Logger['info']>, method: (...a: unknown[]) => void) {
        const cleaned = (args as unknown[]).map((arg) =>
          typeof arg === 'string' ? redactString(arg) : arg,
        );
        method.apply(this, cleaned);
      },
    },
  };

  if (options.destination) return pino(base, options.destination);
  if (options.pretty) {
    return pino({ ...base, transport: { target: 'pino-pretty', options: { colorize: true } } });
  }
  return pino(base);
}
