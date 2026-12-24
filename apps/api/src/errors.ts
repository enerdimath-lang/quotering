import { AppError } from '@quotering/core';
import type { ApiErrorBody, ErrorCode, ErrorDetail } from '@quotering/shared';
import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import {
  hasZodFastifySchemaValidationErrors,
  isResponseSerializationError,
} from 'fastify-type-provider-zod';
import type { App } from './app';

function send(
  reply: FastifyReply,
  request: FastifyRequest,
  status: number,
  code: ErrorCode,
  message: string,
  details?: ErrorDetail[],
): FastifyReply {
  const body: ApiErrorBody = {
    error: { code, message, ...(details ? { details } : {}), requestId: request.id },
  };
  return reply.status(status).send(body);
}

/**
 * One error shape for every failure. Only `AppError` messages reach the client; anything
 * unexpected is logged with its stack and answered as `internal_error`.
 */
export function registerErrorHandling(app: App): void {
  app.setNotFoundHandler((request, reply) =>
    send(reply, request, 404, 'not_found', 'Route not found'),
  );

  app.setErrorHandler((error: FastifyError | AppError | Error, request, reply) => {
    if (error instanceof AppError) {
      return send(reply, request, error.status, error.code, error.message, error.details);
    }

    if (hasZodFastifySchemaValidationErrors(error)) {
      const details = error.validation.map((issue) => ({
        path: `${error.validationContext ?? 'body'}${issue.instancePath}`,
        message: issue.message ?? 'Invalid value',
      }));
      return send(reply, request, 400, 'validation_failed', 'The request is not valid', details);
    }

    if (isResponseSerializationError(error)) {
      request.log.error(
        { event: 'request.bad_response', err: error },
        'Response did not match its schema',
      );
      return send(reply, request, 500, 'internal_error', 'Something went wrong');
    }

    const status = 'statusCode' in error ? (error.statusCode ?? 500) : 500;
    if (status === 429) {
      return send(reply, request, 429, 'rate_limited', 'Too many requests. Try again shortly.');
    }
    if (status === 413) {
      return send(reply, request, 413, 'payload_too_large', 'The request is too large');
    }
    if (status >= 400 && status < 500) {
      // Malformed JSON, unsupported media type and similar framework-level client errors.
      return send(reply, request, status, 'bad_request', 'The request could not be processed');
    }

    request.log.error({ event: 'request.failed', err: error }, 'Unhandled error');
    return send(reply, request, 500, 'internal_error', 'Something went wrong');
  });
}
