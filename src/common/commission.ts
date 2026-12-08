import { Prisma } from '../generated/prisma/client.js';

/**
 * Platform commission of a booking = the sum over its services of price × that service's rate (0 while the expert
 * was exempt). Bookings made before per-service rates existed (all items null) use Booking.commissionPct.
 */

/** Select this on a booking to call bookingCommission(). */
export const COMMISSION_SELECT = {
  subtotalHalalas: true,
  commissionPct: true,
  items: { select: { priceHalalas: true, commissionPct: true } },
} as const;

export function bookingCommission(b: { subtotalHalalas: number; commissionPct: number; items: { priceHalalas: number; commissionPct: number | null }[] }) {
  if (!b.items.some((i) => i.commissionPct !== null)) return Math.round((b.subtotalHalalas * b.commissionPct) / 100);
  return b.items.reduce((s, i) => s + Math.round((i.priceHalalas * (i.commissionPct ?? b.commissionPct)) / 100), 0);
}

/** One service's commission. */
export const itemCommission = (i: { priceHalalas: number; commissionPct: number | null }, bookingPct: number) =>
  Math.floor((i.priceHalalas * (i.commissionPct ?? bookingPct)) / 100);

/** SQL: commission of the booking aliased `b` (for raw aggregates). */
export const COMMISSION_SQL = Prisma.sql`(SELECT COALESCE(SUM(i."priceHalalas" * COALESCE(i."commissionPct", b."commissionPct") / 100), 0)
  FROM "BookingItem" i WHERE i."bookingId" = b.id)`;
