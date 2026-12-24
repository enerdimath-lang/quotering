/**
 * Removes personal data and secrets from values before they are logged.
 *
 * Two rules, both applied at every depth:
 *  1. A property whose name marks it as sensitive is replaced entirely.
 *  2. Any remaining string has email addresses and phone numbers masked.
 */
export const REDACTED = '[redacted]';

const SENSITIVE_KEY =
  /(password|passphrase|secret|token|authorization|cookie|api[-_]?key|signature|credential)/i;

const SENSITIVE_EXACT = new Set(
  [
    'body',
    'messageBody',
    'message_body',
    'text',
    'transcript',
    'phone',
    'phoneNumber',
    'phone_number',
    'from',
    'to',
    'email',
    'address',
    'mediaUrl',
    'media_url',
    'photoUrl',
    'photo_url',
    'fileUrl',
    'file_url',
    'signedUrl',
    'signed_url',
    'ip',
  ].map((k) => k.toLowerCase()),
);

const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
// 9 or more digits, optionally with +, spaces, dots, dashes or brackets, not embedded in an
// identifier such as a UUID or an ISO timestamp.
const PHONE = /(?<![\w-])\+?\d[\d\s().-]{7,}\d(?![\w-])/g;

const MAX_DEPTH = 8;

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_EXACT.has(key.toLowerCase()) || SENSITIVE_KEY.test(key);
}

export function redactString(value: string): string {
  return value.replace(EMAIL, '[email]').replace(PHONE, '[phone]');
}

const FAILED_QUERY = 'Failed query: ';

const isFailedQuery = (error: Error): boolean =>
  error.message.startsWith(FAILED_QUERY) || 'params' in error;

/**
 * The database layer reports a failed statement as "Failed query: <sql>" followed by every value
 * bound to it: names, message text, password hashes. The statement is safe to keep, because it
 * holds placeholders only. The values are not, and no pattern could mask them reliably.
 */
function safeErrorText(error: Error): { message: string; stack?: string } {
  if (!isFailedQuery(error)) {
    return {
      message: redactString(error.message),
      ...(error.stack ? { stack: redactString(error.stack) } : {}),
    };
  }
  const query = (error as { query?: unknown }).query;
  const statement =
    typeof query === 'string'
      ? query
      : (error.message.slice(FAILED_QUERY.length).split('\nparams:')[0] ?? '');
  const message = `${FAILED_QUERY}${statement}`;
  // The stack repeats the message, values included, before its frames. Only the frames are kept.
  const frames = (error.stack ?? '').split('\n').filter((line) => /^\s+at /.test(line));
  return {
    message,
    ...(frames.length > 0 ? { stack: [`${error.name}: ${message}`, ...frames].join('\n') } : {}),
  };
}

/**
 * The same error, safe to hand to something that stores it, as the job queue does with a failed
 * job. A failed statement loses the values that were bound to it and keeps its cause, which
 * carries the database's own code. Any other error is returned as it is.
 */
export function withoutBoundValues(error: unknown): unknown {
  if (!(error instanceof Error) || !isFailedQuery(error)) return error;
  const safe = new Error(safeErrorText(error).message, { cause: error.cause });
  safe.name = error.name;
  return safe;
}

export function redact(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return redactString(value);
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_DEPTH) return '[truncated]';
  if (value instanceof Date) return value;
  if (value instanceof Error) {
    // Errors keep their fields off the enumerable surface, so they are copied out explicitly.
    const error = value as Error & { code?: unknown; cause?: unknown };
    return {
      type: error.name,
      ...safeErrorText(error),
      ...(error.code !== undefined ? { code: error.code } : {}),
      ...(error.cause !== undefined ? { cause: redact(error.cause, depth + 1) } : {}),
    };
  }
  if (Buffer.isBuffer(value)) return '[binary]';
  if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1));

  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value)) {
    out[key] = isSensitiveKey(key) && inner != null ? REDACTED : redact(inner, depth + 1);
  }
  return out;
}
