import type { AlertKey } from './alerts.js';

/**
 * قوالب الإشعارات — the text of every automatic notification. The defaults live here; the admin can override the
 * title / body of any template (NotificationTemplate row) and choose to send it as an SMS too.
 * Text uses {variables} filled by the server. Ids are stored in the DB — never rename one, add a new id instead.
 */

/** Variables a template may use: label (shown in the dashboard) + a sample value for the live preview. */
export const TEMPLATE_VARS = {
  customer: { label: 'اسم العميلة', sample: 'سارة' },
  expert: { label: 'اسم الخبيرة', sample: 'مريم' },
  service: { label: 'اسم الخدمة', sample: 'مكياج سهرة' },
  when: { label: 'الموعد', sample: 'غداً 5:00 م' },
  booking: { label: 'رقم الحجز', sample: 'HW-1024' },
  amount: { label: 'المبلغ', sample: '150 ر.س' },
  refund: { label: 'تفاصيل الاسترداد (إن وُجدت)', sample: ' وأُضيف 50 ر.س لمحفظتك' },
  reason: { label: 'السبب', sample: 'عدم الالتزام بالموعد' },
  reason_part: { label: 'السبب (إن وُجد)', sample: ' — السبب: بيانات الحساب غير صحيحة' },
  by: { label: 'من ألغى (الإدارة أو اسم العميلة)', sample: 'سارة' },
  account: { label: 'الحساب البنكي', sample: 'الراجحي (••1234)' },
  ref: { label: 'رقم العملية (إن وُجد)', sample: ' — رقم العملية 778812' },
  days: { label: 'عدد الأيام', sample: '3' },
  method: { label: 'طريقة الخصم', sample: 'من أرباحك القادمة' },
  note: { label: 'نص الملاحظة', sample: 'أرفقي صورة الهوية بوضوح' },
  subject: { label: 'عنوان الشكوى', sample: 'تأخر الخبيرة' },
  reply: { label: 'نص الرد', sample: 'نعتذر منك، تم التواصل مع الخبيرة' },
  count: { label: 'العدد', sample: '3' },
  points: { label: 'عدد النقاط', sample: '50' },
} as const satisfies Record<string, { label: string; sample: string }>;

export type TemplateVar = keyof typeof TEMPLATE_VARS;

type Def = { id: string; alert: AlertKey; to: 'customer' | 'expert'; label: string; title: string; body: string; vars: readonly TemplateVar[] };

const def = <const I extends string>(d: Def & { id: I }) => d;

export const NOTIFICATION_TEMPLATES = [
  def({ id: 'booking_new.expert', alert: 'booking_new', to: 'expert', label: 'طلب حجز جديد', title: 'طلب حجز جديد 🌸', body: '{customer} حجزت {service} — {when}. اقبلي الحجز من حجوزاتك.', vars: ['customer', 'service', 'when'] }),
  def({ id: 'booking_new.assigned', alert: 'booking_new', to: 'expert', label: 'حجز أسندته الإدارة', title: 'طلب حجز جديد 🌸', body: 'أسندت إليك الإدارة {service} لـ {customer} — {when}. اقبلي الحجز من حجوزاتك.', vars: ['customer', 'service', 'when'] }),

  def({ id: 'booking_accepted.customer', alert: 'booking_accepted', to: 'customer', label: 'تأكيد الحجز', title: 'تم تأكيد حجزك ✨', body: '{expert} أكدت موعد {service} — {when}', vars: ['expert', 'service', 'when'] }),

  def({ id: 'reminder.customer', alert: 'reminder', to: 'customer', label: 'تذكير العميلة', title: 'تذكير بموعدك 💄', body: '{service} مع {expert} — {when}', vars: ['service', 'expert', 'when'] }),
  def({ id: 'reminder.expert', alert: 'reminder', to: 'expert', label: 'تذكير الخبيرة', title: 'تذكير بموعد', body: '{service} لـ {customer} — {when}', vars: ['service', 'customer', 'when'] }),

  def({ id: 'on_the_way.customer', alert: 'on_the_way', to: 'customer', label: 'الخبيرة في الطريق', title: 'الخبيرة في الطريق إليك 🚗', body: '{expert} في طريقها لموعد {service}', vars: ['expert', 'service'] }),

  def({ id: 'arrival_eta.customer', alert: 'arrival_eta', to: 'customer', label: 'موعد الوصول المتوقع', title: 'موعد وصول خبيرتك ⏰', body: 'من المتوقع وصول {expert} إليكِ {when}. لأي استفسار تواصلي معها من صفحة الطلب.', vars: ['expert', 'when'] }),

  def({ id: 'expert_late.customer', alert: 'expert_late', to: 'customer', label: 'تأخر الخبيرة — للعميلة', title: 'الخبيرة تأخرت قليلاً ⏰', body: 'لم تتوجه {expert} لموعد {service} بعد. افتحي الطلب لتختاري: الانتظار، التواصل معها، تغيير الموعد أو تقديم شكوى.', vars: ['expert', 'service'] }),
  def({ id: 'expert_late.expert', alert: 'expert_late', to: 'expert', label: 'تأخر الخبيرة — للخبيرة', title: 'موعدك بدأ ⏰', body: 'موعد {service} لـ {customer} حان ولم تسجّلي التوجه. اضغطي «أنا في الطريق» أو تواصلي مع العميلة.', vars: ['service', 'customer'] }),

  def({ id: 'booking_cancelled.expert', alert: 'booking_cancelled', to: 'expert', label: 'إلغاء حجز — للخبيرة', title: 'تم إلغاء حجز', body: 'ألغت {by} موعد {service} — {when}', vars: ['by', 'service', 'when'] }),
  def({ id: 'booking_cancelled.customer', alert: 'booking_cancelled', to: 'customer', label: 'إلغاء من الإدارة — للعميلة', title: 'تم إلغاء موعدك', body: 'ألغت الإدارة موعد {service} — {when}{refund}', vars: ['service', 'when', 'refund'] }),
  def({ id: 'booking_cancelled.unassigned', alert: 'booking_cancelled', to: 'customer', label: 'إلغاء لعدم توفر خبيرة', title: 'تم إلغاء موعدك', body: 'تعذّر تأكيد موعد {service} — {when}، فأُلغي{refund}. نعتذر منك، اختاري موعداً آخر', vars: ['service', 'when', 'refund'] }),
  def({ id: 'booking_cancelled.moved', alert: 'booking_cancelled', to: 'expert', label: 'نقل الحجز لخبيرة أخرى', title: 'تم نقل حجز', body: 'نقلت الإدارة موعد {service} — {when} إلى خبيرة أخرى', vars: ['service', 'when'] }),

  def({ id: 'booking_rescheduled.expert', alert: 'booking_rescheduled', to: 'expert', label: 'تغيير موعد — للخبيرة', title: 'تغيّر موعد حجز', body: 'الموعد الجديد لـ {service} مع {customer}: {when}. اقبلي الموعد الجديد.', vars: ['service', 'customer', 'when'] }),
  def({ id: 'booking_rescheduled.customer', alert: 'booking_rescheduled', to: 'customer', label: 'تغيير موعد من الإدارة — للعميلة', title: 'تغيّر موعدك', body: 'غيّرت الإدارة موعد {service} إلى {when}', vars: ['service', 'when'] }),

  def({ id: 'accept_expired.customer', alert: 'accept_expired', to: 'customer', label: 'انتهاء مهلة القبول — للعميلة', title: 'لم يتم تأكيد موعدك', body: 'لم تؤكد {expert} موعد {service} — {when} في الوقت المحدد، فأُلغي{refund}. اختاري خبيرة أخرى', vars: ['expert', 'service', 'when', 'refund'] }),
  def({ id: 'accept_expired.expert', alert: 'accept_expired', to: 'expert', label: 'انتهاء مهلة القبول — للخبيرة', title: 'انتهت مهلة قبول حجز', body: 'أُلغي موعد {service} — {when} لعدم قبوله في الوقت المحدد', vars: ['service', 'when'] }),

  def({ id: 'review.customer', alert: 'review', to: 'customer', label: 'طلب التقييم', title: 'كيف كانت تجربتك؟ ⭐', body: 'قيّمي {service} مع {expert} — رأيك يساعد غيرك', vars: ['service', 'expert'] }),

  def({ id: 'warning.warning', alert: 'warning', to: 'expert', label: 'إنذار', title: 'إنذار من إدارة حواء', body: '{reason}', vars: ['reason'] }),
  def({ id: 'warning.ban', alert: 'warning', to: 'expert', label: 'إيقاف الحساب', title: 'تم إيقاف حسابك', body: 'أوقفت إدارة حواء حسابك — {reason}', vars: ['reason'] }),
  def({ id: 'warning.pause', alert: 'warning', to: 'expert', label: 'إيقاف استقبال الطلبات', title: 'إيقاف استقبال الطلبات', body: 'لن تصلك طلبات جديدة لمدة {days} يوم — {reason}. حجوزاتك الحالية مستمرة.', vars: ['days', 'reason'] }),
  def({ id: 'warning.fine', alert: 'warning', to: 'expert', label: 'مخالفة مالية', title: 'مخالفة مالية', body: 'مخالفة بقيمة {amount} تُخصم {method} — {reason}', vars: ['amount', 'method', 'reason'] }),
  def({ id: 'warning.fine_collected', alert: 'warning', to: 'expert', label: 'خصم مخالفة من الأرباح', title: 'خصم مخالفة من أرباحك', body: 'خُصم {amount} من أرباح الحجز {booking} سداداً للمخالفة', vars: ['amount', 'booking'] }),

  def({ id: 'payout.settlement', alert: 'payout', to: 'expert', label: 'سداد المستحقات', title: 'تم سداد مستحقاتك 💚', body: 'حُوِّل لكِ {amount} إلى {account}{ref}', vars: ['amount', 'account', 'ref'] }),
  def({ id: 'payout.transferred', alert: 'payout', to: 'expert', label: 'تحويل الرصيد', title: 'تم تحويل رصيدك 💸', body: 'حوّلنا {amount} إلى حسابك في {account}{ref}', vars: ['amount', 'account', 'ref'] }),
  def({ id: 'payout.rejected', alert: 'payout', to: 'expert', label: 'رفض طلب السحب', title: 'تم رفض طلب السحب', body: 'أُعيد المبلغ {amount} لمحفظتك{reason_part}', vars: ['amount', 'reason_part'] }),

  def({ id: 'join.approved', alert: 'join', to: 'customer', label: 'قبول طلب الانضمام', title: 'مبروك! تم قبولك كخبيرة في حواء 🎉', body: 'سجّلي الدخول من جديد لتفتحي تطبيق الخبيرات وتضيفي خدماتك', vars: [] }),
  def({ id: 'join.rejected', alert: 'join', to: 'customer', label: 'رفض طلب الانضمام', title: 'نتيجة طلب الانضمام', body: 'نعتذر، لم يتم قبول طلبك{reason_part}', vars: ['reason_part'] }),
  def({ id: 'join.changes', alert: 'join', to: 'customer', label: 'طلب تعديل البيانات', title: 'أكملي بيانات طلب الانضمام ✍️', body: '{note}', vars: ['note'] }),
  def({ id: 'join.note', alert: 'join', to: 'customer', label: 'ملاحظة على الطلب', title: 'ملاحظة على طلب الانضمام', body: '{note}', vars: ['note'] }),

  def({ id: 'complaint_reply.resolved', alert: 'complaint_reply', to: 'customer', label: 'إغلاق شكوى', title: 'تم حل شكواك ✅', body: 'أغلقت الإدارة شكواك «{subject}». إن احتجتِ أي شيء آخر نحن هنا', vars: ['subject'] }),
  def({ id: 'complaint_reply.customer', alert: 'complaint_reply', to: 'customer', label: 'رد على شكوى', title: 'رد على شكواك: {subject}', body: '{reply}', vars: ['subject', 'reply'] }),

  def({ id: 'photo_review.approved', alert: 'photo_review', to: 'expert', label: 'اعتماد صور', title: 'تم اعتماد صور أعمالك ✨', body: 'اعتمدت الإدارة {count} من صورك وأصبحت ظاهرة للعميلات', vars: ['count'] }),
  def({ id: 'photo_review.expert', alert: 'photo_review', to: 'expert', label: 'رفض صورة', title: 'لم تُعتمد صورة من أعمالك', body: 'صورة في «{service}» — {reason}', vars: ['service', 'reason'] }),

  def({ id: 'refund.rejected', alert: 'refund', to: 'customer', label: 'رفض الاسترداد', title: 'نتيجة طلب الاسترداد', body: 'لم تتم الموافقة على استرداد حجز {booking}{reason_part}', vars: ['booking', 'reason_part'] }),
  def({ id: 'refund.wallet', alert: 'refund', to: 'customer', label: 'استرداد للمحفظة', title: 'تم الاسترداد 💳', body: 'أُضيف {amount} لمحفظتك من حجز {booking}', vars: ['amount', 'booking'] }),
  def({ id: 'refund.card', alert: 'refund', to: 'customer', label: 'استرداد لوسيلة الدفع', title: 'تم الاسترداد 💳', body: 'أُعيد {amount} إلى وسيلة الدفع لحجز {booking} — قد يظهر في حسابك خلال أيام عمل', vars: ['amount', 'booking'] }),
  def({ id: 'refund.approved', alert: 'refund', to: 'customer', label: 'الموافقة على الاسترداد', title: 'تمت الموافقة على الاسترداد', body: 'سيُعاد {amount} إلى وسيلة الدفع لحجز {booking}', vars: ['amount', 'booking'] }),

  def({ id: 'account_status.suspended', alert: 'account_status', to: 'expert', label: 'إيقاف الحساب', title: 'تم إيقاف حسابك', body: 'أوقفت إدارة حواء حسابك{reason_part}. تواصلي مع الدعم للاستفسار', vars: ['reason_part'] }),
  def({ id: 'account_status.unavailable', alert: 'account_status', to: 'expert', label: 'تحويل لغير متاحة', title: 'حسابك غير متاح للحجز مؤقتاً', body: 'لن تظهري للعميلات حتى تُعيد الإدارة تفعيل حسابك{reason_part}', vars: ['reason_part'] }),
  def({ id: 'account_status.active', alert: 'account_status', to: 'expert', label: 'إعادة التفعيل', title: 'تم تفعيل حسابك 🎉', body: 'حسابك فعّال من جديد ويمكن للعميلات حجز خدماتك', vars: [] }),

  def({ id: 'expert_admin_change.service_created', alert: 'expert_admin_change', to: 'expert', label: 'إضافة خدمة', title: 'أُضيفت خدمة لحسابك', body: 'أضافت الإدارة خدمة «{service}» إلى خدماتك. راجعيها من خدماتي', vars: ['service'] }),
  def({ id: 'expert_admin_change.service_updated', alert: 'expert_admin_change', to: 'expert', label: 'تعديل خدمة', title: 'تم تعديل خدمة', body: 'عدّلت الإدارة خدمة «{service}». راجعيها من خدماتي', vars: ['service'] }),
  def({ id: 'expert_admin_change.service_deleted', alert: 'expert_admin_change', to: 'expert', label: 'حذف خدمة', title: 'تم حذف خدمة', body: 'حذفت الإدارة خدمة «{service}» من خدماتك', vars: ['service'] }),
  def({ id: 'expert_admin_change.service_blocked', alert: 'expert_admin_change', to: 'expert', label: 'إخفاء خدمة', title: 'تم إخفاء خدمة', body: 'أخفت الإدارة خدمة «{service}» عن العميلات — {reason}. عدّليها ثم تواصلي مع الدعم', vars: ['service', 'reason'] }),
  def({ id: 'expert_admin_change.service_unblocked', alert: 'expert_admin_change', to: 'expert', label: 'إظهار خدمة', title: 'عادت خدمتك للظهور ✨', body: 'أصبحت خدمة «{service}» ظاهرة للعميلات من جديد', vars: ['service'] }),
  def({ id: 'expert_admin_change.profile', alert: 'expert_admin_change', to: 'expert', label: 'تعديل بيانات الصفحة', title: 'تم تحديث صفحتك', body: 'حدّثت الإدارة بيانات صفحتك التي تراها العميلات', vars: [] }),

  def({ id: 'points_adjusted.added', alert: 'points_adjusted', to: 'customer', label: 'إضافة نقاط', title: 'أُضيفت لكِ نقاط 🎁', body: 'أضافت إدارة حواء {points} نقطة إلى رصيدك{reason_part}', vars: ['points', 'reason_part'] }),
  def({ id: 'points_adjusted.deducted', alert: 'points_adjusted', to: 'customer', label: 'خصم نقاط', title: 'تعديل على نقاطك', body: 'خُصمت {points} نقطة من رصيدك{reason_part}', vars: ['points', 'reason_part'] }),
] as const;

export type TemplateId = (typeof NOTIFICATION_TEMPLATES)[number]['id'];
export const TEMPLATE_IDS = NOTIFICATION_TEMPLATES.map((t) => t.id) as [TemplateId, ...TemplateId[]];
export const templateById = new Map<string, Def>(NOTIFICATION_TEMPLATES.map((t) => [t.id, t]));

export const TITLE_MAX = 80;
export const BODY_MAX = 300;

/** The admin's override for one template (null text = the default). */
export type TemplateOverride = { title: string | null; body: string | null; sms: boolean };

const VAR_RE = /\{([a-z_]+)\}/g;

/** Variables used in a text that the template doesn't offer (to refuse on save). */
export function unknownVars(text: string, allowed: readonly string[]) {
  return [...text.matchAll(VAR_RE)].map((m) => m[1]).filter((v) => !allowed.includes(v));
}

/** Fills {variables}. A missing value becomes empty; the result is trimmed to the inbox limits. */
export function fill(text: string, vars: Partial<Record<TemplateVar, string>>, max: number) {
  return text
    .replace(VAR_RE, (_, k: string) => vars[k as TemplateVar] ?? '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim()
    .slice(0, max);
}

export function render(id: TemplateId, vars: Partial<Record<TemplateVar, string>>, override?: TemplateOverride) {
  const t = templateById.get(id)!;
  return {
    title: fill(override?.title ?? t.title, vars, TITLE_MAX),
    body: fill(override?.body ?? t.body, vars, BODY_MAX),
    sms: override?.sms ?? false,
  };
}
