import { Catch, ArgumentsHost, HttpException, HttpStatus, NotFoundException } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import * as Sentry from '@sentry/nestjs';
import type { Request, Response } from 'express';

import { LoggerService } from '@ci/common/logging';

import { RouteSwitchedOffException } from './RouteSwitchedOffException';

// HTTP status codes that represent expected application flow, not errors
const EXPECTED_HTTP_STATUSES = new Set([
  HttpStatus.BAD_REQUEST, // 400
  HttpStatus.UNAUTHORIZED, // 401
  HttpStatus.FORBIDDEN, // 403
  HttpStatus.NOT_FOUND, // 404
  HttpStatus.METHOD_NOT_ALLOWED, // 405
  HttpStatus.CONFLICT, // 409
  HttpStatus.UNPROCESSABLE_ENTITY, // 422
  HttpStatus.TOO_MANY_REQUESTS, // 429
]);

@Catch()
export class GlobalExceptionsFilter extends BaseExceptionFilter {
  constructor(private readonly logger: LoggerService) {
    super();
    this.logger.setContext(GlobalExceptionsFilter.name);
  }

  catch(caught: unknown, host: ArgumentsHost) {
    const contextType = host.getType<string>();
    if (contextType === 'http') {
      const http = host.switchToHttp();
      const request = http.getRequest<Request>();
      const privateRoute =
        /^(?:https?:\/\/[^/?#]+)?(?:\/+api)?\/+v1\/+spatial\/+(dialogue|activities|visits)(?:[/?#]|$)/i.exec(
          request.originalUrl ?? request.url,
        );
      // POST /visits also accepts the one-item approval for older integrations.
      const section = privateRoute?.[1]?.toLowerCase();
      if (section && (section !== 'visits' || request.method === 'POST')) {
        // Parser errors can retain the entire body and database errors can
        // include every bound parameter. Keep both out of logs and telemetry,
        // including Nest's own fallback logger for non-HTTP exceptions.
        const status = privateStatus(caught);
        const message =
          {
            dialogue: 'Private dialogue request failed',
            activities: 'Private activity request failed',
            visits: 'Private visit request failed',
          }[section] ?? 'Private request failed';
        const response = http.getResponse<Response>();
        if (!response.headersSent) {
          response.setHeader('Cache-Control', 'private, no-store');
        }

        if (status >= 500) {
          this.logger.error(message, { status });
        } else {
          this.logger.warn(message, { status });
        }

        return super.catch(new HttpException(message, status), host);
      }
    }

    const exception = contextType === 'http' ? asMissingRoute(caught, host) : caught;
    const isHttpException = exception instanceof HttpException;
    const status = isHttpException ? exception.getStatus() : HttpStatus.INTERNAL_SERVER_ERROR;
    const isExpectedError = EXPECTED_HTTP_STATUSES.has(status);

    const error = exception instanceof Error ? exception : new Error(String(exception));

    if (isExpectedError) {
      this.logger.warn(error);
    } else {
      this.logger.error(error);
      // Only unexpected failures are worth a Sentry event — 401/404/429 are
      // normal traffic and would drown the real defects. No-op when reporting
      // is disabled (see common/telemetry/settings.ts).
      Sentry.withScope((scope) => {
        scope.setTag('context_type', contextType);
        scope.setTag('http_status', String(status));
        Sentry.captureException(error);
      });
    }

    if (contextType === 'graphql') {
      throw exception;
    }

    super.catch(exception, host);
  }
}

function privateStatus(error: unknown): number {
  if (error instanceof HttpException) {
    return error.getStatus();
  }

  // Express can pass a parser failure directly (e.g. payload too large).
  const code = error instanceof Error && 'statusCode' in error ? error.statusCode : undefined;

  return typeof code === 'number' && Number.isInteger(code) && code >= 400 && code < 500
    ? code
    : HttpStatus.INTERNAL_SERVER_ERROR;
}

/**
 * A switched-off route gets the body, status and log line of Nest's own not-found handler, which words
 * it `Cannot <method> <originalUrl>` with the query string included.
 */
function asMissingRoute(exception: unknown, host: ArgumentsHost): unknown {
  if (!(exception instanceof RouteSwitchedOffException)) {
    return exception;
  }

  const request = host.switchToHttp().getRequest<Request>();

  return withoutStackTrace(
    () => new NotFoundException(`Cannot ${request.method} ${request.originalUrl ?? request.url}`),
  );
}

/**
 * Creates an error with no stack frames, as Nest does for the not-found exception of an address with no
 * route. The logger writes the stack, so one captured here would set the log line apart from that one.
 */
function withoutStackTrace<T>(create: () => T): T {
  const descriptor = Object.getOwnPropertyDescriptor(Error, 'stackTraceLimit');

  if (!descriptor?.writable) {
    return create();
  }

  const { stackTraceLimit } = Error;
  Error.stackTraceLimit = 0;

  try {
    return create();
  } finally {
    Error.stackTraceLimit = stackTraceLimit;
  }
}
