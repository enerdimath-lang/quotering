import { ERROR_STATUS, type ErrorCode, type ErrorDetail } from '@quotering/shared';

/**
 * An error that is safe to show to the caller. Anything else that reaches the HTTP layer is
 * reported as `internal_error` without its message.
 */
/** True when the database refused a change because other rows still point at the one changed. */
export function foreignKeyViolation(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
    if ((current as { code?: unknown }).code === '23503') return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly details?: ErrorDetail[];

  constructor(code: ErrorCode, message: string, details?: ErrorDetail[]) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.status = ERROR_STATUS[code];
    if (details) this.details = details;
  }
}

export const notFound = (what = 'Resource') => new AppError('not_found', `${what} not found`);
export const forbidden = (message = 'You do not have permission to do this') =>
  new AppError('forbidden', message);
export const unauthenticated = (message = 'Sign in to continue') =>
  new AppError('unauthenticated', message);
export const conflict = (message: string) => new AppError('conflict', message);
export const ruleViolation = (message: string, details?: ErrorDetail[]) =>
  new AppError('rule_violation', message, details);
export const badRequest = (message: string, details?: ErrorDetail[]) =>
  new AppError('bad_request', message, details);
