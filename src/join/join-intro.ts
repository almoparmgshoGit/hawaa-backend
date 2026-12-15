import { z } from 'zod';

/**
 * «انضمي كخبيرة» intro content (dashboard › طلبات الانضمام › محتوى صفحة الانضمام): the two sections' titles and rows,
 * and the «جربي مجاناً» headline (its line under it comes from the new-expert commission offers).
 * Stored as PlatformSettings.joinIntro (JSON); null or unreadable → DEFAULT_JOIN_INTRO.
 */

/** Icons the app knows (lucide) — the dashboard offers only these. */
export const JOIN_ICONS = [
  'id-card',
  'megaphone',
  'star',
  'calendar-days',
  'calendar-check',
  'coins',
  'wallet',
  'heart',
  'sparkles',
  'clock',
  'users',
  'camera',
  'shield-check',
  'trending-up',
  'gift',
  'map-pin',
] as const;

const line = (max: number, min = 2) => z.string().trim().min(min).max(max);

const row = z.strictObject({
  icon: z.enum(JOIN_ICONS),
  /** Bold lead-in before the text («حددي أوقاتك:»), optional. */
  lead: z.string().trim().max(40).default(''),
  text: line(160),
});

export const joinIntroSchema = z.strictObject({
  perksTitle: line(40),
  perks: z.array(row).min(1).max(6),
  howTitle: line(40),
  how: z.array(row).min(1).max(6),
  freeTitle: line(30),
});

export type JoinIntro = z.infer<typeof joinIntroSchema>;

export const DEFAULT_JOIN_INTRO: JoinIntro = {
  perksTitle: 'مزايا الانضمام',
  perks: [
    { icon: 'id-card', lead: '', text: 'أنشئي صفحتك الخاصة.' },
    { icon: 'megaphone', lead: '', text: 'تسويق للمنصة يساعد عميلات جديدات يتعرفن على شغلك.' },
    { icon: 'star', lead: '', text: 'تقييمات العميلات تبرز جودة شغلك.' },
  ],
  howTitle: 'كيف تشتغل حواء؟',
  how: [
    { icon: 'calendar-days', lead: 'حددي أوقاتك:', text: 'اختاري أيام وساعات عملك.' },
    { icon: 'calendar-check', lead: 'استقبلي الحجوزات:', text: 'العميلات يحجزن مباشرة وتتأكد حجوزاتهن تلقائياً.' },
    { icon: 'coins', lead: 'قدّمي خدمتك:', text: 'واستلمي مستحقاتك أسبوعياً.' },
  ],
  freeTitle: 'جربي مجاناً',
};

/** The stored content, or the defaults when it was never saved (or no longer matches the shape). */
export function readJoinIntro(raw: unknown): JoinIntro {
  const parsed = joinIntroSchema.safeParse(raw);
  return parsed.success ? parsed.data : DEFAULT_JOIN_INTRO;
}
