import { z } from 'zod';

import { badRequest } from '../common/errors.js';
import type { BannerAudience } from '../generated/prisma/enums.js';
import type { Prisma } from '../generated/prisma/client.js';

/**
 * Where a banner may send the user — an allowlist of in-app screens, never a web URL (Open Redirect / phishing).
 * Customer app: a category's experts, one expert's page, the AI assistant, join-as-expert, loyalty points.
 * Expert app: add a service, weekly hours, wallet, gallery.
 * Both: in-app support (الدعم الفني) and WhatsApp — the only outside target, always wa.me with a number the admins set.
 */
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const CUSTOMER_LINK = new RegExp(`^hawaa://(category/[a-z][a-z0-9-]{1,31}|expert/${UUID}|assistant|join|loyalty|support|whatsapp)$`);
const EXPERT_LINK = /^hawaa:\/\/(services\/new|schedule|wallet|gallery|support|whatsapp)$/;

export const deepLink = z.string().regex(/^hawaa:\/\/[a-z0-9/-]{1,100}$/, 'invalid deep link');

/** Rejects a link the target app can't open, or one pointing at a category / expert that doesn't exist. */
export async function assertBannerLink(tx: Prisma.TransactionClient, audience: BannerAudience, link: string | null | undefined) {
  if (!link) return;
  const ok = audience === 'EXPERT' ? EXPERT_LINK.test(link) : CUSTOMER_LINK.test(link);
  if (!ok) throw badRequest('invalid_link', 'هذا الرابط لا يعمل في التطبيق المختار');
  const category = /^hawaa:\/\/category\/(.+)$/.exec(link)?.[1];
  if (category && !(await tx.category.count({ where: { id: category } }))) throw badRequest('invalid_link', 'القسم غير موجود');
  const expert = /^hawaa:\/\/expert\/(.+)$/.exec(link)?.[1];
  if (expert && !(await tx.expertProfile.count({ where: { userId: expert } }))) throw badRequest('invalid_link', 'الخبيرة غير موجودة');
}

/** A WhatsApp banner needs a number: its own, or the platform's support WhatsApp (الإعدادات › بيانات المنصة والدعم). */
export async function assertWhatsappTarget(tx: Prisma.TransactionClient, phone: string | null | undefined) {
  if (phone) return;
  const s = await tx.platformSettings.findUnique({ where: { id: 1 }, select: { supportWhatsapp: true } });
  if (!s?.supportWhatsapp) throw badRequest('whatsapp_number_required', 'أضيفي رقم واتساب للبنر أو رقم الدعم في الإعدادات');
}

/** City targeting: known city slugs only. */
export async function assertCities(tx: Prisma.TransactionClient, cityIds: string[] | undefined) {
  if (!cityIds?.length) return;
  const unique = [...new Set(cityIds)];
  const found = await tx.city.count({ where: { id: { in: unique } } });
  if (found !== unique.length) throw badRequest('invalid_city', 'مدينة غير معروفة');
}

/** Riyadh calendar day as the UTC-midnight Date Postgres `date` columns expect. */
export const riyadhDayDate = (d: Date) => new Date(new Date(d.getTime() + 3 * 3_600_000).toISOString().slice(0, 10) + 'T00:00:00Z');
