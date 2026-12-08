import { z } from 'zod';

import { dateKey, slug, uuid } from '../common/schemas.js';
import { sar, utcToRiyadh } from '../common/time.js';
import type { ExpertsService } from '../experts/experts.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { SettingsService } from '../settings/settings.service.js';
import { type ToolDef, ToolInputError } from './providers.js';

/** An expert card the app shows under the reply (same fields as GET /experts items + the category to open her in). */
export type ExpertCard = {
  id: string;
  displayName: string;
  avatarFileId: string | null;
  rating: number | null;
  ratingCount: number;
  completedCount: number;
  startingPriceHalalas: number | null;
  categoryId: string;
};

/** Cards per reply. */
const MAX_CARDS = 3;
/** Experts per search the model reads. */
const SEARCH_SIZE = 8;
/** Days ahead the assistant looks for free times. */
const LOOKAHEAD_DAYS = 14;

/**
 * The tools the model may call. They only READ public data (the same as the app's public screens) for HER city;
 * nothing here books, pays or sees other customers. `show_experts` only accepts experts a search in this same
 * message returned, so the app never gets a card the model made up.
 */
export const TOOL_DEFS: ToolDef[] = [
  {
    name: 'get_app_info',
    description:
      'إعدادات المنصة الحالية التي تهم العميلة: العربون، سياسة الإلغاء والاسترداد، طرق الدفع، أقصى مدة للحجز مقدماً، أقل مدة قبل الموعد، المرافقات، نقاط الولاء وطرق كسبها، المدن المتاحة، ساعات وواتساب الدعم.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'get_policy',
    description: 'النص المنشور لسياسة: CANCELLATION (الإلغاء والاسترداد) أو TERMS (الشروط والأحكام) أو PRIVACY (الخصوصية).',
    parameters: {
      type: 'object',
      properties: { kind: { type: 'string', enum: ['CANCELLATION', 'TERMS', 'PRIVACY'] } },
      required: ['kind'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_my_account',
    description: 'بيانات العميلة نفسها فقط: رصيد المحفظة، نقاط الولاء، وآخر حجوزاتها (الرقم، الحالة، الخدمات، الخبيرة، الموعد، المبالغ).',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'list_categories',
    description: 'الأقسام المتاحة في المنصة (مكياج، شعر، …) مع تصنيفاتها وأسماء خدماتها. استخدميها لمعرفة categoryId قبل البحث.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'search_experts',
    description: 'يبحث عن الخبيرات المتاحات في مدينة العميلة لقسم معيّن، مرتبات من الأعلى تقييماً. الأسعار بالريال.',
    parameters: {
      type: 'object',
      properties: {
        categoryId: { type: 'string', description: 'id القسم من list_categories' },
        typeId: { type: 'string', description: 'اختياري: id التصنيف داخل القسم' },
      },
      required: ['categoryId'],
      additionalProperties: false,
    },
  },
  {
    name: 'find_best_times',
    description:
      'يقترح أفضل المواعيد المتاحة لخدمة عند عدة خبيرات في مدينتها حسب متطلباتها: الفترة، الأيام، وقت اليوم، عدد المرافقات، الميزانية. يرجع خيارات مرتبة (الأقرب ثم الأعلى تقييماً) مع السعر والمدة.',
    parameters: {
      type: 'object',
      properties: {
        categoryId: { type: 'string', description: 'id القسم' },
        serviceQuery: { type: 'string', description: 'اختياري: اسم الخدمة أو جزء منه (مثل: سهرة، صبغة، جل)' },
        typeId: { type: 'string', description: 'اختياري: id التصنيف داخل القسم' },
        fromDate: { type: 'string', description: 'YYYY-MM-DD، الافتراضي اليوم' },
        toDate: { type: 'string', description: 'YYYY-MM-DD، الافتراضي بعد 7 أيام (حد أقصى 14 يوماً من fromDate)' },
        weekdays: { type: 'array', items: { type: 'integer', minimum: 0, maximum: 6 }, description: 'اختياري: أيام الأسبوع المقبولة (0 الأحد … 6 السبت)' },
        timeOfDay: { type: 'string', enum: ['morning', 'afternoon', 'evening', 'any'], description: 'صباح 6-12، عصر 12-17، مساء 17-24' },
        earliestTime: { type: 'string', description: 'اختياري HH:MM: لا يبدأ قبل' },
        latestTime: { type: 'string', description: 'اختياري HH:MM: لا يبدأ بعد' },
        companions: { type: 'integer', minimum: 0, maximum: 10 },
        maxPriceSAR: { type: 'number', description: 'اختياري: ميزانيتها الكلية (لها ولمرافقاتها)' },
        expertIds: { type: 'array', items: { type: 'string' }, maxItems: 6, description: 'اختياري: البحث عند هؤلاء الخبيرات فقط' },
      },
      required: ['categoryId'],
      additionalProperties: false,
    },
  },
  {
    name: 'compare_experts',
    description: 'مقارنة بين 2 إلى 4 خبيرات في قسم: التقييم وعدد التقييمات، الخدمات المكتملة، الخبرة، صور الأعمال، الخدمات بأسعارها ومددها، أقرب موعد متاح، وآخر تعليقين.',
    parameters: {
      type: 'object',
      properties: {
        expertIds: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 4 },
        categoryId: { type: 'string' },
      },
      required: ['expertIds', 'categoryId'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_expert_reviews',
    description: 'تعليقات العميلات المنشورة على خبيرة (التقييم، النص، الخدمة، التاريخ)، 10 في الصفحة.',
    parameters: {
      type: 'object',
      properties: { expertId: { type: 'string' }, page: { type: 'integer', minimum: 1, maximum: 20 } },
      required: ['expertId'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_expert_services',
    description:
      'كل ما يظهر للعميلة في ملف الخبيرة: النبذة، الخبرة، التقييم وتوزيعه على النجوم، عدد الخدمات المكتملة، عدد صور أعمالها، خدماتها (serviceId، المدة، السعر بالريال، الخيارات، عدد الصور)، وآخر 5 تعليقات.',
    parameters: {
      type: 'object',
      properties: {
        expertId: { type: 'string' },
        categoryId: { type: 'string', description: 'اختياري: لعرض خدمات هذا القسم فقط' },
      },
      required: ['expertId'],
      additionalProperties: false,
    },
  },
  {
    name: 'find_available_times',
    description:
      'المواعيد المتاحة لخدمة عند خبيرة، مع اسم الخدمة وسعرها ومدتها. serviceId من نتيجة أداة سابقة فقط (لا تخترعيه)؛ إن لم تعرفيه اتركيه، وإذا عندها أكثر من خدمة ترجع لك قائمة خدماتها لتختاري. بدون date: أقرب الأيام المتاحة خلال أسبوعين مع أوقات أول يومين. مع date (YYYY-MM-DD): أوقات ذلك اليوم. companions = عدد المرافقات (غير العميلة).',
    parameters: {
      type: 'object',
      properties: {
        expertId: { type: 'string' },
        serviceId: { type: 'string', description: 'اختياري' },
        categoryId: { type: 'string', description: 'اختياري: القسم لتحديد الخدمة' },
        date: { type: 'string', description: 'YYYY-MM-DD' },
        companions: { type: 'integer', minimum: 0, maximum: 10 },
      },
      required: ['expertId'],
      additionalProperties: false,
    },
  },
  {
    name: 'prepare_booking',
    description:
      'يجهّز لها زر «أضيفي للسلة» لموعد محدد بعد ما تأكدتِ معها من كل التفاصيل (الخبيرة، الخدمة والخيار، اليوم، الوقت، عدد المرافقات). يتأكد إن الوقت متاح فعلاً. لا يحجز ولا يدفع: هي تضغط الزر وتكمل العنوان والدفع بنفسها. لا تستدعيها بتفاصيل خمّنتِها.',
    parameters: {
      type: 'object',
      properties: {
        expertId: { type: 'string' },
        serviceId: { type: 'string', description: 'من نتيجة أداة سابقة' },
        optionId: { type: 'string', description: 'إذا للخدمة خيارات: optionId الخيار اللي اختارته' },
        date: { type: 'string', description: 'YYYY-MM-DD' },
        slot: { type: 'string', description: 'HH:MM من الأوقات المتاحة' },
        companions: { type: 'integer', minimum: 0, maximum: 10 },
      },
      required: ['expertId', 'serviceId', 'date', 'slot'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_booking',
    description:
      'تفاصيل حجز من حجوزاتها: الحالة، الخدمات والخبيرة والموعد، هل الخبيرة في الطريق ووقت الوصول المتوقع، المدفوع أونلاين والمتبقي عند الزيارة، العنوان. بدون number: أقرب حجز قادم لها.',
    parameters: {
      type: 'object',
      properties: { number: { type: 'integer', description: 'رقم الحجز بدون HW- (مثلاً 35)' } },
      additionalProperties: false,
    },
  },
  {
    name: 'get_loyalty',
    description: 'نقاط الولاء: رصيدها، كم تساوي بالريال، أقل عدد للاستخدام، أقصى نسبة خصم من الحجز، والنقاط اللي قرّبت تنتهي ومتى.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'get_offers',
    description: 'العروض الفعالة حالياً في مدينتها (كما تظهر في الرئيسية): العنوان والوصف والشارة.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'check_coupon',
    description: 'يتحقق من كود خصم ذكرته: هل يصلح لها الآن، وكم يخصم وشروطه. الخصم يُطبَّق على العربون في ملخص الحجز.',
    parameters: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'], additionalProperties: false },
  },
  {
    name: 'contact_support',
    description: 'يظهر لها زر يفتح واتساب الدعم ومعه ملخص مشكلتها جاهز. استخدميها لما المشكلة تحتاج فريق الدعم.',
    parameters: {
      type: 'object',
      properties: {
        summary: { type: 'string', description: 'ملخص المشكلة في جملتين بلسانها (مثلاً: «حجزي HW-35 انلغى وما وصلني المبلغ»)' },
      },
      required: ['summary'],
      additionalProperties: false,
    },
  },
  {
    name: 'show_experts',
    description: `يعرض للعميلة بطاقات خبيرات (حد أقصى ${MAX_CARDS}) تحت ردك لتفتح ملفها وتحجز. استخدميها كلما رشّحتِ خبيرات. فقط خبيرات ظهرن في نتائج search_experts أو find_best_times أو compare_experts أو get_expert_services.`,
    parameters: {
      type: 'object',
      properties: { expertIds: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: MAX_CARDS } },
      required: ['expertIds'],
      additionalProperties: false,
    },
  },
];

const policyInput = z.object({ kind: z.enum(['CANCELLATION', 'TERMS', 'PRIVACY']) });
/** Policy text the model reads — long documents are cut. */
const MAX_POLICY_CHARS = 8000;
const BOOKING_STATUS: Record<string, string> = {
  PENDING_PAYMENT: 'بانتظار الدفع',
  UPCOMING: 'قادم',
  IN_PROGRESS: 'جارٍ',
  COMPLETED: 'مكتمل',
  CANCELLED: 'ملغى',
};
const ITEM_STATUS: Record<string, string> = { ACTIVE: 'نشطة', COMPLETED: 'مكتملة', CANCELLED: 'ملغاة' };
const TRIGGER: Record<string, string> = {
  SIGNUP: 'إنشاء الحساب',
  PROFILE_COMPLETED: 'إكمال الملف الشخصي',
  BOOKING_COMPLETED: 'كل خدمة مكتملة',
  FIRST_BOOKING: 'أول خدمة مكتملة',
  BOOKING_MILESTONE: 'الوصول لعدد معيّن من الخدمات',
  REVIEW: 'تقييم خدمة مكتملة',
  BOOKING_COUNT_PERIOD: 'عدد خدمات خلال فترة',
  REFERRAL_APP: 'دعوة صديقة للتطبيق',
  REFERRAL_EXPERT: 'ترشيح خبيرة لصديقة',
};
const riyadhTime = (d: Date) => {
  const r = utcToRiyadh(d);
  return `${r.date} ${r.slot}`;
};

const searchInput = z.object({ categoryId: slug, typeId: uuid.optional() });
const expertInput = z.object({ expertId: uuid, categoryId: slug.optional() });
const timesInput = z.object({ expertId: uuid, serviceId: z.string().max(80).optional(), categoryId: slug.optional(), date: dateKey.optional(), companions: z.number().int().min(0).max(10).optional() });
const showInput = z.object({ expertIds: z.array(uuid).min(1).max(MAX_CARDS) });
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'expected HH:MM');
const bestInput = z.object({
  categoryId: slug,
  serviceQuery: z.string().trim().max(60).optional(),
  typeId: uuid.optional(),
  fromDate: dateKey.optional(),
  toDate: dateKey.optional(),
  weekdays: z.array(z.number().int().min(0).max(6)).max(7).optional(),
  timeOfDay: z.enum(['morning', 'afternoon', 'evening', 'any']).optional(),
  earliestTime: hhmm.optional(),
  latestTime: hhmm.optional(),
  companions: z.number().int().min(0).max(10).optional(),
  maxPriceSAR: z.number().positive().max(100_000).optional(),
  expertIds: z.array(uuid).max(6).optional(),
});
// One is allowed: «قارني بينهم» when the city has a single expert answers with her facts instead of failing.
const compareInput = z.object({ expertIds: z.array(uuid).min(1).max(4), categoryId: slug });
const reviewsInput = z.object({ expertId: uuid, page: z.number().int().min(1).max(20).optional() });
const prepareInput = z.object({
  expertId: uuid,
  serviceId: z.string().max(80),
  optionId: z.string().max(80).optional(),
  date: dateKey,
  slot: hhmm,
  companions: z.number().int().min(0).max(10).optional(),
});
const bookingInput = z.object({ number: z.number().int().positive().optional() });
const couponInput = z.object({ code: z.string().trim().min(2).max(40) });
const supportInput = z.object({ summary: z.string().trim().min(3).max(500) });

/** «أضيفي للسلة»: a time she chose and the tools verified — the app holds it when she taps (nothing is held here). */
export type BookingOffer = {
  expertId: string;
  expertName: string;
  avatarFileId: string | null;
  categoryId: string;
  serviceId: string;
  serviceName: string;
  optionId: string | null;
  optionLabel: string | null;
  date: string;
  slot: string;
  companions: number;
  totalPriceHalalas: number;
  priceFrom: boolean;
  totalMinutes: number;
};
/** Buttons under the reply. */
export type AssistantActions = { bookings: BookingOffer[]; support: { whatsapp: string; text: string } | null };
const MAX_OFFERS = 3;
const NOT_IN_PREVIEW = { error: 'هذه معاينة من لوحة التحكم: لا توجد عميلة مسجلة، فلا توجد حجوزات أو نقاط' };

export const WEEKDAYS = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];
const weekdayOf = (date: string) => WEEKDAYS[new Date(`${date}T00:00:00Z`).getUTCDay()];
const addDays = (date: string, n: number) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const WINDOWS = { morning: ['06:00', '11:59'], afternoon: ['12:00', '16:59'], evening: ['17:00', '23:59'], any: ['00:00', '23:59'] } as const;
/** Arabic text compare: alef forms, taa marbuta, alef maqsura, case. */
const norm = (t: string) => t.toLowerCase().replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').trim();
/** Experts examined per best-times search, and days with free times collected per expert. */
const BEST_EXPERTS = 8;
const BEST_DAYS_PER_EXPERT = 3;
const MAX_RANGE_DAYS = 14;

type Profile = Awaited<ReturnType<ExpertsService['profile']>>;
type ProfileService = Profile['services'][number];
const servicePriceH = (s: ProfileService) => (s.options.length ? Math.min(...s.options.map((o) => o.priceHalalas)) : (s.discountHalalas ?? s.priceHalalas));

/** What the profile screen shows about her, minus files. */
const expertFacts = (p: Profile) => ({
  expertId: p.id,
  name: p.displayName,
  bio: p.bio,
  experience: p.experience,
  rating: p.rating,
  reviewsCount: p.ratingCount,
  ratingBreakdown: { '5★': p.ratingBreakdown[0], '4★': p.ratingBreakdown[1], '3★': p.ratingBreakdown[2], '2★': p.ratingBreakdown[3], '1★': p.ratingBreakdown[4] },
  completedServices: p.completedCount,
  portfolioPhotos: p.portfolioCount,
  hasSocialLink: Boolean(p.socialUrl),
});
const serviceFacts = (s: ProfileService) => ({
  serviceId: s.id,
  categoryId: s.categoryId,
  name: s.name,
  durationMinutes: s.durationMinutes,
  priceSAR: sar(s.discountHalalas ?? s.priceHalalas),
  ...(s.discountHalalas !== null && { priceBeforeDiscountSAR: sar(s.priceHalalas) }),
  ...(s.priceFrom && { priceIsStartingFrom: true }),
  ...(s.options.length && { optionsTitle: s.optionsTitle, options: s.options.map((o) => ({ label: o.label, priceSAR: sar(o.priceHalalas) })) }),
  photos: s.photoFileIds.length,
});
/** With companions the price and the time are per person: totals for the whole visit. */
const forPersons = (s: ProfileService, companions: number) =>
  companions > 0
    ? {
        persons: 1 + companions,
        totalPriceSAR: sar(servicePriceH(s) * (1 + companions)),
        ...(s.priceFrom || s.options.length ? { totalIsStartingFrom: true } : {}),
        totalMinutes: s.durationMinutes * (1 + companions),
        note: 'السعر والمدة لكل شخص؛ المجموع لها ولمرافقاتها في totalPriceSAR و totalMinutes',
      }
    : {};
type Review = Awaited<ReturnType<ExpertsService['reviews']>>['items'][number];
const reviewFacts = (r: Review) => ({ stars: r.rating, text: r.text || null, service: r.service, by: r.author, date: utcToRiyadh(r.createdAt).date });

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const r = schema.safeParse(input ?? {});
  if (!r.success) throw new ToolInputError(`invalid input: ${r.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`);
  return r.data;
}

/** One customer message: tools bound to her city, collecting the cards to show. */
export function createToolbox(
  deps: { prisma: PrismaService; experts: ExpertsService; settings: SettingsService },
  cityId: string | null,
  /** Null in the dashboard preview: no customer → her own data isn't there. */
  userId: string | null,
  /** The tools the admin left on — anything else is refused even if the model asks for it. */
  enabled: Set<string>,
) {
  /** Experts this message's searches returned → allowed on cards. */
  const seen = new Map<string, ExpertCard>();
  const cards: ExpertCard[] = [];
  const actions: AssistantActions = { bookings: [], support: null };
  /** An expert the model read in this message → allowed on a card. */
  /** Experts whose data THIS message's tools read (not just preloaded): her card goes with the answer about her. */
  const touched = new Set<string>();
  const remember = (p: Profile, categoryId?: string, read = true) => {
    if (read) touched.add(p.id);
    if (seen.has(p.id)) return;
    const cat = categoryId ?? p.services[0]?.categoryId;
    if (!cat) return;
    const inCat = p.services.filter((s) => s.categoryId === cat);
    seen.set(p.id, {
      id: p.id,
      displayName: p.displayName,
      avatarFileId: p.avatarFileId,
      rating: p.rating,
      ratingCount: p.ratingCount,
      completedCount: p.completedCount,
      startingPriceHalalas: inCat.length ? Math.min(...inCat.map(servicePriceH)) : null,
      categoryId: cat,
    });
  };

  const handlers: Record<string, (input: unknown) => Promise<unknown>> = {
    get_app_info: async () => {
      const [s, cities, rules] = await Promise.all([
        deps.settings.get(),
        deps.prisma.city.findMany({ where: { enabled: true, region: { enabled: true } }, orderBy: { sortOrder: 'asc' }, select: { nameAr: true, status: true } }),
        deps.prisma.earnRule.findMany({
          where: { enabled: true, deletedAt: null, OR: [{ endsAt: null }, { endsAt: { gt: new Date() } }] },
          select: { name: true, trigger: true, mode: true, points: true, perRiyals: true, milestone: true, refereePoints: true },
          take: 20,
        }),
      ]);
      return {
        platformName: s.platformName,
        booking: {
          depositPercent: s.depositPct,
          payFullOnlineAllowed: true,
          minBookingSAR: sar(s.minBookingHalalas),
          maxAdvanceDays: s.maxAdvanceDays,
          minHoursBeforeAppointment: s.minLeadHours,
          maxCompanions: s.maxCompanions,
        },
        cancellation: {
          freeCancelHoursBefore: s.freeCancelHours,
          lateCancel: s.lateCancel === 'half-refund' ? 'استرداد نصف العربون' : 'لا يُسترد العربون',
          refundsGoTo: s.refundDefaultDestination === 'WALLET' ? 'المحفظة' : 'وسيلة الدفع الأصلية',
          expertCancels: s.expertCancel === 'full-refund-credit' ? `استرداد كامل + رصيد ${sar(s.expertCancelCreditHalalas)} ريال في المحفظة` : 'استرداد كامل',
        },
        paymentMethods: [s.paymentMadaEnabled && 'مدى', s.paymentApplePayEnabled && 'Apple Pay', s.paymentStcPayEnabled && 'STC Pay'].filter(Boolean),
        loyalty: s.loyaltyEnabled
          ? {
              redeem: `كل ${s.pointsRedeemPoints} نقطة = ${sar(s.pointsRedeemHalalas)} ريال`,
              minPointsToRedeem: s.pointsMinRedeem,
              maxPercentOfBooking: s.pointsMaxDiscountPct,
              validityMonths: s.pointsValidityMonths,
              waysToEarn: rules.map((r) => ({
                name: r.name,
                when: TRIGGER[r.trigger] ?? r.trigger,
                points: r.mode === 'PER_AMOUNT' && r.perRiyals ? `${r.points} نقطة لكل ${r.perRiyals} ريال` : `${r.points} نقطة`,
                ...(r.milestone && { afterServices: r.milestone }),
                ...(r.refereePoints && { friendGets: r.refereePoints }),
              })),
            }
          : 'نقاط الولاء متوقفة حالياً',
        cities: cities.map((c) => (c.status === 'LAUNCHING' ? `${c.nameAr} (قريباً)` : c.nameAr)),
        support: { hours: s.supportHours, whatsapp: s.supportWhatsapp ? 'متاح من «حسابي ← المساعدة والدعم»' : 'غير متاح حالياً' },
        acceptingExpertApplications: s.acceptExpertApplications,
      };
    },

    get_policy: async (input) => {
      const q = parse(policyInput, input);
      const doc = await deps.prisma.policyDocument.findFirst({ where: { kind: q.kind }, orderBy: { version: 'desc' }, select: { title: true, body: true, version: true } });
      if (!doc) return { error: 'لم تُنشر هذه السياسة بعد' };
      return { title: doc.title, version: doc.version, text: doc.body.slice(0, MAX_POLICY_CHARS), cut: doc.body.length > MAX_POLICY_CHARS };
    },

    get_my_account: async () => {
      if (!userId) return NOT_IN_PREVIEW;
      // Her own rows only: userId comes from her session, never from the model.
      const [user, bookings] = await Promise.all([
        deps.prisma.user.findUnique({ where: { id: userId }, select: { firstName: true, walletBalance: true, loyaltyPoints: true, city: { select: { nameAr: true } } } }),
        deps.prisma.booking.findMany({
          where: { customerId: userId },
          orderBy: { createdAt: 'desc' },
          take: 8,
          select: {
            number: true,
            status: true,
            createdAt: true,
            totalHalalas: true,
            depositHalalas: true,
            payFull: true,
            refundHalalas: true,
            cancelReason: true,
            items: {
              orderBy: { startsAt: 'asc' },
              select: { serviceName: true, optionLabel: true, status: true, startsAt: true, companions: true, priceHalalas: true, expert: { select: { displayName: true } } },
            },
          },
        }),
      ]);
      return {
        name: user?.firstName ?? null,
        city: user?.city?.nameAr ?? null,
        walletSAR: sar(user?.walletBalance ?? 0),
        loyaltyPoints: user?.loyaltyPoints ?? 0,
        bookings: bookings.map((b) => ({
          number: `HW-${b.number}`,
          status: BOOKING_STATUS[b.status] ?? b.status,
          totalSAR: sar(b.totalHalalas),
          paidOnlineSAR: sar(b.depositHalalas),
          payment: b.payFull ? 'دُفع كاملاً أونلاين' : 'عربون أونلاين والباقي للخبيرة عند الزيارة',
          ...(b.refundHalalas > 0 && { refundedSAR: sar(b.refundHalalas) }),
          ...(b.cancelReason && { cancelReason: b.cancelReason }),
          services: b.items.map((i) => ({
            service: i.optionLabel ? `${i.serviceName} (${i.optionLabel})` : i.serviceName,
            expert: i.expert.displayName,
            at: riyadhTime(i.startsAt),
            status: ITEM_STATUS[i.status] ?? i.status,
            ...(i.companions > 0 && { companions: i.companions }),
          })),
        })),
      };
    },

    list_categories: async () => {
      const rows = await deps.prisma.category.findMany({
        where: { active: true },
        orderBy: { sortOrder: 'asc' },
        select: {
          id: true,
          nameAr: true,
          types: { where: { active: true }, orderBy: { sortOrder: 'asc' }, select: { id: true, name: true } },
          catalog: { where: { active: true }, orderBy: { sortOrder: 'asc' }, select: { name: true }, take: 30 },
        },
      });
      return rows.map((c) => ({ categoryId: c.id, name: c.nameAr, types: c.types.map((t) => ({ typeId: t.id, name: t.name })), services: c.catalog.map((s) => s.name) }));
    },

    search_experts: async (input) => {
      const q = parse(searchInput, input);
      if (!cityId) return { error: 'لم تحدد العميلة مدينتها — اطلبي منها اختيار المدينة من أعلى الصفحة الرئيسية' };
      const res = await deps.experts.list({ page: 1, pageSize: 50, category: q.categoryId, type: q.typeId, city: cityId });
      const top = res.items
        .sort((a, b) => (b.rating ?? -1) - (a.rating ?? -1) || b.completedCount - a.completedCount)
        .slice(0, SEARCH_SIZE);
      for (const e of top) seen.set(e.id, { ...e, categoryId: q.categoryId });
      return {
        total: res.total,
        experts: top.map((e) => ({
          expertId: e.id,
          name: e.displayName,
          rating: e.rating,
          reviews: e.ratingCount,
          completedServices: e.completedCount,
          startingPriceSAR: e.startingPriceHalalas === null ? null : sar(e.startingPriceHalalas),
        })),
      };
    },

    get_expert_services: async (input) => {
      const q = parse(expertInput, input);
      const [p, reviews] = await Promise.all([deps.experts.profile(q.expertId, q.categoryId), deps.experts.reviews(q.expertId, { page: 1, pageSize: 5 })]);
      remember(p, q.categoryId);
      return {
        ...expertFacts(p),
        services: p.services.map(serviceFacts),
        latestReviews: reviews.items.map(reviewFacts),
      };
    },

    get_expert_reviews: async (input) => {
      const q = parse(reviewsInput, input);
      const r = await deps.experts.reviews(q.expertId, { page: q.page ?? 1, pageSize: 10 });
      return { total: r.total, page: r.page, hasMore: r.page * r.pageSize < r.total, reviews: r.items.map(reviewFacts) };
    },

    compare_experts: async (input) => {
      const q = parse(compareInput, input);
      const today = utcToRiyadh(new Date()).date;
      const experts = await Promise.all(
        [...new Set(q.expertIds)].map(async (id) => {
          const [p, reviews] = await Promise.all([deps.experts.profile(id, q.categoryId), deps.experts.reviews(id, { page: 1, pageSize: 2 })]);
          remember(p, q.categoryId);
          // Next free day for her cheapest service in this category.
          const cheapest = [...p.services].sort((a, b) => servicePriceH(a) - servicePriceH(b))[0];
          let nextFree: { service: string; date: string; weekday: string; firstTimes: string[] } | null = null;
          if (cheapest) {
            const days = await deps.experts.availableDays(id, cheapest.id, today, addDays(today, LOOKAHEAD_DAYS));
            const day = days.days[0];
            if (day) nextFree = { service: cheapest.name, date: day, weekday: weekdayOf(day), firstTimes: (await deps.experts.availability(id, day, cheapest.id)).slots.slice(0, 6) };
          }
          return { ...expertFacts(p), services: p.services.map(serviceFacts), nextAvailable: nextFree ?? 'لا مواعيد متاحة خلال أسبوعين', latestReviews: reviews.items.map(reviewFacts) };
        }),
      );
      return { experts };
    },

    find_best_times: async (input) => {
      const q = parse(bestInput, input);
      if (!cityId && !q.expertIds?.length) return { error: 'لم تحدد العميلة مدينتها — اطلبي منها اختيار المدينة من أعلى الصفحة الرئيسية' };
      const today = utcToRiyadh(new Date()).date;
      const from = q.fromDate && q.fromDate > today ? q.fromDate : today;
      let to = q.toDate ?? addDays(from, 7);
      if (to < from) return { error: 'toDate before fromDate' };
      if (to > addDays(from, MAX_RANGE_DAYS)) to = addDays(from, MAX_RANGE_DAYS);
      const [winFrom, winTo] = WINDOWS[q.timeOfDay ?? 'any'];
      const earliest = q.earliestTime && q.earliestTime > winFrom ? q.earliestTime : winFrom;
      const latest = q.latestTime && q.latestTime < winTo ? q.latestTime : winTo;
      const companions = q.companions ?? 0;
      const wanted = q.serviceQuery ? norm(q.serviceQuery) : null;

      // Candidates: the ones she named, else the city's experts in this category (best rated first).
      let ids = q.expertIds ?? [];
      if (!ids.length) {
        const res = await deps.experts.list({ page: 1, pageSize: 50, category: q.categoryId, type: q.typeId, city: cityId! });
        ids = res.items
          .sort((a, b) => (b.rating ?? -1) - (a.rating ?? -1) || b.completedCount - a.completedCount)
          .slice(0, BEST_EXPERTS)
          .map((e) => e.id);
      }
      if (!ids.length) return { options: [], note: 'لا توجد خبيرات لهذا القسم في مدينتها حالياً' };

      const skipped: string[] = [];
      const alternatives: { expertId: string; expert: string; service: string; date: string; weekday: string; times: string[] }[] = [];
      const perExpert = await Promise.all(
        ids.map(async (id) => {
          const p = await deps.experts.profile(id, q.categoryId).catch(() => null);
          if (!p) return [];
          let services = p.services.filter((s) => !q.typeId || s.typeId === q.typeId);
          if (wanted) services = services.filter((s) => norm(s.name).includes(wanted) || s.options.some((o) => norm(o.label).includes(wanted)));
          if (q.maxPriceSAR !== undefined) services = services.filter((s) => servicePriceH(s) * (1 + companions) <= q.maxPriceSAR! * 100);
          const service = services.sort((a, b) => servicePriceH(a) - servicePriceH(b))[0];
          if (!service) {
            skipped.push(p.displayName);
            return [];
          }
          const { days } = await deps.experts.availableDays(id, service.id, from, to, companions);
          const okDays = days.filter((d) => !q.weekdays?.length || q.weekdays.includes(new Date(`${d}T00:00:00Z`).getUTCDay()));
          const found: { date: string; times: string[] }[] = [];
          for (const day of okDays) {
            if (found.length >= BEST_DAYS_PER_EXPERT) break;
            const times = (await deps.experts.availability(id, day, service.id, companions)).slots.filter((t) => t >= earliest && t <= latest);
            if (times.length) found.push({ date: day, times });
          }
          remember(p, q.categoryId, false);
          if (found.length) touched.add(p.id);
          if (!found.length) {
            // Nothing in her window: her nearest free day at any time, so the model can offer it.
            const any = days[0] ?? (await deps.experts.availableDays(id, service.id, today, addDays(today, MAX_RANGE_DAYS), companions)).days[0];
            if (any) {
              const times = (await deps.experts.availability(id, any, service.id, companions)).slots;
              alternatives.push({ expertId: p.id, expert: p.displayName, service: service.name, date: any, weekday: weekdayOf(any), times: times.slice(0, 8) });
            }
            return [];
          }
          return found.map((f) => ({
            expertId: p.id,
            expert: p.displayName,
            rating: p.rating,
            reviews: p.ratingCount,
            completedServices: p.completedCount,
            service: serviceFacts(service),
            ...forPersons(service, companions),
            date: f.date,
            weekday: weekdayOf(f.date),
            times: f.times.slice(0, 8),
          }));
        }),
      );
      const options = perExpert
        .flat()
        .sort((a, b) => a.date.localeCompare(b.date) || (b.rating ?? -1) - (a.rating ?? -1) || a.times[0].localeCompare(b.times[0]))
        .slice(0, 10);
      return {
        searched: { from, to, timeWindow: `${earliest}-${latest}`, companions, expertsChecked: ids.length },
        options,
        ...(!options.length && {
          note: alternatives.length
            ? 'لا يوجد موعد في الوقت الذي طلبته؛ هذه أقرب المواعيد المتاحة في أي وقت — اعرضيها عليها'
            : 'لا توجد مواعيد تطابق طلبها — اقترحي توسيع الأيام أو الوقت أو الميزانية',
          nearestOtherTimes: alternatives.sort((a, b) => a.date.localeCompare(b.date)).slice(0, 4),
        }),
        ...(skipped.length && { expertsWithoutMatchingService: skipped }),
      };
    },

    find_available_times: async (input) => {
      const q = parse(timesInput, input);
      const companions = q.companions ?? 0;
      // The model sometimes invents a serviceId: check it against HER services instead of failing.
      const p = await deps.experts.profile(q.expertId, q.categoryId);
      remember(p, q.categoryId);
      const service = p.services.find((x) => x.id === q.serviceId) ?? (p.services.length === 1 ? p.services[0] : undefined);
      if (!service) {
        return {
          note: q.serviceId ? 'serviceId غير صحيح — اختاري واحدة من خدماتها هنا' : 'عندها أكثر من خدمة — اختاري الخدمة (أو اسأليها) ثم أعيدي الطلب بـ serviceId منها',
          services: p.services.map(serviceFacts),
        };
      }
      const about = { service: serviceFacts(service), ...forPersons(service, companions) };
      if (q.date) {
        const r = await deps.experts.availability(q.expertId, q.date, service.id, companions);
        return { ...about, date: r.date, weekday: weekdayOf(r.date), times: r.slots };
      }
      const today = utcToRiyadh(new Date()).date;
      const r = await deps.experts.availableDays(q.expertId, service.id, today, addDays(today, LOOKAHEAD_DAYS), companions);
      const firstTwo = await Promise.all(
        r.days.slice(0, 2).map(async (d) => ({ date: d, weekday: weekdayOf(d), times: (await deps.experts.availability(q.expertId, d, service.id, companions)).slots })),
      );
      return { ...about, availableDays: r.days.map((d) => `${weekdayOf(d)} ${d}`), firstDays: firstTwo };
    },

    prepare_booking: async (input) => {
      const q = parse(prepareInput, input);
      const companions = q.companions ?? 0;
      const p = await deps.experts.profile(q.expertId);
      const service = p.services.find((s) => s.id === q.serviceId);
      if (!service) return { error: 'serviceId غير صحيح — هذه خدماتها، تأكدي معها أي خدمة', services: p.services.map(serviceFacts) };
      remember(p, service.categoryId);
      let option: ProfileService['options'][number] | undefined;
      if (service.options.length) {
        option = service.options.find((o) => o.id === q.optionId);
        if (!option) {
          return {
            error: `لهذه الخدمة خيارات (${service.optionsTitle ?? 'الخيار'}) — اسأليها أي خيار تبي ثم أعيدي الطلب بـ optionId`,
            options: service.options.map((o) => ({ optionId: o.id, label: o.label, priceSAR: sar(o.priceHalalas) })),
          };
        }
      }
      const free = await deps.experts.availability(q.expertId, q.date, service.id, companions);
      if (!free.slots.includes(q.slot)) {
        return {
          error: 'هذا الوقت غير متاح — اعرضي عليها الأوقات المتاحة في هذا اليوم لتختار، ولا تختاري عنها',
          date: q.date,
          weekday: weekdayOf(q.date),
          availableTimes: free.slots.slice(0, 12),
        };
      }
      const unit = option?.priceHalalas ?? service.discountHalalas ?? service.priceHalalas;
      const offer: BookingOffer = {
        expertId: p.id,
        expertName: p.displayName,
        avatarFileId: p.avatarFileId,
        categoryId: service.categoryId,
        serviceId: service.id,
        serviceName: service.name,
        optionId: option?.id ?? null,
        optionLabel: option?.label ?? null,
        date: q.date,
        slot: q.slot,
        companions,
        totalPriceHalalas: unit * (1 + companions),
        priceFrom: service.priceFrom,
        totalMinutes: service.durationMinutes * (1 + companions),
      };
      const same = (o: BookingOffer) => o.expertId === offer.expertId && o.serviceId === offer.serviceId && o.date === offer.date && o.slot === offer.slot;
      if (!actions.bookings.some(same)) {
        if (actions.bookings.length >= MAX_OFFERS) return { error: `حد أقصى ${MAX_OFFERS} أزرار في الرد` };
        actions.bookings.push(offer);
      }
      return {
        prepared: true,
        summary: {
          expert: p.displayName,
          service: option ? `${service.name} (${option.label})` : service.name,
          date: q.date,
          weekday: weekdayOf(q.date),
          time: q.slot,
          persons: 1 + companions,
          totalPriceSAR: sar(offer.totalPriceHalalas),
          totalMinutes: offer.totalMinutes,
        },
        note: 'ظهر لها زر «أضيفي للسلة» تحت ردك. لما تضغطه يُحجز لها الوقت 10 دقائق وتكمل العنوان والدفع بنفسها. لم يتم أي حجز أو دفع بعد.',
      };
    },

    get_booking: async (input) => {
      if (!userId) return NOT_IN_PREVIEW;
      const q = parse(bookingInput, input);
      const select = {
        number: true,
        status: true,
        subtotalHalalas: true,
        depositBaseHalalas: true,
        totalHalalas: true,
        depositHalalas: true,
        discountHalalas: true,
        pointsHalalas: true,
        payFull: true,
        refundHalalas: true,
        cancelReason: true,
        addressArea: true,
        addressStreet: true,
        city: { select: { nameAr: true } },
        items: {
          orderBy: { startsAt: 'asc' as const },
          select: {
            serviceName: true,
            optionLabel: true,
            status: true,
            startsAt: true,
            durationMinutes: true,
            companions: true,
            priceHalalas: true,
            departedAt: true,
            etaAt: true,
            completedAt: true,
            declinedAt: true,
            expert: { select: { displayName: true } },
          },
        },
      };
      // Her own bookings only: customerId comes from her session.
      let b;
      if (q.number) {
        b = await deps.prisma.booking.findFirst({ where: { number: q.number, customerId: userId }, select });
        if (!b) return { error: `ما لقيت حجز رقم HW-${q.number} في حجوزاتها` };
      } else {
        const open = await deps.prisma.booking.findMany({ where: { customerId: userId, status: { in: ['UPCOMING', 'IN_PROGRESS'] } }, select, take: 20 });
        const firstActive = (x: (typeof open)[number]) => x.items.find((i) => i.status === 'ACTIVE')?.startsAt.getTime() ?? Infinity;
        b = open.sort((x, y) => firstActive(x) - firstActive(y))[0];
        if (!b) return { error: 'ما عندها حجز قادم حالياً', hint: 'حجوزاتها السابقة في «طلباتي»' };
      }
      const active = b.items.filter((i) => i.status === 'ACTIVE').reduce((s, i) => s + i.priceHalalas, 0);
      // Paid at the visit = the part of the price not covered by the deposit, for the services still on.
      const atVisit = b.payFull || !b.subtotalHalalas ? 0 : Math.round(((b.subtotalHalalas - b.depositBaseHalalas) * active) / b.subtotalHalalas);
      const step = (i: (typeof b.items)[number]) =>
        i.status === 'CANCELLED'
          ? 'ملغاة'
          : i.status === 'COMPLETED' || i.completedAt
            ? 'مكتملة'
            : i.declinedAt
              ? 'نبحث لها عن خبيرة بديلة'
              : i.departedAt
                ? `الخبيرة في الطريق إليها${i.etaAt ? `، الوصول المتوقع ${utcToRiyadh(i.etaAt).slot}` : ''}`
                : 'مؤكدة';
      return {
        number: `HW-${b.number}`,
        status: BOOKING_STATUS[b.status] ?? b.status,
        address: `${b.city.nameAr} — ${b.addressArea}${b.addressStreet ? `، ${b.addressStreet}` : ''}`,
        services: b.items.map((i) => ({
          service: i.optionLabel ? `${i.serviceName} (${i.optionLabel})` : i.serviceName,
          expert: i.expert.displayName,
          at: riyadhTime(i.startsAt),
          weekday: weekdayOf(utcToRiyadh(i.startsAt).date),
          minutes: i.durationMinutes,
          ...(i.companions > 0 && { companions: i.companions }),
          priceSAR: sar(i.priceHalalas),
          step: step(i),
        })),
        totalSAR: sar(b.totalHalalas),
        paidOnlineSAR: sar(b.depositHalalas),
        ...(b.discountHalalas > 0 && { couponDiscountSAR: sar(b.discountHalalas) }),
        ...(b.pointsHalalas > 0 && { pointsDiscountSAR: sar(b.pointsHalalas) }),
        payAtVisitSAR: sar(atVisit),
        payment: b.payFull ? 'دُفع كاملاً أونلاين' : 'عربون أونلاين والباقي للخبيرة عند الزيارة',
        ...(b.refundHalalas > 0 && { refundedSAR: sar(b.refundHalalas) }),
        ...(b.cancelReason && { cancelReason: b.cancelReason }),
        whereInApp: 'طلباتي ← تفاصيل الطلب (الإلغاء، تغيير الموعد، التواصل مع الخبيرة)',
      };
    },

    get_loyalty: async () => {
      if (!userId) return NOT_IN_PREVIEW;
      const [s, user, lots] = await Promise.all([
        deps.settings.get(),
        deps.prisma.user.findUnique({ where: { id: userId }, select: { loyaltyPoints: true } }),
        deps.prisma.pointsTxn.findMany({
          where: { userId, remaining: { gt: 0 }, expiresAt: { gt: new Date() } },
          orderBy: { expiresAt: 'asc' },
          take: 3,
          select: { remaining: true, expiresAt: true },
        }),
      ]);
      if (!s.loyaltyEnabled) return { note: 'نقاط الولاء متوقفة حالياً' };
      const points = user?.loyaltyPoints ?? 0;
      return {
        points,
        worthSAR: sar(Math.floor((points * s.pointsRedeemHalalas) / Math.max(1, s.pointsRedeemPoints))),
        rate: `كل ${s.pointsRedeemPoints} نقطة = ${sar(s.pointsRedeemHalalas)} ريال`,
        minPointsToUse: s.pointsMinRedeem,
        canUseNow: points >= s.pointsMinRedeem,
        maxPercentOfBooking: s.pointsMaxDiscountPct,
        validityMonths: s.pointsValidityMonths,
        expiringSoon: lots.map((l) => ({ points: l.remaining, expiresOn: utcToRiyadh(l.expiresAt!).date })),
        howToUse: 'في ملخص الحجز قبل الدفع: «استخدام النقاط»',
      };
    },

    get_offers: async () => {
      const now = new Date();
      const banners = await deps.prisma.banner.findMany({
        where: {
          audience: 'CUSTOMER',
          active: true,
          AND: [
            { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
            { OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
            ...(cityId ? [{ OR: [{ cityIds: { isEmpty: true } }, { cityIds: { has: cityId } }] }] : []),
          ],
        },
        orderBy: { sortOrder: 'asc' },
        take: 10,
        select: { title: true, subtitle: true, badge: true, endsAt: true },
      });
      if (!banners.length) return { offers: [], note: 'لا توجد عروض معلنة حالياً' };
      return {
        offers: banners.map((b) => ({ title: b.title, ...(b.subtitle && { details: b.subtitle }), ...(b.badge && { badge: b.badge }), ...(b.endsAt && { until: utcToRiyadh(b.endsAt).date }) })),
        whereInApp: 'الرئيسية (شريط العروض)',
      };
    },

    check_coupon: async (input) => {
      const q = parse(couponInput, input);
      const c = await deps.prisma.coupon.findUnique({ where: { code: q.code.toUpperCase() } });
      const now = new Date();
      const invalid = { valid: false, reason: 'الكود غير صحيح أو منتهي' };
      if (!c || !c.enabled || c.draft) return invalid;
      if ((c.startsAt && c.startsAt > now) || (c.endsAt && c.endsAt < now)) return invalid;
      if (c.usageLimit !== null && c.usedCount >= c.usageLimit) return { valid: false, reason: 'انتهى عدد مرات استخدام الكود' };
      if (c.cityId && cityId && c.cityId !== cityId) return { valid: false, reason: 'الكود لا يشمل مدينتها' };
      if (userId) {
        const used = await deps.prisma.couponRedemption.count({ where: { couponId: c.id, customerId: userId, booking: { status: { not: 'CANCELLED' } } } });
        if (used >= c.perCustomer) return { valid: false, reason: 'استخدمته من قبل' };
        if (c.newCustomersOnly) {
          const previous = await deps.prisma.booking.count({ where: { customerId: userId, status: { in: ['UPCOMING', 'IN_PROGRESS', 'COMPLETED'] } } });
          if (previous) return { valid: false, reason: 'الكود للعميلات الجدد فقط' };
        }
      }
      const category = c.categoryId ? await deps.prisma.category.findUnique({ where: { id: c.categoryId }, select: { nameAr: true } }) : null;
      return {
        valid: true,
        title: c.title,
        discount: c.kind === 'PERCENT' ? `${c.value}% من العربون` : `${sar(c.value)} ريال من العربون`,
        ...(c.maxDiscountHalalas && { maxDiscountSAR: sar(c.maxDiscountHalalas) }),
        ...(c.minTotalHalalas && { minBookingSAR: sar(c.minTotalHalalas) }),
        ...(category && { onlyCategory: category.nameAr }),
        ...(c.condition && { condition: c.condition }),
        ...(c.endsAt && { until: utcToRiyadh(c.endsAt).date }),
        ...(c.newCustomersOnly && { newCustomersOnly: true }),
        howToUse: 'تكتبه في ملخص الحجز قبل الدفع («كوبون الخصم»). الخصم من العربون وليس من سعر الخبيرة.',
        note: 'الصلاحية النهائية تتأكد في ملخص الحجز حسب الخدمات اللي في سلتها',
      };
    },

    contact_support: async (input) => {
      const q = parse(supportInput, input);
      const s = await deps.settings.get();
      if (!s.supportWhatsapp) return { error: 'واتساب الدعم غير متاح حالياً — وجّهيها لـ«حسابي ← المساعدة والدعم»' };
      actions.support = { whatsapp: `966${s.supportWhatsapp.slice(1)}`, text: `مرحباً، أحتاج مساعدة:\n${q.summary}` };
      return { shown: true, note: `ظهر لها زر «تواصلي مع الدعم» يفتح الواتساب برسالة جاهزة. ساعات الدعم: ${s.supportHours || 'غير محددة'}` };
    },

    show_experts: async (input) => {
      const q = parse(showInput, input);
      const unknown = q.expertIds.filter((id) => !seen.has(id));
      if (unknown.length) throw new ToolInputError(`only experts returned by an expert tool in this message: ${unknown.join(', ')}`);
      for (const id of q.expertIds) if (cards.length < MAX_CARDS && !cards.some((c) => c.id === id)) cards.push(seen.get(id)!);
      return { shown: cards.length };
    },
  };

  return {
    cards,
    actions,
    /** Experts the tools returned and the reply names, when the model forgot show_experts. Longest names first. */
    /**
     * Cards the app says it showed earlier (ids from the client → re-read here: only visible experts, real data).
     * They may be shown again without a new search. Returns id → name.
     */
    preload: async (shown: { id: string; categoryId: string }[]) => {
      const unique = [...new Map(shown.map((e) => [e.id, e])).values()].slice(-6);
      await Promise.all(unique.map((e) => deps.experts.profile(e.id, e.categoryId).then((p) => remember(p, e.categoryId, false), () => undefined)));
      return unique.flatMap((e) => (seen.has(e.id) ? [seen.get(e.id)!] : []));
    },
    attachNamed: (reply: string) => {
      const text = norm(reply);
      const all = [...seen.values()];
      // Her full name, or her first name when no other expert here shares it ("مريم" for «مريم 2»).
      const first = (e: ExpertCard) => norm(e.displayName).split(/\s+/)[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const mentions = (e: ExpertCard) =>
        text.includes(norm(e.displayName)) || (first(e).length >= 3 && all.filter((o) => first(o) === first(e)).length === 1 && new RegExp(`(^|[^\\p{L}])${first(e)}($|[^\\p{L}])`, 'u').test(text));
      let named = all.filter(mentions).sort((a, b) => b.displayName.length - a.displayName.length);
      // Not named but the answer is about her (her prices, times, reviews): her card, so she can open it and book.
      if (!named.length && !cards.length && touched.size <= MAX_CARDS) named = all.filter((e) => touched.has(e.id));
      for (const e of named) if (cards.length < MAX_CARDS && !cards.some((c) => c.id === e.id)) cards.push(e);
    },
    exec: async (name: string, input: unknown) => {
      const handler = enabled.has(name) ? handlers[name] : undefined;
      if (!handler) throw new ToolInputError(`unknown tool ${name}`);
      try {
        return await handler(input);
      } catch (error) {
        // Not found / bad date from the services → a message the model can act on.
        if (error instanceof ToolInputError) throw error;
        const message = typeof error === 'object' && error && 'getResponse' in error ? JSON.stringify((error as { getResponse: () => unknown }).getResponse()) : null;
        if (message) throw new ToolInputError(message.slice(0, 300));
        throw error;
      }
    },
  };
}
