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
      message: redactString(error.message),
      ...(error.stack ? { stack: redactString(error.stack) } : {}),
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
