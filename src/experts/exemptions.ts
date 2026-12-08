import type { Prisma } from '../generated/prisma/client.js';
import type { ExemptionLimit, ExemptionSource } from '../generated/prisma/enums.js';

type Db = Prisma.TransactionClient;

/**
 * إعفاء من العمولة — an expert's exemptions run one after another, in the order they were given (a gift given while
 * another one is running starts when that one ends):
 *  - ORDERS: covers her next N services (a cancelled one gives its place back);
 *  - DAYS / MONTHS: covers services booked inside its window.
 * It is decided at booking time: the service is stamped with commissionPct 0 + exemptionId.
 */

/** startsAt + N days / months (calendar months, e.g. 31 Jan + 1 month = 28/29 Feb). */
export function exemptionEnd(start: Date, kind: ExemptionLimit, value: number): Date | null {
  if (kind === 'DAYS') return new Date(start.getTime() + value * 86_400_000);
  if (kind === 'MONTHS') {
    const d = new Date(start);
    const day = d.getUTCDate();
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() + value);
    const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
    d.setUTCDate(Math.min(day, last));
    return d;
  }
  return null;
}

const QUEUE_SELECT = {
  id: true,
  offerId: true,
  source: true,
  limitKind: true,
  limitValue: true,
  startsAt: true,
  endsAt: true,
  note: true,
  revokedAt: true,
  createdAt: true,
  _count: { select: { items: { where: { status: { not: 'CANCELLED' } } } } },
} as const;

type QueueRow = Prisma.ExpertExemptionGetPayload<{ select: typeof QUEUE_SELECT }>;
export type ExemptionState = 'active' | 'queued' | 'ended' | 'revoked';

/**
 * Walks her exemptions in order and works out which one is current now. `activate`: give a waiting one its start
 * (only when booking — reads never write).
 */
async function walk(db: Db, expertId: string, now: Date, activate: boolean) {
  const rows = await db.expertExemption.findMany({ where: { expertId }, orderBy: { createdAt: 'asc' }, select: QUEUE_SELECT });
  const states = new Map<string, ExemptionState>();
  let current: QueueRow | null = null;
  /** End of the last time-based one that ran — the next one starts there (not later, not earlier). */
  let prevEnd: Date | null = null;
  /** Something is running or scheduled ahead → everything after it waits. */
  let blocked = false;

  for (const e of rows) {
    if (e.revokedAt) {
      states.set(e.id, 'revoked');
      continue;
    }
    if (current || blocked) {
      states.set(e.id, 'queued');
      continue;
    }
    if (e.limitKind === 'ORDERS') {
      if (e._count.items >= e.limitValue) {
        states.set(e.id, 'ended');
        prevEnd = null;
        continue;
      }
      if (!e.startsAt && activate) {
        await db.expertExemption.update({ where: { id: e.id }, data: { startsAt: now } });
        e.startsAt = now;
      }
      current = e;
      states.set(e.id, 'active');
      continue;
    }
    // DAYS / MONTHS
    if (!e.startsAt) {
      const start: Date = prevEnd && prevEnd < now ? prevEnd : now;
      const end: Date = exemptionEnd(start, e.limitKind, e.limitValue)!;
      if (activate) await db.expertExemption.update({ where: { id: e.id }, data: { startsAt: start, endsAt: end } });
      e.startsAt = start;
      e.endsAt = end;
    }
    const startsAt: Date = e.startsAt;
    if (startsAt > now) {
      // Scheduled to start later (right after one that was running when it was given).
      blocked = true;
      states.set(e.id, 'queued');
      continue;
    }
    if (e.endsAt! > now) {
      current = e;
      states.set(e.id, 'active');
      continue;
    }
    states.set(e.id, 'ended');
    prevEnd = e.endsAt;
  }
  return { rows, states, current };
}

/**
 * The exemption covering a service she is booked for NOW (inside the booking transaction, under her calendar lock —
 * so an "N orders" one can't be over-used by parallel bookings). Null = she pays the platform commission.
 */
export async function currentExemption(db: Db, expertId: string, now = new Date()) {
  const { current } = await walk(db, expertId, now, true);
  return current ? { id: current.id } : null;
}

/** Her exemptions with their state and what's left — for her app and the admin. */
export async function describeExemptions(db: Db, expertId: string, now = new Date()) {
  const { rows, states } = await walk(db, expertId, now, false);
  return rows
    .map((e) => ({
      id: e.id,
      offerId: e.offerId,
      source: e.source,
      limitKind: e.limitKind,
      limitValue: e.limitValue,
      state: states.get(e.id) ?? 'ended',
      startsAt: e.startsAt,
      endsAt: e.endsAt,
      /** ORDERS: services already covered (cancelled ones excluded). */
      used: e.limitKind === 'ORDERS' ? Math.min(e._count.items, e.limitValue) : null,
      remaining: e.limitKind === 'ORDERS' ? Math.max(0, e.limitValue - e._count.items) : null,
      note: e.note,
      revokedAt: e.revokedAt,
      createdAt: e.createdAt,
    }))
    .reverse(); // newest first
}

/**
 * Gives her an exemption. It starts now when nothing else is running, right after the running / waiting time-based
 * ones, or (behind an "N orders" one, whose end isn't known yet) when that one is used up.
 */
export async function grantExemption(
  db: Db,
  g: { expertId: string; source: ExemptionSource; limitKind: ExemptionLimit; limitValue: number; offerId?: string | null; note?: string | null; grantedById?: string | null },
  now = new Date(),
) {
  const { rows, states } = await walk(db, g.expertId, now, false);
  const ahead = rows.filter((e) => ['active', 'queued'].includes(states.get(e.id) ?? ''));
  let startsAt: Date | null = now;
  if (ahead.length) {
    // Behind an "N orders" one (or one waiting for its start) the start isn't known yet → set when it begins.
    startsAt = ahead.every((e) => e.limitKind !== 'ORDERS' && e.endsAt) ? new Date(Math.max(...ahead.map((e) => e.endsAt!.getTime()))) : null;
  }
  return db.expertExemption.create({
    data: {
      expertId: g.expertId,
      offerId: g.offerId ?? null,
      source: g.source,
      limitKind: g.limitKind,
      limitValue: g.limitValue,
      startsAt,
      endsAt: startsAt ? exemptionEnd(startsAt, g.limitKind, g.limitValue) : null,
      note: g.note ?? null,
      grantedById: g.grantedById ?? null,
    },
    select: { id: true },
  });
}

/** Offers given automatically to a newly approved expert (in the order they were created). */
export async function grantNewExpertOffers(db: Db, expertId: string, adminId: string | null) {
  const offers = await db.commissionExemptionOffer.findMany({ where: { active: true, forNewExperts: true }, orderBy: { createdAt: 'asc' } });
  for (const o of offers) {
    // Approved twice (re-applied after leaving)? One new-account grant per offer.
    if (await db.expertExemption.count({ where: { expertId, offerId: o.id, source: 'NEW_ACCOUNT' } })) continue;
    await grantExemption(db, { expertId, source: 'NEW_ACCOUNT', limitKind: o.limitKind, limitValue: o.limitValue, offerId: o.id, grantedById: adminId });
  }
}

/** Her share of what the customer paid online for one service, minus its commission (negative = she owes it). */
export function serviceNet(b: { depositBaseHalalas: number; subtotalHalalas: number; commissionPct: number }, item: { priceHalalas: number; commissionPct: number | null }) {
  const onlineShare = b.subtotalHalalas > 0 ? Math.floor((b.depositBaseHalalas * item.priceHalalas) / b.subtotalHalalas) : 0;
  const pct = item.commissionPct ?? b.commissionPct;
  const commission = Math.floor((item.priceHalalas * pct) / 100);
  return { onlineShare, commissionPct: pct, commission, net: onlineShare - commission };
}
