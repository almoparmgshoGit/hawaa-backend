import { Body, Controller, Get, HttpCode, Module, Param, Patch, Post } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';

import { CurrentUser, Roles, type UserPrincipal } from '../common/auth-context.js';
import { badRequest, conflict, forbidden, notFound } from '../common/errors.js';
import { latitude, longitude, slug, socialUrl, text, uuid } from '../common/schemas.js';
import { cityFields, experienceYears, serviceCityIds } from '../experts/expert-fields.js';
import { FilesModule } from '../files/files.module.js';
import { FilesService } from '../files/files.service.js';
import { Prisma } from '../generated/prisma/client.js';
import { AdminAlertsService } from '../notifications/admin-alerts.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SettingsService } from '../settings/settings.service.js';
import { hashPassword, userPassword } from '../auth/passwords.js';
import { isJoinField, JOIN_FIELD_KEYS } from './join-fields.js';

const joinBody = z.strictObject({
  cityId: slug,
  /** الحي — no longer asked for (older app builds still send it). */
  address: text(200).optional(),
  latitude: latitude.optional(),
  longitude: longitude.optional(),
  pageName: text(60),
  experience: experienceYears,
  categories: z.array(slug).min(1).max(2),
  /** Older app builds: one city. Newer ones send serviceCityIds (one of the two is required). */
  serviceCityId: slug.optional(),
  serviceCityIds: serviceCityIds.optional(),
  socialUrl,
  socialUrl2: socialUrl.optional(),
  logoFileId: uuid.optional(),
  certificateFileId: uuid.optional(),
});

/** New application: + the password for «دخول الخبيرة» (saved hashed on her account, never on the request). */
const submitBody = joinBody.extend({ password: userPassword.optional() });

/** Every key is optional; which ones she may send depends on the fields the admin asked her to fix. */
const resubmitBody = joinBody.partial().extend({ socialUrl2: socialUrl.nullable().optional() });

/** Her own application — everything she submitted, so the app can prefill the fields she's asked to fix. */
const JOIN_SELECT = {
  id: true,
  status: true,
  cityId: true,
  address: true,
  latitude: true,
  longitude: true,
  pageName: true,
  experience: true,
  categories: true,
  serviceCityId: true,
  serviceCityIds: true,
  socialUrl: true,
  socialUrl2: true,
  logoFileId: true,
  certificateFileId: true,
  rejectReason: true,
  rejectNote: true,
  changeFields: true,
  changeNote: true,
  changesRequestedAt: true,
  revision: true,
  resubmittedAt: true,
  createdAt: true,
  decidedAt: true,
  // Only notes the admin chose to share — internal notes never leave the dashboard.
  notes: { where: { shared: true }, orderBy: { createdAt: 'asc' }, take: 50, select: { id: true, text: true, createdAt: true } },
} as const;

/** "انضمي كخبيرة" — a customer applies; an admin approves (admin module). Status/decision fields are never client-writable. */
@Controller('join-requests')
export class JoinController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly files: FilesService,
    private readonly adminAlerts: AdminAlertsService,
  ) {}

  @Roles('CUSTOMER')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post()
  async submit(@CurrentUser() user: UserPrincipal, @Body({ schema: submitBody }) { password, ...body }: z.infer<typeof submitBody>) {
    if (!(await this.settings.get()).acceptExpertApplications) {
      throw forbidden('applications_closed', 'استقبال طلبات الانضمام متوقف حالياً');
    }
    const categories = [...new Set(body.categories)];
    const { serviceCityId, serviceCityIds: cityIds, address, ...rest } = body;
    const cities = cityIds ?? (serviceCityId ? [serviceCityId] : []);
    if (!cities.length) throw badRequest('missing_field', 'اختاري مدينة واحدة على الأقل لتقديم الخدمة');
    const data = { ...rest, ...cityFields(cities), address: address ?? '', categories };
    await this.assertRefs(user.id, data);

    const passwordHash = password ? await hashPassword(password) : undefined;
    try {
      const created = await this.prisma.$transaction(async (tx) => {
        // pendingKey is unique → a second pending request for the same user fails even under concurrency.
        const req = await tx.joinRequest.create({ data: { ...data, userId: user.id, pendingKey: user.id }, select: JOIN_SELECT });
        if (passwordHash) {
          await tx.user.update({ where: { id: user.id }, data: { passwordHash, passwordFailures: 0, passwordLockedUntil: null } });
        }
        // Signed up from «انضمي كخبيرة» (the app skips the customer name form): her name = «اسمك على الصفحة».
        const [first, ...last] = body.pageName.trim().split(/\s+/);
        await tx.user.updateMany({ where: { id: user.id, firstName: null }, data: { firstName: first, lastName: last.join(' ') || null } });
        return req;
      });
      this.adminAlerts.fire('joinNew', async () => [
        {
          kind: 'join_new',
          title: 'طلب انضمام جديد',
          body: `${body.pageName} تقدمت للانضمام كخبيرة`,
          href: `/join-requests?status=pending&selected=${created.id}`,
          dedupeKey: `join_new:${created.id}`,
        },
      ]);
      return created;
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw conflict('join_pending', 'لديكِ طلب انضمام قيد المراجعة');
      }
      throw e;
    }
  }

  /**
   * Resubmit after طلب تعديل: only the keys of the requested field groups are accepted (anything else → 400),
   * every requested group must be filled, and the request goes back to PENDING (compare-and-set).
   */
  @Roles('CUSTOMER')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Patch(':id')
  @HttpCode(200)
  async resubmit(
    @Param('id', { schema: uuid }) id: string,
    @CurrentUser() user: UserPrincipal,
    @Body({ schema: resubmitBody }) input: z.infer<typeof resubmitBody>,
  ) {
    // One city (older app builds) → the list; both columns are written below.
    const { serviceCityId, ...body } = input;
    if (serviceCityId && !body.serviceCityIds) body.serviceCityIds = [serviceCityId];
    // Ownership in the WHERE → someone else's request is a 404, not a 403.
    const req = await this.prisma.joinRequest.findFirst({ where: { id, userId: user.id }, select: { status: true, changeFields: true } });
    if (!req) throw notFound();
    if (req.status !== 'CHANGES_REQUESTED') throw conflict('not_editable', 'لا يمكن تعديل الطلب في حالته الحالية');

    const fields = req.changeFields.filter(isJoinField);
    const allowed = new Set(fields.flatMap((f) => JOIN_FIELD_KEYS[f].keys));
    const sent = Object.keys(body).filter((k) => body[k as keyof typeof body] !== undefined);
    if (sent.some((k) => !allowed.has(k))) throw badRequest('field_locked', 'يمكنك تعديل الحقول المطلوبة فقط');
    const missing = fields.flatMap((f) => JOIN_FIELD_KEYS[f].required).filter((k) => body[k as keyof typeof body] == null);
    if (missing.length) throw badRequest('missing_field', 'أكملي كل الحقول المطلوب تعديلها');

    const categories = body.categories ? [...new Set(body.categories)] : undefined;
    const cities = body.serviceCityIds ? cityFields(body.serviceCityIds) : {};
    await this.assertRefs(user.id, { ...body, ...cities, categories });

    const updated = await this.prisma.joinRequest.updateMany({
      where: { id, userId: user.id, status: 'CHANGES_REQUESTED' },
      data: {
        ...body,
        ...cities,
        categories,
        status: 'PENDING',
        revision: { increment: 1 },
        resubmittedAt: new Date(),
      },
    });
    if (updated.count !== 1) throw conflict('not_editable', 'لا يمكن تعديل الطلب في حالته الحالية');
    this.adminAlerts.fire('joinResubmitted', async () => {
      const r = await this.prisma.joinRequest.findUniqueOrThrow({ where: { id }, select: { pageName: true, revision: true } });
      return [
        {
          kind: 'join_resubmitted',
          title: 'تم تعديل طلب انضمام',
          body: `${r.pageName} أكملت التعديلات المطلوبة — الطلب بانتظار المراجعة`,
          href: `/join-requests?status=pending&selected=${id}`,
          dedupeKey: `join_resubmitted:${id}:${r.revision}`,
        },
      ];
    });
    return this.prisma.joinRequest.findUniqueOrThrow({ where: { id }, select: JOIN_SELECT });
  }

  /** Cities/categories must be enabled and uploaded files must be hers (only the keys that are present). */
  private async assertRefs(
    userId: string,
    b: { cityId?: string; serviceCityIds?: string[]; categories?: string[]; logoFileId?: string | null; certificateFileId?: string | null },
  ) {
    const cityIds = [...new Set([b.cityId, ...(b.serviceCityIds ?? [])].filter((x): x is string => !!x))];
    const [cities, cats] = await Promise.all([
      cityIds.length ? this.prisma.city.count({ where: { id: { in: cityIds }, enabled: true } }) : 0,
      b.categories ? this.prisma.category.count({ where: { id: { in: b.categories }, active: true } }) : 0,
    ]);
    if (cities !== cityIds.length) throw badRequest('invalid_city', 'المدينة غير متاحة');
    if (b.categories && cats !== b.categories.length) throw badRequest('invalid_category', 'القسم غير متاح');
    if (b.logoFileId) await this.files.assertOwnedFile(b.logoFileId, userId, ['AVATAR']);
    if (b.certificateFileId) await this.files.assertOwnedFile(b.certificateFileId, userId, ['CERTIFICATE']);
  }

  @Get('mine')
  mine(@CurrentUser() user: UserPrincipal) {
    return this.prisma.joinRequest.findMany({
      where: { userId: user.id },
      orderBy: { createdAt: 'desc' },
      take: 20,
      select: JOIN_SELECT,
    });
  }
}

@Module({ imports: [FilesModule], controllers: [JoinController] })
export class JoinModule {}
