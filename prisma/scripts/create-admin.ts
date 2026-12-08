/**
 * Create (or recover) an admin account from the command line — run it yourself on a trusted machine.
 * The password is typed into a hidden prompt: it never appears on screen, in shell history, in .env or in logs.
 *
 *   npm run admin:create -- --email you@example.com --name "اسمك"
 *   npm run admin:create -- --email you@example.com --name "اسمك" --retire owner@hawaa.sa
 *   npm run admin:create -- --email you@example.com --reset-password        (forgotten password)
 *   npm run admin:create -- --email you@example.com --set-phone 05xxxxxxxx  (recovery phone for «نسيت كلمة المرور»)
 *
 * Options:
 *   --role <id>        owner (default) | ops | accountant | marketing | support
 *   --retire <email>   after creating, SUSPEND that admin and end all its sessions (kept for the audit log)
 *   --reset-password   set a new password for an existing admin, unlock it and end all its sessions
 *   --phone <05…>      recovery phone when creating (the SMS code for «نسيت كلمة المرور» goes here)
 *   --set-phone <05…>  set / change the recovery phone of an existing admin
 */
import 'dotenv/config';

import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';

import { PrismaPg } from '@prisma/adapter-pg';

import { hashPassword, strongPassword } from '../../src/auth/passwords.js';
import { saudiPhone } from '../../src/common/schemas.js';
import { PrismaClient } from '../../src/generated/prisma/client.js';

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const NAME_RE = /^[\p{L}\p{M}' -]{2,60}$/u;

function fail(message: string): never {
  console.error(`\n✖ ${message}\n`);
  process.exit(1);
}

const { values: args } = parseArgs({
  options: {
    email: { type: 'string' },
    name: { type: 'string' },
    role: { type: 'string', default: 'owner' },
    retire: { type: 'string' },
    'reset-password': { type: 'boolean', default: false },
    phone: { type: 'string' },
    'set-phone': { type: 'string' },
  },
  strict: true,
});

const rawEmail = args.email?.trim().toLowerCase();
if (!rawEmail || !EMAIL_RE.test(rawEmail) || rawEmail.length > 254) fail('أدخل بريد صحيح: --email you@example.com');
const email: string = rawEmail;
const retire = args.retire?.trim().toLowerCase();
if (retire && retire === email) fail('--retire لازم يكون حساب مختلف');
const rawPhone = args['set-phone'] ?? args.phone;
const parsedPhone = rawPhone === undefined ? undefined : saudiPhone.safeParse(rawPhone);
if (parsedPhone && !parsedPhone.success) fail('رقم جوال سعودي غير صحيح — مثال: 0512345678');
const phone = parsedPhone?.data;

/** Hidden prompt: nothing typed is echoed. Needs a real terminal (PowerShell, cmd, VS Code terminal). */
function askHidden(question: string): Promise<string> {
  if (!process.stdin.isTTY) {
    fail('شغّل الأمر من PowerShell أو terminal الـ VS Code (Git Bash مش بيخفي كلمة السر — أو استخدم: winpty npm.cmd run admin:create ...)');
  }
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const out = rl as unknown as { _writeToOutput: (s: string) => void };
    let prompted = false;
    out._writeToOutput = (s: string) => {
      if (!prompted) {
        process.stdout.write(s);
        prompted = true;
      }
    };
    rl.question(question, (answer) => {
      rl.close();
      process.stdout.write('\n');
      resolve(answer);
    });
  });
}

async function readNewPassword() {
  for (let attempt = 0; attempt < 3; attempt++) {
    const first = await askHidden('كلمة المرور الجديدة: ');
    const check = strongPassword.safeParse(first);
    if (!check.success) {
      console.error(`  ✖ ${check.error.issues[0]?.message ?? 'كلمة مرور ضعيفة'}`);
      continue;
    }
    if (first.toLowerCase().includes(email.split('@')[0])) {
      console.error('  ✖ كلمة المرور ما ينفعش تحتوي على اسم البريد');
      continue;
    }
    const second = await askHidden('أعد كتابتها للتأكيد: ');
    if (first !== second) {
      console.error('  ✖ الكلمتين مش متطابقين');
      continue;
    }
    return first;
  }
  fail('3 محاولات فاشلة');
}

const url = process.env.DIRECT_DATABASE_URL;
if (!url) fail('DIRECT_DATABASE_URL مش موجود في .env');
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });

async function main() {
  const existing = await prisma.adminUser.findUnique({ where: { email } });

  if (phone) {
    const owner = await prisma.adminUser.findUnique({ where: { phone }, select: { email: true } });
    if (owner && owner.email !== email) fail('الرقم ده مسجّل لأدمن تاني');
  }

  if (args['set-phone']) {
    if (!existing) fail(`مفيش أدمن بالبريد ${email}`);
    await prisma.$transaction([
      prisma.adminUser.update({ where: { id: existing.id }, data: { phone } }),
      prisma.adminPasswordReset.updateMany({ where: { adminId: existing.id, usedAt: null }, data: { usedAt: new Date() } }),
      prisma.auditLog.create({ data: { action: 'recovery_phone_set_cli', area: 'auth', targetType: 'admin', targetId: existing.id } }),
    ]);
    console.log(`
✔ رقم الاستعادة لـ ${email} بقى 0${phone}
`);
    return;
  }

  if (args['reset-password']) {
    if (!existing) fail(`مفيش أدمن بالبريد ${email}`);
    console.log(`\nتغيير كلمة مرور: ${existing.name} <${email}>`);
    const passwordHash = await hashPassword(await readNewPassword());
    await prisma.$transaction([
      prisma.adminUser.update({ where: { id: existing.id }, data: { passwordHash, failedLogins: 0, lockedUntil: null } }),
      prisma.session.updateMany({ where: { adminId: existing.id, revokedAt: null }, data: { revokedAt: new Date(), revokeReason: 'password_reset_cli' } }),
      prisma.auditLog.create({ data: { action: 'password_reset_cli', area: 'auth', targetType: 'admin', targetId: existing.id } }),
    ]);
    console.log('\n✔ تم تغيير كلمة المرور وإنهاء كل الجلسات المفتوحة.\n');
    return;
  }

  if (existing) fail(`يوجد أدمن بالبريد ${email} بالفعل — لتغيير كلمة المرور استخدم --reset-password`);
  const name = args.name?.trim();
  if (!name || !NAME_RE.test(name)) fail('أدخل الاسم: --name "اسمك" (حروف فقط، 2–60)');

  const role = await prisma.adminRole.findUnique({ where: { id: args.role } });
  if (!role) {
    const roles = await prisma.adminRole.findMany({ select: { id: true } });
    fail(`الدور "${args.role}" غير موجود. المتاح: ${roles.map((r) => r.id).join(', ')} — شغّل npm run db:seed لو القائمة فاضية`);
  }
  const retiring = retire ? await prisma.adminUser.findUnique({ where: { email: retire } }) : null;
  if (retire && !retiring) fail(`مفيش أدمن بالبريد ${retire} عشان يتوقف`);

  console.log(`\nإنشاء أدمن: ${name} <${email}> · الدور: ${role.label}${retiring ? ` · وإيقاف ${retire}` : ''}`);
  const passwordHash = await hashPassword(await readNewPassword());

  await prisma.$transaction(async (tx) => {
    const admin = await tx.adminUser.create({ data: { email, phone, name, roleId: role.id, passwordHash } });
    await tx.auditLog.create({ data: { action: 'admin_created_cli', area: 'auth', targetType: 'admin', targetId: admin.id, meta: { role: role.id } } });
    if (retiring) {
      await tx.adminUser.update({ where: { id: retiring.id }, data: { status: 'SUSPENDED' } });
      await tx.session.updateMany({ where: { adminId: retiring.id, revokedAt: null }, data: { revokedAt: new Date(), revokeReason: 'retired_cli' } });
      await tx.auditLog.create({ data: { action: 'admin_retired_cli', area: 'auth', targetType: 'admin', targetId: retiring.id } });
    }
  });

  console.log(`\n✔ تم إنشاء الحساب. ادخل لوحة التحكم بـ ${email}`);
  if (retiring) console.log(`✔ الحساب ${retire} اتوقف وكل جلساته انتهت.`);
  if (process.env.SEED_ADMIN_PASSWORD) console.log('⚠ امسح SEED_ADMIN_PASSWORD من hawaa-api/.env — مبقاش له لازمة.');
  console.log('');
}

main()
  .catch((e: unknown) => fail(e instanceof Error ? e.message : String(e)))
  .finally(() => prisma.$disconnect());
