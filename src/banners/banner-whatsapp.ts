import type { PrismaService } from '../prisma/prisma.service.js';

/**
 * Variables an admin can put in a WhatsApp banner's message (البنرات › واتساب). Filled for the person who taps it;
 * unknown ones stay as typed, missing values become "—". Keep in sync with hawaa-admin lib/banners.ts › WA_VARIABLES.
 */
export const WA_VARIABLES = [
  '{الاسم}',
  '{الجوال}',
  '{المدينة}',
  '{الأقسام}',
  '{رقم_الحساب}',
  '{عنوان_البنر}',
] as const;

type BannerWa = { title: string; whatsappPhone: string | null; whatsappMessage: string | null };

/** 05xxxxxxxx → 9665xxxxxxxx (wa.me wants international digits). */
const intl = (phone: string) => `966${phone.slice(1)}`;
/** +9665xxxxxxxx (how phones are stored) → 05xxxxxxxx for reading. */
const local = (phone: string) => (phone.startsWith('+966') ? `0${phone.slice(4)}` : phone);

/** wa.me link with the banner's message filled in for this user (guest: name/phone "—"). null = no number anywhere. */
export async function whatsappLink(prisma: PrismaService, banner: BannerWa, userId: string | null) {
  const settings = await prisma.platformSettings.findUnique({ where: { id: 1 }, select: { supportWhatsapp: true } });
  const phone = banner.whatsappPhone || settings?.supportWhatsapp;
  if (!phone) return null;

  const values: Record<string, string> = { '{عنوان_البنر}': banner.title };
  if (userId) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        phone: true,
        firstName: true,
        lastName: true,
        city: { select: { nameAr: true } },
        expert: { select: { displayName: true, serviceCityIds: true, services: { where: { deletedAt: null }, select: { category: { select: { nameAr: true } } } } } },
      },
    });
    if (user) {
      const expert = user.expert;
      const cityIds = expert?.serviceCityIds ?? [];
      const cities = cityIds.length ? await prisma.city.findMany({ where: { id: { in: cityIds } }, select: { nameAr: true } }) : [];
      values['{الاسم}'] = expert?.displayName || [user.firstName, user.lastName].filter(Boolean).join(' ');
      values['{الجوال}'] = local(user.phone);
      values['{المدينة}'] = cities.map((c) => c.nameAr).join('، ') || user.city?.nameAr || '';
      values['{الأقسام}'] = [...new Set(expert?.services.map((s) => s.category.nameAr) ?? [])].join('، ');
      values['{رقم_الحساب}'] = user.id.slice(0, 8).toUpperCase();
    }
  }
  const text = (banner.whatsappMessage ?? '').replace(/\{[^{}\n]{1,30}\}/g, (v) =>
    (WA_VARIABLES as readonly string[]).includes(v) ? values[v] || '—' : v,
  );
  return `https://wa.me/${intl(phone)}${text.trim() ? `?text=${encodeURIComponent(text.trim())}` : ''}`;
}
