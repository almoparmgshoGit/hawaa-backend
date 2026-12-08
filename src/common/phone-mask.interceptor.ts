import { type CallHandler, type ExecutionContext, Injectable, type NestInterceptor } from '@nestjs/common';
import { map } from 'rxjs';

import type { AuthedRequest } from './auth-context.js';

/** Keys whose string values are phone numbers in admin responses (phone, customerPhone, mobile, …). */
const PHONE_KEY = /phone|mobile/i;

/** "0551234567" → "05•••••567" (keeps the first 2 and last 3 characters). */
export const maskPhone = (v: string) => (v.length < 6 ? '•'.repeat(v.length) : v.slice(0, 2) + '•'.repeat(v.length - 5) + v.slice(-3));

function mask(value: unknown, depth = 0): unknown {
  if (depth > 12 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => mask(v, depth + 1));
  // Only plain objects (skip Dates, Buffers, streams…).
  if (Object.getPrototypeOf(value) !== Object.prototype) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) out[k] = PHONE_KEY.test(k) && typeof v === 'string' && v ? maskPhone(v) : mask(v, depth + 1);
  return out;
}

/**
 * Admins without VIEW_PHONES get every phone number masked — in lists, details and exports alike.
 * Their own account page (/admin/auth/me) is left alone.
 */
@Injectable()
export class PhoneMaskInterceptor implements NestInterceptor {
  intercept(ctx: ExecutionContext, next: CallHandler) {
    if (ctx.getType() !== 'http') return next.handle();
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const p = req.principal;
    if (p?.kind !== 'admin' || p.permissions.includes('VIEW_PHONES') || req.path.startsWith('/admin/auth/')) return next.handle();
    return next.handle().pipe(map((data: unknown) => mask(data)));
  }
}
