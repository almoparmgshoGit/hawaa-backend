/**
 * Idempotent seed: platform settings, cities, categories, admin roles and the first owner account.
 * Run with `npm run db:seed`. Never overwrites an existing admin's password.
 */
import 'dotenv/config';

import { PrismaPg } from '@prisma/adapter-pg';
import argon2 from 'argon2';

import { PrismaClient } from '../src/generated/prisma/client.js';
import { AdminPermission as AdminPermissionEnum } from '../src/generated/prisma/enums.js';
import type { AdminPermission } from '../src/generated/prisma/enums.js';

const url = process.env.DIRECT_DATABASE_URL;
if (!url) throw new Error('DIRECT_DATABASE_URL is not set');

const email = process.env.SEED_ADMIN_EMAIL?.trim().toLowerCase();
const password = process.env.SEED_ADMIN_PASSWORD ?? '';
// Both optional; if given they must be valid.
if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error('SEED_ADMIN_EMAIL is invalid');
if (password && password.length < 12) throw new Error('SEED_ADMIN_PASSWORD is shorter than 12 characters');

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });

const cities = [
  ['khobar', 'الخبر'],
  ['dammam', 'الدمام'],
  ['dhahran', 'الظهران'],
  ['qatif', 'القطيف'],
  ['ahsa', 'الأحساء'],
  ['jubail', 'الجبيل'],
] as const;

const categories: [string, string, string | null][] = [
  ['makeup', 'مكياج', 'عدد المرافقات للمكياج'],
  ['hair', 'شعر', 'عدد المرافقات لتصفيف الشعر'],
  ['skin', 'بشرة', null],
  ['nails', 'أظافر', null],
  ['spa', 'سبا', null],
  ['bridal', 'عرائس', null],
];

const ALL = Object.values(AdminPermissionEnum);
const roles: { id: string; label: string; permissions: AdminPermission[]; locked?: boolean }[] = [
  { id: 'owner', label: 'مدير النظام', permissions: ALL, locked: true },
  { id: 'ops', label: 'مشرفة عمليات', permissions: ['CITIES', 'EXPERTS', 'JOIN_REQUESTS', 'PHOTOS', 'PENALTIES', 'BOOKINGS', 'CUSTOMERS', 'COMPLAINTS', 'REVIEWS', 'LOYALTY'] },
  { id: 'accountant', label: 'محاسب', permissions: ['BOOKINGS', 'FINANCE', 'WITHDRAWALS', 'REFUNDS'] },
  { id: 'marketing', label: 'تسويق', permissions: ['CONTENT', 'NOTIFICATIONS', 'COUPONS', 'CUSTOMERS', 'COMPLAINTS', 'REVIEWS', 'LOYALTY'] },
  { id: 'support', label: 'خدمة العملاء', permissions: ['CUSTOMERS', 'COMPLAINTS', 'REVIEWS', 'LOYALTY', 'BOOKINGS'] },
];

async function main() {
  await prisma.platformSettings.upsert({ where: { id: 1 }, update: {}, create: { id: 1 } });

  await prisma.region.upsert({ where: { id: 'eastern' }, update: {}, create: { id: 'eastern', nameAr: 'المنطقة الشرقية' } });
  for (const [i, [id, nameAr]] of cities.entries()) {
    await prisma.city.upsert({ where: { id }, update: {}, create: { id, nameAr, regionId: 'eastern', sortOrder: i } });
  }
  for (const [i, [id, nameAr, companionsLabel]] of categories.entries()) {
    await prisma.category.upsert({ where: { id }, update: {}, create: { id, nameAr, companionsLabel, sortOrder: i } });
  }
  for (const role of roles) {
    // The owner role is always reset to full, locked permissions; other roles keep admin edits.
    await prisma.adminRole.upsert({
      where: { id: role.id },
      update: role.locked ? { permissions: role.permissions, locked: true } : {},
      create: { id: role.id, label: role.label, permissions: role.permissions, locked: role.locked ?? false },
    });
  }

  // The first owner is optional: once real admins exist (npm run admin:create), the seed only refreshes reference data.
  const anyAdmin = await prisma.adminUser.count();
  const existing = email ? await prisma.adminUser.findUnique({ where: { email } }) : null;
  if (!email || !password) {
    console.log(anyAdmin ? 'Admins already exist — no seed owner needed.' : 'No admin yet: run npm run admin:create -- --email … --name …');
  } else if (existing) {
    console.log(`Owner ${email} already exists — password left unchanged.`);
  } else {
    const passwordHash = await argon2.hash(password, { type: argon2.argon2id, memoryCost: 19_456, timeCost: 2, parallelism: 1 });
    await prisma.adminUser.create({ data: { email, name: 'مالك المنصة', roleId: 'owner', passwordHash } });
    console.log(`Owner ${email} created. Remove SEED_ADMIN_PASSWORD from .env now.`);
  }
  console.log(`Seeded: settings, ${cities.length} cities, ${categories.length} categories, ${roles.length} roles.`);
}

main()
  .catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
