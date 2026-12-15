/**
 * Automatic alerts (التنبيهات التلقائية). The events are defined in code; the admin can only switch each one on/off
 * (AutoAlertSetting). Keys are stored on Notification.kind — never rename one, add a new key instead.
 */
export const AUTO_ALERTS = [
  { key: 'booking_new', title: 'طلب حجز جديد للخبيرة', trigger: 'فور دفع العميلة العربون', audience: 'expert' },
  { key: 'booking_accepted', title: 'تأكيد الحجز للعميلة', trigger: 'عند قبول الخبيرة الحجز', audience: 'customer' },
  { key: 'reminder', title: 'تذكير قبل الموعد', trigger: 'قبل الموعد بـ 24 ساعة وساعتين — للعميلة والخبيرة', audience: 'both' },
  { key: 'on_the_way', title: 'الخبيرة في الطريق', trigger: 'عند ضغط الخبيرة «أنا في الطريق»', audience: 'customer' },
  {
    key: 'arrival_eta',
    title: 'موعد وصول الخبيرة',
    trigger: 'عند إنهاء الخبيرة خدمة — للعميلة التالية، بوقت الوصول المتوقع',
    audience: 'customer',
  },
  {
    key: 'expert_late',
    title: 'تأخر الخبيرة',
    trigger: 'بعد الموعد بـ 5 دقائق إن لم تضغط الخبيرة «أنا في الطريق» — للعميلة (مع خيارات) وتنبيه للخبيرة',
    audience: 'both',
  },
  { key: 'booking_cancelled', title: 'إلغاء حجز', trigger: 'عند إلغاء خدمة — للطرف الآخر (اعتذار الخبيرة يصل للإدارة فقط)', audience: 'both' },
  { key: 'booking_rescheduled', title: 'تغيير موعد', trigger: 'عند تغيير موعد خدمة — للطرف الآخر', audience: 'both' },
  { key: 'review', title: 'تذكير بالتقييم', trigger: 'بعد انتهاء الخدمة بساعة إن لم تُقيَّم', audience: 'customer' },
  { key: 'warning', title: 'إنذار للخبيرة', trigger: 'عند تسجيل إنذار أو عقوبة من الإدارة، وعند خصم مخالفة من أرباحها', audience: 'expert' },
  { key: 'payout', title: 'نتيجة طلب السحب', trigger: 'عند تحويل الرصيد أو رفض الطلب', audience: 'expert' },
  { key: 'join', title: 'نتيجة طلب الانضمام', trigger: 'عند قبول الطلب أو رفضه أو طلب تعديل', audience: 'customer' },
  { key: 'complaint_reply', title: 'رد على شكوى', trigger: 'عند رد الإدارة على شكوى العميلة، وعند إغلاقها', audience: 'customer' },
  {
    key: 'accept_expired',
    title: 'انتهاء مهلة قبول الحجز',
    trigger: 'عند عدم قبول الخبيرة الحجز خلال المهلة — إلغاء تلقائي واسترداد كامل، للطرفين',
    audience: 'both',
  },
  { key: 'photo_review', title: 'نتيجة مراجعة صور الأعمال', trigger: 'عند اعتماد الإدارة صور أعمال الخبيرة أو رفض صورة منها', audience: 'expert' },
  { key: 'refund', title: 'نتيجة الاسترداد', trigger: 'عند موافقة الموظفة على استرداد أو رفضه أو إتمامه', audience: 'customer' },
  { key: 'account_status', title: 'حالة حساب الخبيرة', trigger: 'عند إيقاف الإدارة حساب الخبيرة أو إعادة تفعيله أو تحويله لغير متاحة', audience: 'expert' },
  {
    key: 'expert_admin_change',
    title: 'تعديل من الإدارة على خدمات الخبيرة',
    trigger: 'عند إضافة الإدارة خدمة لها أو تعديلها أو حذفها أو إخفائها، وعند تعديل بيانات صفحتها',
    audience: 'expert',
  },
  { key: 'points_adjusted', title: 'تعديل نقاط الولاء', trigger: 'عند إضافة الإدارة نقاطاً للعميلة أو خصمها', audience: 'customer' },
] as const;

export type AlertKey = (typeof AUTO_ALERTS)[number]['key'];
export const ALERT_KEYS = AUTO_ALERTS.map((a) => a.key) as [AlertKey, ...AlertKey[]];

export const CAMPAIGN_KIND = 'campaign';

/** Customer campaign audiences; "experts" targets the expert app. */
export const AUDIENCES = ['customers', 'points', 'new', 'experts'] as const;
export type Audience = (typeof AUDIENCES)[number];
/** "عميلات جدد" = signed up within this many days. */
export const NEW_CUSTOMER_DAYS = 30;

/**
 * Where a notification may send the user — in-app screens only (no web URLs: Open Redirect / phishing).
 * Campaign links are checked against the target app; automatic alerts build their own links.
 */
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
export const CUSTOMER_CAMPAIGN_LINK = new RegExp(`^hawaa://(home|orders|loyalty|assistant|join|category/[a-z][a-z0-9-]{1,31}|expert/${UUID})$`);
export const EXPERT_CAMPAIGN_LINK = /^hawaa:\/\/(bookings|services\/new|schedule|wallet|gallery)$/;

export const links = {
  order: (bookingId: string) => `hawaa://orders/${bookingId}`,
  expertBooking: (itemId: string) => `hawaa://expert-bookings/${itemId}`,
  wallet: 'hawaa://wallet',
  /** Expert app: خدماتي / ملفي / معرض الأعمال; customer app: نقاط الولاء. */
  expertServices: 'hawaa://services',
  expertAccount: 'hawaa://account',
  gallery: 'hawaa://gallery',
  loyalty: 'hawaa://loyalty',
  expertHome: 'hawaa://bookings',
  join: 'hawaa://join',
  /** "أكملي بياناتك" screen for a request sent back for changes. */
  joinFix: (requestId: string) => `hawaa://join/fix/${requestId}`,
  support: 'hawaa://support',
  /** A support ticket's conversation (المساعدة والدعم › تذاكري). */
  ticket: (complaintId: string) => `hawaa://support/tickets/${complaintId}`,
};
