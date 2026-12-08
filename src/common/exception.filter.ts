import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import type { Response } from 'express';

import { Prisma } from '../generated/prisma/client.js';
import { type AuthedRequest, clean } from './auth-context.js';

/**
 * Single exit point for errors. Known HTTP errors pass through with their safe body; Prisma
 * constraint errors become 404/409; everything else is a generic 500 with a request id —
 * the stack trace is logged server-side only (Stack Trace Exposure / Improper Error Handling).
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('Errors');

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const req = ctx.getRequest<AuthedRequest>();
    const requestId = req.requestId;

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const body = exception.getResponse();
      const payload: Record<string, unknown> =
        typeof body === 'object' && body !== null ? { ...(body as Record<string, unknown>) } : { message: body };
      // Normalise framework errors (validation, 404 route, payload too large) to {code, message}.
      if (!('code' in payload)) payload.code = HttpStatus[status]?.toLowerCase() ?? 'error';
      delete payload.error;
      // Throttler: tell the client when to retry.
      if (status === 429 && !payload.message) payload.message = 'طلبات كثيرة، حاولي بعد قليل';
      res.status(status).json({ ...payload, statusCode: status, requestId });
      return;
    }

    if (exception instanceof Prisma.PrismaClientKnownRequestError) {
      if (exception.code === 'P2002') {
        res.status(409).json({ statusCode: 409, code: 'conflict', message: 'البيانات موجودة مسبقاً', requestId });
        return;
      }
      if (exception.code === 'P2025' || exception.code === 'P2003') {
        res.status(404).json({ statusCode: 404, code: 'not_found', message: 'العنصر غير موجود', requestId });
        return;
      }
    }

    const err = exception instanceof Error ? exception : new Error(String(exception));
    this.logger.error(`[${requestId}] ${clean(req.method, 10)} ${clean(req.path, 200)} → ${clean(err.message, 500)}`, err.stack);
    res.status(500).json({ statusCode: 500, code: 'internal_error', message: 'حدث خطأ غير متوقع', requestId });
  }
}
