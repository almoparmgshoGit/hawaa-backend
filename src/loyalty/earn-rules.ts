import type { EarnRule } from '../generated/prisma/client.js';
import type { EarnTrigger } from '../generated/prisma/enums.js';
import { type Conditions, conditionsSchema, PERIOD_AR } from './conditions.js';

/** What happened, as seen by the rules engine. `ref` makes each (rule, event) pair pay at most once. */
export type EarnEvent = {
  trigger: EarnTrigger;
  userId: string;
  /** Event id: user id (SIGNUP, PROFILE_COMPLETED, FIRST_BOOKING, BOOKING_MILESTONE) or booking item id. */
  ref: string;
  bookingId?: string;
  /** Booking triggers: what she paid for this service, after coupon and points. */
  amountHalalas?: number;
  categoryId?: string;
  cityId?: string;
  expertId?: string;
  /** Appointment time of the service (weekday condition). */
  serviceAt?: Date;
  /** BOOKING_MILESTONE: delivered services so far, this one included. */
  completedCount?: number;
  usedCoupon?: boolean;
  usedPoints?: boolean;
  /** REVIEW */
  rating?: number;
  textLength?: number;
};

/** Triggers whose events concern one service (category / city / amount filters apply). */
export const SERVICE_TRIGGERS: EarnTrigger[] = ['BOOKING_COMPLETED', 'FIRST_BOOKING', 'BOOKING_MILESTONE', 'REVIEW', 'BOOKING_COUNT_PERIOD'];
/** Triggers that pay once per customer per rule (event ref = user id). */
export const ONCE_PER_CUSTOMER: EarnTrigger[] = ['SIGNUP', 'PROFILE_COMPLETED', 'FIRST_BOOKING', 'BOOKING_MILESTONE'];

/** Stored JSON → typed conditions (invalid / legacy shapes count as "no conditions" rather than crashing awards). */
export function conditionsOf(rule: Pick<EarnRule, 'conditions'>): Conditions {
  const r = conditionsSchema.safeParse(rule.conditions ?? {});
  return r.success ? r.data : {};
}

const riyadhWeekday = (d: Date) => new Date(d.getTime() + 3 * 3_600_000).getUTCDay();

/**
 * The event-only part of the conditions (no DB): category / city / expert / amount / weekday / coupon / points / review.
 * Customer-history and budget conditions are checked by LoyaltyService (they need queries).
 */
export function matchesEventConditions(rule: EarnRule, c: Conditions, e: EarnEvent) {
  // Legacy single-value filters are conditions too.
  if (rule.categoryId && rule.categoryId !== e.categoryId) return false;
  if (rule.cityId && rule.cityId !== e.cityId) return false;
  if (rule.minAmountHalalas && (e.amountHalalas ?? 0) < rule.minAmountHalalas) return false;
  if (c.categories && (!e.categoryId || !c.categories.includes(e.categoryId))) return false;
  if (c.cities && (!e.cityId || !c.cities.includes(e.cityId))) return false;
  if (c.experts && (!e.expertId || !c.experts.includes(e.expertId))) return false;
  if (c.minAmountHalalas && (e.amountHalalas ?? 0) < c.minAmountHalalas) return false;
  if (c.maxAmountHalalas && (e.amountHalalas ?? Infinity) > c.maxAmountHalalas) return false;
  if (c.weekdays && (!e.serviceAt || !c.weekdays.includes(riyadhWeekday(e.serviceAt)))) return false;
  if (c.noCoupon && e.usedCoupon) return false;
  if (c.noPointsRedeemed && e.usedPoints) return false;
  if (c.reviewMinRating && (e.rating ?? 0) < c.reviewMinRating) return false;
  if (c.reviewMinTextLength && (e.textLength ?? 0) < c.reviewMinTextLength) return false;
  return true;
}

/** Points a rule gives for an event, or 0 when it doesn't apply (event-level checks only). Pure — unit-testable. */
export function pointsForRule(rule: EarnRule, e: EarnEvent, now = new Date()): number {
  if (!rule.enabled || rule.deletedAt || rule.trigger !== e.trigger) return 0;
  if ((rule.startsAt && rule.startsAt > now) || (rule.endsAt && rule.endsAt <= now)) return 0;
  if (!matchesEventConditions(rule, conditionsOf(rule), e)) return 0;
  if (rule.trigger === 'BOOKING_MILESTONE' && (e.completedCount ?? 0) < (rule.milestone ?? Infinity)) return 0;
  // Her very first delivered service only (a rule added later doesn't pay customers who already had one).
  if (rule.trigger === 'FIRST_BOOKING' && e.completedCount !== 1) return 0;
  if (rule.mode === 'PER_AMOUNT') {
    if (!rule.perRiyals || e.amountHalalas === undefined) return 0;
    return Math.floor(e.amountHalalas / (rule.perRiyals * 100)) * rule.points;
  }
  return rule.points;
}

export const triggerLabel: Record<EarnTrigger, string> = {
  SIGNUP: 'إنشاء حساب',
  PROFILE_COMPLETED: 'إكمال الملف الشخصي',
  BOOKING_COMPLETED: 'كل خدمة مكتملة',
  FIRST_BOOKING: 'أول خدمة مكتملة',
  BOOKING_MILESTONE: 'عدد خدمات مكتملة',
  REVIEW: 'تقييم الخبيرة',
  BOOKING_COUNT_PERIOD: 'عدد حجوزات خلال فترة',
  REFERRAL_APP: 'ترشيح التطبيق لصديقة',
  REFERRAL_EXPERT: 'ترشيح خبيرة لصديقة',
};

const UNIT_AR: Record<string, string> = { WEEK: 'الأسبوع', MONTH: 'الشهر', YEAR: 'السنة' };
const DAYS_AR = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];

/** Plain Arabic sentence for the customer ("نقطة لكل 10 ريال من خدمات المكياج المكتملة"). */
export function describeRule(rule: EarnRule, names: { category?: string; city?: string } = {}) {
  const pts = (n: number) => (n === 1 ? 'نقطة' : `${n} نقطة`);
  const scope = [names.category ? `خدمات ${names.category}` : null, names.city ? `في ${names.city}` : null].filter(Boolean).join(' ');
  const min = rule.minAmountHalalas ? ` (من ${rule.minAmountHalalas / 100} ريال)` : '';
  const base = (() => {
    switch (rule.trigger) {
      case 'SIGNUP':
        return `${pts(rule.points)} عند إنشاء الحساب`;
      case 'PROFILE_COMPLETED':
        return `${pts(rule.points)} عند إكمال ملفك الشخصي`;
      case 'BOOKING_COMPLETED':
        return rule.mode === 'PER_AMOUNT'
          ? `${pts(rule.points)} لكل ${rule.perRiyals} ريال من ${scope || 'خدماتك'} المكتملة${min}`
          : `${pts(rule.points)} عن كل خدمة مكتملة${scope ? ` من ${scope}` : ''}${min}`;
      case 'FIRST_BOOKING':
        return `${pts(rule.points)} عند أول خدمة مكتملة${scope ? ` من ${scope}` : ''}${min}`;
      case 'BOOKING_MILESTONE':
        return `${pts(rule.points)} عند إكمال ${rule.milestone} خدمات${scope ? ` من ${scope}` : ''}`;
      case 'REVIEW':
        return `${pts(rule.points)} عند تقييم الخبيرة بعد الخدمة${scope ? ` (${scope})` : ''}`;
      case 'BOOKING_COUNT_PERIOD':
        return `${pts(rule.points)} عند إكمال ${rule.periodCount} خدمات خلال ${UNIT_AR[rule.periodUnit ?? ''] ?? 'الفترة'}${scope ? ` من ${scope}` : ''}`;
      case 'REFERRAL_APP':
        return `${pts(rule.points)} لكِ${rule.refereePoints ? ` و${pts(rule.refereePoints)} لصديقتك` : ''} عند دعوتها لحواء بكودك`;
      case 'REFERRAL_EXPERT':
        return `${pts(rule.points)} لكِ${rule.refereePoints ? ` و${pts(rule.refereePoints)} لصديقتك` : ''} عندما تحجز خبيرة رشّحتِها لها`;
    }
  })();
  // Customer-facing summary of the main conditions.
  const c = conditionsOf(rule);
  const extra = [
    c.weekdays ? `أيام ${c.weekdays.map((d) => DAYS_AR[d]).join(' و')}` : null,
    c.minAmountHalalas ? `من ${c.minAmountHalalas / 100} ريال` : null,
    c.newCustomerDays ? 'للعميلات الجدد' : null,
    c.noCoupon ? 'بدون كوبون' : null,
    c.reviewMinTextLength ? 'مع تعليق مكتوب' : null,
    c.referralQualifyOn === 'FIRST_SERVICE' ? 'بعد أول خدمة لصديقتك' : null,
    c.perCustomerLimit ? `حتى ${c.perCustomerLimit.count} مرات ${PERIOD_AR[c.perCustomerLimit.period]}` : null,
  ].filter(Boolean);
  return extra.length ? `${base} — ${extra.join('، ')}` : base;
}
