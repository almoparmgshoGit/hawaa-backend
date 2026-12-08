import { z } from 'zod';

import { limits } from '../config/env.js';

/**
 * Shared input schemas. Every request body uses z.strictObject → unknown keys are rejected
 * (Mass Assignment / BOPLA), and values are typed, bounded and trimmed (Improper Input Validation,
 * Parameter Pollution: a repeated query key becomes an array and fails a string schema).
 */

export const uuid = z.uuid({ version: 'v4' });

const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F‪-‮⁦-⁩]/;

/**
 * Plain user text. Control characters and bidi overrides are refused (log injection, spoofing).
 * Output is JSON — clients must render it as text, never as HTML (XSS).
 */
export const text = (max: number, min = 1) =>
  z
    .string()
    .trim()
    .min(min)
    .max(max)
    .refine((s) => !CONTROL_CHARS.test(s), 'contains control characters');

/** Multi-line text (reviews, complaint messages): allows \n only. */
export const longText = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((s) => !CONTROL_CHARS.test(s.replace(/\n/g, '')), 'contains control characters');

/** Person name: letters (any script), combining marks, spaces, apostrophe, hyphen — no markup or symbols. */
export const personName = text(40, 2).refine((s) => /^[\p{L}\p{M}' -]+$/u.test(s), 'invalid name');

/** Saudi mobile: accepts 5XXXXXXXX, 05XXXXXXXX, 9665XXXXXXXX, +9665XXXXXXXX → "+9665XXXXXXXX". */
export const saudiPhone = z
  .string()
  .trim()
  .max(16)
  .transform((s) => s.replace(/[\s-]/g, ''))
  .transform((s) => s.replace(/^(\+?966|0)/, ''))
  .refine((s) => /^5\d{8}$/.test(s), 'invalid Saudi mobile number')
  .transform((s) => `+966${s}`);

export const slug = z.string().regex(/^[a-z][a-z0-9-]{1,31}$/, 'invalid id');

/** Halalas, as an integer — SAR amounts are converted on the client (×100). */
export const halalas = (max = 10_000_000) => z.number().int().min(1).max(max);

export const dateKey = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/, 'expected YYYY-MM-DD');
export const slotKey = z.string().regex(/^([01]\d|2[0-3]):00$/, 'expected HH:00');

export const latitude = z.number().min(-90).max(90);
export const longitude = z.number().min(-180).max(180);

/** Bounded pagination (Pagination Abuse). */
export const pagination = z.object({
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(limits.pageSizeMax).default(20),
});
export type Pagination = z.infer<typeof pagination>;
export const paginate = ({ page, pageSize }: Pagination) => ({ skip: (page - 1) * pageSize, take: pageSize });

/** Search text for ILIKE filters — Prisma escapes nothing for `contains`, so % and _ are stripped. */
export const searchText = z
  .string()
  .trim()
  .max(60)
  .transform((s) => s.replace(/[%_\\]/g, ''))
  .optional();

/** Social profile links: https only, known hosts only — the server never fetches them (no SSRF surface). */
const SOCIAL_HOSTS = ['instagram.com', 'tiktok.com', 'snapchat.com', 'x.com', 'twitter.com', 'youtube.com', 'facebook.com'];
export const socialUrl = z
  .url({ protocol: /^https$/, hostname: z.regexes.domain })
  .max(300)
  .refine((u) => {
    const host = new URL(u).hostname.toLowerCase();
    return SOCIAL_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
  }, 'unsupported link');
