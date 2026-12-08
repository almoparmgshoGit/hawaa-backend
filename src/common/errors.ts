import { HttpException, HttpStatus } from '@nestjs/common';

/**
 * Errors carry a stable machine `code` for the apps and a short Arabic `message` for display.
 * Internal details (SQL, stack, file paths) never leave the server (Verbose Error Messages).
 */
export class AppError extends HttpException {
  constructor(status: HttpStatus, code: string, message: string) {
    super({ statusCode: status, code, message }, status);
  }
}

export const badRequest = (code: string, message: string) => new AppError(HttpStatus.BAD_REQUEST, code, message);
export const unauthorized = (code = 'unauthorized', message = 'يجب تسجيل الدخول') =>
  new AppError(HttpStatus.UNAUTHORIZED, code, message);
export const forbidden = (code = 'forbidden', message = 'ليس لديك صلاحية لهذا الإجراء') =>
  new AppError(HttpStatus.FORBIDDEN, code, message);
/** Used for "doesn't exist" AND "not yours" — the caller can't tell them apart (no IDOR oracle). */
export const notFound = (code = 'not_found', message = 'العنصر غير موجود') => new AppError(HttpStatus.NOT_FOUND, code, message);
export const conflict = (code: string, message: string) => new AppError(HttpStatus.CONFLICT, code, message);
export const serviceUnavailable = (code: string, message: string) => new AppError(HttpStatus.SERVICE_UNAVAILABLE, code, message);
export const tooMany = (code: string, message: string) => new AppError(HttpStatus.TOO_MANY_REQUESTS, code, message);
