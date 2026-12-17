import { z } from 'zod';

import { dateKey, latitude, longitude, slotKey, slug, text, uuid } from '../common/schemas.js';

/**
 * The client sends WHAT it wants (expert, service, option, time) — never prices, totals, deposits or statuses.
 * Everything with money is computed on the server from the database (Price / Discount / Payment manipulation).
 */
export const bookingItemInput = z.strictObject({
  expertId: uuid,
  serviceId: uuid,
  optionId: uuid.optional(),
  // Bounded, non-negative (Negative Quantity Manipulation). No business limit (user, 2026-12-17): the booking just gets longer.
  companions: z.number().int().min(0).max(99).default(0),
  date: dateKey,
  slot: slotKey,
});

export const quoteSchema = z.strictObject({
  cityId: slug,
  items: z.array(bookingItemInput).min(1).max(5),
  couponCode: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9]{3,20}$/)
    .optional(),
  /** Pay part of the booking with loyalty points. The client only asks — how many and what they're worth is computed here. */
  usePoints: z.boolean().default(false),
  /** Pay the whole amount online now (nothing at the visit) instead of the deposit only. */
  payFull: z.boolean().default(false),
});
export type QuoteInput = z.infer<typeof quoteSchema>;

/** Reserve a picked time for 10 minutes while she finishes the cart. */
export const holdSchema = bookingItemInput.extend({
  cityId: slug,
  /** Her hold for the same cart line when she changes its time — released first. */
  replaceHoldId: uuid.optional(),
});
export type HoldInput = z.infer<typeof holdSchema>;

export const releaseHoldsSchema = z.strictObject({ ids: z.array(uuid).min(1).max(10) });

export const createBookingSchema = quoteSchema.extend({
  /** Every service must come with her live slot hold (POST /bookings/holds). */
  items: z.array(bookingItemInput.extend({ holdId: uuid })).min(1).max(5),
  address: z.strictObject({
    area: text(120),
    street: text(200),
    latitude: latitude.optional(),
    longitude: longitude.optional(),
  }),
  /** Opened from a friend's expert link (ترشيح خبيرة): her code + the recommended expert. */
  referral: z.strictObject({ code: z.string().trim().toUpperCase().regex(/^[A-Z0-9]{5,12}$/), expertId: uuid }).optional(),
});
export type CreateBookingInput = z.infer<typeof createBookingSchema>;

/** Idempotency-Key header (Duplicate Transaction / Replay). */
export const idempotencyKey = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/, 'Idempotency-Key header is required (16–64 chars)');

export const cancelSchema = z.strictObject({ reason: text(300).optional() });

export const reviewSchema = z.strictObject({
  rating: z.number().int().min(1).max(5),
  text: z
    .string()
    .trim()
    .max(500)
    .optional()
    .transform((s) => s || undefined),
});

export const customerListSchema = z.object({
  status: z.enum(['upcoming', 'past', 'cancelled']).default('upcoming'),
  page: z.coerce.number().int().min(1).max(1000).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
});
