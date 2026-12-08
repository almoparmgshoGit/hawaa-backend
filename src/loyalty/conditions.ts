import { z } from 'zod';

import { slug, uuid } from '../common/schemas.js';
import type { EarnTrigger } from '../generated/prisma/enums.js';

/**
 * مكتبة الشروط — conditions the admin can attach to any earning method (EarnRule.conditions). All present ones must hold.
 * The catalogue (CONDITION_LIBRARY) is served to the dashboard so it can render the right inputs per method.
 */
const int = (min: number, max: number) => z.number().int().min(min).max(max);
const period = z.enum(['DAY', 'WEEK', 'MONTH', 'YEAR', 'EVER']);

export const conditionsSchema = z.strictObject({
  /** Only services in these categories / cities / with these experts. */
  categories: z.array(slug).min(1).max(30).optional(),
  cities: z.array(slug).min(1).max(30).optional(),
  experts: z.array(uuid).min(1).max(50).optional(),
  /** What she paid for the service (after discounts), in halalas. */
  minAmountHalalas: int(100, 100_000_000).optional(),
  maxAmountHalalas: int(100, 100_000_000).optional(),
  /** Service day (Riyadh), 0 = Sunday … 6 = Saturday. */
  weekdays: z.array(int(0, 6)).min(1).max(7).optional(),
  /** Customers whose account is at most N days old. */
  newCustomerDays: int(1, 365).optional(),
  /** Customers with at least N delivered services before this event. */
  minPastServices: int(1, 1000).optional(),
  /** At most N grants of this method per customer per period. */
  perCustomerLimit: z.strictObject({ count: int(1, 1000), period }).optional(),
  /** At most N grants of this method in total (e.g. "first 100 customers"). */
  maxGrants: int(1, 1_000_000).optional(),
  /** Total points this method may give (budget). */
  pointsBudget: int(1, 1_000_000_000).optional(),
  /** Bookings without a coupon / without points spent. */
  noCoupon: z.boolean().optional(),
  noPointsRedeemed: z.boolean().optional(),
  /** REVIEW: minimum stars, and a written review of at least N characters. */
  reviewMinRating: int(1, 5).optional(),
  reviewMinTextLength: int(1, 500).optional(),
  /** REFERRAL_APP: qualify when the friend signs up with the code, or when her first service is delivered. */
  referralQualifyOn: z.enum(['SIGNUP', 'FIRST_SERVICE']).optional(),
  /** REFERRAL_*: the friend's qualifying service must happen within N days of the invitation. */
  referralWithinDays: int(1, 365).optional(),
  /** REFERRAL_*: at most N rewarded friends per inviter per period. */
  referralsPerReferrer: z.strictObject({ count: int(1, 1000), period }).optional(),
});
export type Conditions = z.infer<typeof conditionsSchema>;
export type Period = z.infer<typeof period>;

const SERVICE: EarnTrigger[] = ['BOOKING_COMPLETED', 'FIRST_BOOKING', 'BOOKING_MILESTONE', 'BOOKING_COUNT_PERIOD', 'REVIEW', 'REFERRAL_APP', 'REFERRAL_EXPERT'];
const BOOKING: EarnTrigger[] = ['BOOKING_COMPLETED', 'FIRST_BOOKING', 'BOOKING_MILESTONE', 'REFERRAL_APP', 'REFERRAL_EXPERT'];
const ALL: EarnTrigger[] = ['SIGNUP', 'PROFILE_COMPLETED', ...SERVICE];
const REFERRAL: EarnTrigger[] = ['REFERRAL_APP', 'REFERRAL_EXPERT'];

/** The library as the dashboard renders it: key, Arabic label/help, input type and the methods it applies to. */
export const CONDITION_LIBRARY: { key: keyof Conditions; label: string; help: string; input: string; triggers: EarnTrigger[] }[] = [
  { key: 'categories', label: 'أقسام محددة', help: 'تُحتسب فقط خدمات هذه الأقسام', input: 'categories', triggers: SERVICE },
  { key: 'cities', label: 'مدن محددة', help: 'تُحتسب فقط الخدمات في هذه المدن', input: 'cities', triggers: SERVICE },
  { key: 'experts', label: 'خبيرات محددات', help: 'تُحتسب فقط خدمات هؤلاء الخبيرات', input: 'experts', triggers: SERVICE },
  { key: 'minAmountHalalas', label: 'حد أدنى للمبلغ', help: 'ما دفعته العميلة للخدمة بعد الخصم', input: 'money', triggers: BOOKING },
  { key: 'maxAmountHalalas', label: 'حد أعلى للمبلغ', help: 'لا تُمنح النقاط للخدمات الأعلى من هذا المبلغ', input: 'money', triggers: BOOKING },
  { key: 'weekdays', label: 'أيام محددة', help: 'يوم الخدمة — مثلاً لتنشيط أيام منتصف الأسبوع', input: 'weekdays', triggers: SERVICE },
  { key: 'newCustomerDays', label: 'للعميلات الجدد فقط', help: 'عمر الحساب لا يتجاوز عدد الأيام', input: 'days', triggers: ALL },
  { key: 'minPastServices', label: 'للعميلات الدائمات', help: 'لديها هذا العدد على الأقل من الخدمات المكتملة سابقاً', input: 'count', triggers: ALL },
  { key: 'perCustomerLimit', label: 'حد لكل عميلة', help: 'أقصى عدد مرات تُمنح فيه للعميلة خلال الفترة', input: 'countPeriod', triggers: ALL },
  { key: 'maxGrants', label: 'عدد محدود من المستفيدات', help: 'تتوقف الطريقة بعد هذا العدد من المنح (مثلاً أول 100)', input: 'count', triggers: ALL },
  { key: 'pointsBudget', label: 'ميزانية نقاط', help: 'تتوقف الطريقة عند بلوغ إجمالي النقاط الممنوحة', input: 'points', triggers: ALL },
  { key: 'noCoupon', label: 'بدون كوبون', help: 'لا تُمنح إن استُخدم كوبون في الحجز', input: 'flag', triggers: BOOKING },
  { key: 'noPointsRedeemed', label: 'بدون استخدام نقاط', help: 'لا تُمنح إن دُفع جزء من الحجز بالنقاط', input: 'flag', triggers: BOOKING },
  { key: 'reviewMinRating', label: 'حد أدنى للتقييم', help: 'عدد النجوم', input: 'stars', triggers: ['REVIEW'] },
  { key: 'reviewMinTextLength', label: 'تقييم مكتوب', help: 'أقل عدد أحرف للتعليق', input: 'count', triggers: ['REVIEW'] },
  { key: 'referralQualifyOn', label: 'متى تُحتسب الدعوة', help: 'عند تسجيل الصديقة بالكود، أو عند اكتمال أول خدمة لها', input: 'qualifyOn', triggers: ['REFERRAL_APP'] },
  { key: 'referralWithinDays', label: 'مهلة الصديقة', help: 'يجب أن تكتمل خدمة الصديقة خلال هذه الأيام من الدعوة', input: 'days', triggers: REFERRAL },
  { key: 'referralsPerReferrer', label: 'حد الدعوات', help: 'أقصى عدد صديقات تُكافأ عليهن الداعية خلال الفترة', input: 'countPeriod', triggers: REFERRAL },
];

/** Which conditions a method may use (the API refuses the others). */
export function allowedConditions(trigger: EarnTrigger) {
  return new Set(CONDITION_LIBRARY.filter((c) => c.triggers.includes(trigger)).map((c) => c.key));
}

/** Start of the current period (Riyadh calendar) as a UTC instant; null for EVER. */
export function periodStart(p: Period | 'WEEK' | 'MONTH' | 'YEAR', now = new Date()): Date | null {
  if (p === 'EVER') return null;
  const r = new Date(now.getTime() + 3 * 3_600_000); // Riyadh wall clock (UTC+3, no DST)
  const y = r.getUTCFullYear();
  const m = r.getUTCMonth();
  const d = r.getUTCDate();
  let start: number;
  if (p === 'DAY') start = Date.UTC(y, m, d);
  else if (p === 'WEEK') start = Date.UTC(y, m, d - r.getUTCDay()); // weeks start on Sunday
  else if (p === 'MONTH') start = Date.UTC(y, m, 1);
  else start = Date.UTC(y, 0, 1);
  return new Date(start - 3 * 3_600_000);
}

/** Period key for once-per-period methods: "WEEK:2026-11-15", "MONTH:2026-11", "YEAR:2026". */
export function periodKey(unit: 'WEEK' | 'MONTH' | 'YEAR', now = new Date()) {
  const start = new Date(periodStart(unit, now)!.getTime() + 3 * 3_600_000).toISOString();
  return unit === 'WEEK' ? `WEEK:${start.slice(0, 10)}` : unit === 'MONTH' ? `MONTH:${start.slice(0, 7)}` : `YEAR:${start.slice(0, 4)}`;
}

export const PERIOD_AR: Record<Period, string> = { DAY: 'يومياً', WEEK: 'أسبوعياً', MONTH: 'شهرياً', YEAR: 'سنوياً', EVER: 'طوال الوقت' };
