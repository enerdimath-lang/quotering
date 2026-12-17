import { apiErrorSchema, type ErrorCode, type ErrorDetail } from '@quotering/shared';
import type { z } from 'zod';

/** A failed API call, with the stable error code the server returned. */
export class ApiError extends Error {
  readonly code: ErrorCode | 'network_error';
  readonly status: number;
  readonly details: ErrorDetail[];
  readonly requestId: string | undefined;

  constructor(
    code: ErrorCode | 'network_error',
    message: string,
    status: number,
    details: ErrorDetail[] = [],
    requestId?: string,
  ) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
    this.details = details;
    this.requestId = requestId;
  }
}

export interface RequestOptions<T extends z.ZodType> {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  /** Schema of the success response. The response is rejected if it does not match. */
  schema: T;
  signal?: AbortSignal;
  /** Extra request headers, for example the access token of a website chat. */
  headers?: Record<string, string>;
  /** Statuses that carry a valid body even though they are not 2xx (for example readiness 503). */
  acceptStatuses?: number[];
}

/**
 * The only way the app talks to the API. Requests are same-origin, carry the session cookie, and
 * state-changing requests carry the CSRF header. The session token itself is never readable here.
 */
export async function apiRequest<T extends z.ZodType>(
  path: string,
  options: RequestOptions<T>,
): Promise<z.infer<T>> {
  if (!path.startsWith('/')) {
    throw new Error('API paths must be relative to the application origin');
  }
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = { ...options.headers, accept: 'application/json' };
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  if (method !== 'GET') headers['x-quotering-csrf'] = '1';

  let response: Response;
  try {
    response = await fetch(path, {
      method,
      headers,
      credentials: 'same-origin',
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw new ApiError('network_error', 'Could not reach the server. Check your connection.', 0);
  }

  const payload: unknown =
    response.status === 204 ? undefined : await response.json().catch(() => undefined);

  if (!response.ok && !options.acceptStatuses?.includes(response.status)) {
    const parsed = apiErrorSchema.safeParse(payload);
    if (parsed.success) {
      const { code, message, details, requestId } = parsed.data.error;
      throw new ApiError(code, message, response.status, details ?? [], requestId);
    }
    throw new ApiError('internal_error', 'Something went wrong', response.status);
  }

  const result = options.schema.safeParse(payload);
  if (!result.success) {
    throw new ApiError('internal_error', 'The server sent an unexpected response', response.status);
  }
  return result.data;
}

/**
 * Sends one file as the body of a POST. The server decides what the file really is from its
 * bytes; the type sent here only has to be one it accepts.
 */
export async function apiUpload<T extends z.ZodType>(
  path: string,
  file: File,
  options: { schema: T; headers?: Record<string, string> },
): Promise<z.infer<T>> {
  if (!path.startsWith('/')) {
    throw new Error('API paths must be relative to the application origin');
  }
  let response: Response;
  try {
    response = await fetch(path, {
      method: 'POST',
      headers: {
        ...options.headers,
        accept: 'application/json',
        'content-type': file.type || 'application/octet-stream',
        'x-file-name': encodeURIComponent(file.name.slice(0, 200)),
        'x-quotering-csrf': '1',
      },
      credentials: 'same-origin',
      body: file,
    });
  } catch {
    throw new ApiError('network_error', 'Could not reach the server. Check your connection.', 0);
  }
  const payload: unknown = await response.json().catch(() => undefined);
  if (!response.ok) {
    const parsed = apiErrorSchema.safeParse(payload);
    if (parsed.success) {
      const { code, message, details, requestId } = parsed.data.error;
      throw new ApiError(code, message, response.status, details ?? [], requestId);
    }
    throw new ApiError(
      'internal_error',
      response.status === 415 || response.status === 413
        ? 'This kind of file is not accepted. Send a JPEG, PNG or WebP photo, or an MP4 or MOV video.'
        : 'Something went wrong',
      response.status,
    );
  }
  const result = options.schema.safeParse(payload);
  if (!result.success) {
    throw new ApiError('internal_error', 'The server sent an unexpected response', response.status);
  }
  return result.data;
}

/** A key that stays the same for one attempt, so a double click does the thing once. */
export function newRequestKey(prefix: string): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return `${prefix}_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}
