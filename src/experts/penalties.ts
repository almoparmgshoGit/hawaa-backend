import type { Prisma } from '../generated/prisma/client.js';

/**
 * Collects open fines (خصم مادي) from one booking earning, oldest fine first, inside the completion transaction.
 * Per fine and method:
 *  - NEXT_BOOKING: everything left of the earning, booking after booking, until the fine is paid;
 *  - PERCENT:      finePercent % of the earning;
 *  - FIXED:        fineFixedHalalas (at most what's left of the earning).
 * Each collection is a negative PENALTY wallet row (unique per fine + service → never collected twice).
 * Returns the total taken; the caller credits earning − that.
 */
export async function collectFines(tx: Prisma.TransactionClient, expertId: string, itemId: string, earning: number, bookingNo: string) {
  const fines = await tx.expertPenalty.findMany({
    where: { expertId, kind: 'FINE', status: 'ACTIVE' },
    orderBy: { createdAt: 'asc' },
    select: { id: true, amountHalalas: true, collectedHalalas: true, fineMethod: true, finePercent: true, fineFixedHalalas: true },
  });
  let left = earning;
  let taken = 0;
  for (const f of fines) {
    if (left <= 0) break;
    const due = f.amountHalalas - f.collectedHalalas;
    if (due <= 0) continue;
    const cap =
      f.fineMethod === 'PERCENT'
        ? Math.floor((earning * (f.finePercent ?? 0)) / 100)
        : f.fineMethod === 'FIXED'
          ? (f.fineFixedHalalas ?? 0)
          : left;
    const take = Math.min(due, cap, left);
    if (take <= 0) continue;
    const settled = take === due;
    // Compare-and-set on the collected amount: a parallel completion can't collect the same part twice.
    const res = await tx.expertPenalty.updateMany({
      where: { id: f.id, status: 'ACTIVE', collectedHalalas: f.collectedHalalas },
      data: { collectedHalalas: { increment: take }, ...(settled ? { status: 'SETTLED', endedAt: new Date() } : {}) },
    });
    if (res.count !== 1) continue;
    await tx.walletTxn.create({
      data: { userId: expertId, kind: 'PENALTY', amountHalalas: -take, refId: `${f.id}:${itemId}`, note: `خصم مخالفة من الحجز ${bookingNo}` },
    });
    left -= take;
    taken += take;
  }
  return taken;
}

/** Latest end of her active booking pauses (null = none) — ExpertProfile.bookingsPausedUntil. */
export async function syncBookingPause(tx: Prisma.TransactionClient, expertId: string) {
  const agg = await tx.expertPenalty.aggregate({
    where: { expertId, kind: 'BOOKING_PAUSE', status: 'ACTIVE', pausedUntil: { gt: new Date() } },
    _max: { pausedUntil: true },
  });
  await tx.expertProfile.update({ where: { userId: expertId }, data: { bookingsPausedUntil: agg._max.pausedUntil ?? null } });
  return agg._max.pausedUntil ?? null;
}

/** Customers see / book only experts whose booking pause (if any) is over. */
export const notPaused = (now = new Date()): Prisma.ExpertProfileWhereInput => ({
  OR: [{ bookingsPausedUntil: null }, { bookingsPausedUntil: { lte: now } }],
});
