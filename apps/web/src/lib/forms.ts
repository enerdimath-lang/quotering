import { ApiError } from './api';

/** Reads a submitted form into plain text values, trimmed of nothing: the server normalises. */
export function formValues(form: HTMLFormElement): Record<string, string> {
  const values: Record<string, string> = {};
  for (const [key, value] of new FormData(form)) {
    if (typeof value === 'string') values[key] = value;
  }
  return values;
}

/** Per-field messages from a failed request, keyed by field name. */
export function fieldErrors(error: unknown): Record<string, string> {
  const result: Record<string, string> = {};
  if (!(error instanceof ApiError)) return result;
  for (const detail of error.details) {
    const key = detail.path.replace(/^body\//, '');
    result[key] ??= detail.message;
  }
  return result;
}

/** A message for the top of a form. */
export function errorMessage(error: unknown): string | null {
  if (!error) return null;
  return error instanceof ApiError ? error.message : 'Something went wrong. Try again.';
}
