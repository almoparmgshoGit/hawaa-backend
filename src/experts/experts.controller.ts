import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';

import { CurrentUser, GuestApi, Roles, type UserPrincipal } from '../common/auth-context.js';
import { dateKey, halalas, longText, pagination, slotKey, slug, socialUrl, text, uuid } from '../common/schemas.js';
import { ExpertSelfService } from './expert-self.service.js';
import { ExpertsService } from './experts.service.js';

// ── Public directory ──────────────────────────────────────────

const listQuery = pagination.extend({ category: slug.optional(), type: uuid.optional(), city: slug.optional() }).strict();
const profileQuery = z.strictObject({ category: slug.optional() });
const availabilityQuery = z.strictObject({
  date: dateKey,
  serviceId: uuid,
  companions: z.coerce.number().int().min(0).max(10).default(0),
  /** Her own slot hold — its time shows as free while she changes it. */
  holdId: uuid.optional(),
});

/** Days with free times from `from` to `to` (default: the last bookable day) — the booking calendar shows only these. */
const availableDaysQuery = z.strictObject({
  serviceId: uuid,
  from: dateKey,
  to: dateKey.optional(),
  companions: z.coerce.number().int().min(0).max(10).default(0),
  holdId: uuid.optional(),
});

@GuestApi()
@Controller('experts')
export class ExpertsController {
  constructor(private readonly experts: ExpertsService) {}

  @Get()
  list(@Query({ schema: listQuery }) q: z.infer<typeof listQuery>) {
    return this.experts.list(q);
  }

  @Get(':id')
  profile(@Param('id', { schema: uuid }) id: string, @Query({ schema: profileQuery }) q: z.infer<typeof profileQuery>) {
    return this.experts.profile(id, q.category);
  }

  @Get(':id/reviews')
  reviews(@Param('id', { schema: uuid }) id: string, @Query({ schema: pagination.strict() }) q: z.infer<typeof pagination>) {
    return this.experts.reviews(id, q);
  }

  @Get(':id/availability')
  availability(@Param('id', { schema: uuid }) id: string, @Query({ schema: availabilityQuery }) q: z.infer<typeof availabilityQuery>) {
    return this.experts.availability(id, q.date, q.serviceId, q.companions, q.holdId);
  }

  @Get(':id/available-days')
  availableDays(@Param('id', { schema: uuid }) id: string, @Query({ schema: availableDaysQuery }) q: z.infer<typeof availableDaysQuery>) {
    return this.experts.availableDays(id, q.serviceId, q.from, q.to, q.companions, q.holdId);
  }
}

// ── Logged-in expert ──────────────────────────────────────────

export { cityFields, experienceYears, serviceCityIds } from './expert-fields.js';
import { experienceYears, serviceCityIds } from './expert-fields.js';

const profileBody = z
  .strictObject({
    displayName: text(60).optional(),
    bio: longText(500).nullable().optional(),
    experience: experienceYears.nullable().optional(),
    /** Older app builds: one city (replaces the list). */
    serviceCityId: slug.optional(),
    serviceCityIds: serviceCityIds.optional(),
    avatarFileId: uuid.nullable().optional(),
    socialUrl: socialUrl.nullable().optional(),
    // SUSPENDED is not accepted here — only admins can suspend.
    status: z.enum(['ACTIVE', 'UNAVAILABLE']).optional(),
  })
  .refine((b) => Object.keys(b).length > 0, 'nothing to update');

/** Same choices as the app's SERVICE_DURATIONS (hawaa-app/src/data/expert.ts). */
export const DURATIONS = [30, 45, 60, 90, 120, 150, 180];

const optionBody = z.strictObject({
  label: text(40),
  description: text(80).optional(),
  priceHalalas: halalas(),
});

const serviceFields = {
  /**
   * The admin-defined service she offers (GET /categories → services). Its category, تصنيف and name are copied from
   * it; picking another one moves / renames her service.
   */
  catalogServiceId: uuid,
  durationMinutes: z.number().int().refine((m) => DURATIONS.includes(m), 'unsupported duration'),
  priceHalalas: halalas(),
  discountHalalas: halalas().nullable().optional(),
  priceFrom: z.boolean().optional(),
  optionsTitle: text(40).nullable().optional(),
  active: z.boolean().optional(),
  options: z.array(optionBody).max(6).optional(),
  /**
   * أسعار الأصناف — required when the category has variants (GET /categories → variants): one price per active
   * variant (the same number for all = one price). Replaces options / priceFrom / optionsTitle / discount.
   */
  variantPrices: z.array(z.strictObject({ variantId: uuid, priceHalalas: halalas() })).max(10).optional(),
  photoFileIds: z.array(uuid).max(10).optional(),
};
const createServiceBody = z.strictObject(serviceFields);
const updateServiceBody = z
  .strictObject(serviceFields)
  .partial()
  .refine((b) => Object.keys(b).length > 0, 'nothing to update');

/** Bookable start times on the grid: 09:00 → 22:00. */
const gridSlot = slotKey.refine((s) => {
  const h = Number(s.slice(0, 2));
  return h >= 9 && h <= 22;
}, 'slot must be between 09:00 and 22:00');
/** Her week: at least one day with at least one start time (to stop taking bookings she sets status UNAVAILABLE). */
const availabilityBody = z.strictObject({
  days: z
    .partialRecord(z.enum(['0', '1', '2', '3', '4', '5', '6']), z.array(gridSlot).max(14))
    .refine((d) => Object.values(d).some((s) => (s?.length ?? 0) > 0), 'اختاري يوماً واحداً على الأقل وموعداً واحداً فيه'),
});

/**
 * إجازة: a date with no new bookings — the whole day (no from/to) or the hours [from, to). `to` may be "23:00"
 * (until the end of the day).
 */
const timeOffBody = z
  .strictObject({
    date: dateKey,
    from: slotKey.optional(),
    to: slotKey.optional(),
    note: text(100).optional(),
  })
  .refine((b) => (b.from === undefined) === (b.to === undefined), 'from and to go together')
  .refine((b) => !b.from || !b.to || b.from < b.to, 'وقت النهاية يجب أن يكون بعد وقت البداية');

/** طريقة استلام المستحقات: bank transfer (IBAN) or STC Pay (mobile). Old clients send {bankName, iban} only → BANK. */
const payoutBody = z.union([
  z.strictObject({
    method: z.literal('BANK').default('BANK'),
    bankName: text(60),
    iban: z
      .string()
      .max(40)
      .transform((s) => s.replace(/\s/g, '').toUpperCase())
      .refine((s) => /^SA\d{22}$/.test(s), 'invalid Saudi IBAN'),
  }),
  z.strictObject({
    method: z.literal('STC_PAY'),
    phone: z
      .string()
      .max(20)
      .transform((s) => s.replace(/[\s-]/g, '').replace(/^(\+?966)/, '0'))
      .refine((s) => /^05\d{8}$/.test(s), 'invalid Saudi mobile'),
  }),
]);

@Roles('EXPERT')
@Controller('expert')
export class ExpertSelfController {
  constructor(private readonly self: ExpertSelfService) {}

  @Get('profile')
  profile(@CurrentUser() user: UserPrincipal) {
    return this.self.getProfile(user.id);
  }

  @Patch('profile')
  updateProfile(@CurrentUser() user: UserPrincipal, @Body({ schema: profileBody }) body: z.infer<typeof profileBody>) {
    return this.self.updateProfile(user.id, body);
  }

  @Get('services')
  services(@CurrentUser() user: UserPrincipal) {
    return this.self.listServices(user.id);
  }

  @Post('services')
  createService(@CurrentUser() user: UserPrincipal, @Body({ schema: createServiceBody }) body: z.infer<typeof createServiceBody>) {
    return this.self.createService(user.id, body);
  }

  @Patch('services/:id')
  updateService(
    @CurrentUser() user: UserPrincipal,
    @Param('id', { schema: uuid }) id: string,
    @Body({ schema: updateServiceBody }) body: z.infer<typeof updateServiceBody>,
  ) {
    return this.self.updateService(user.id, id, body);
  }

  @Delete('services/:id')
  @HttpCode(204)
  async deleteService(@CurrentUser() user: UserPrincipal, @Param('id', { schema: uuid }) id: string) {
    await this.self.deleteService(user.id, id);
  }

  @Get('availability')
  availability(@CurrentUser() user: UserPrincipal) {
    return this.self.getAvailability(user.id);
  }

  @Put('availability')
  setAvailability(@CurrentUser() user: UserPrincipal, @Body({ schema: availabilityBody }) body: z.infer<typeof availabilityBody>) {
    return this.self.setAvailability(user.id, body.days);
  }

  /** عمولة المنصة عليها: the rate, whether she is exempt now (and until when / for how many more), her commission debt. */
  @Get('commission')
  commission(@CurrentUser() user: UserPrincipal) {
    return this.self.commission(user.id);
  }

  @Get('time-off')
  timeOff(@CurrentUser() user: UserPrincipal) {
    return this.self.listTimeOff(user.id);
  }

  @Post('time-off')
  addTimeOff(@CurrentUser() user: UserPrincipal, @Body({ schema: timeOffBody }) body: z.infer<typeof timeOffBody>) {
    return this.self.addTimeOff(user.id, body);
  }

  @Delete('time-off/:id')
  @HttpCode(204)
  async deleteTimeOff(@CurrentUser() user: UserPrincipal, @Param('id', { schema: uuid }) id: string) {
    await this.self.deleteTimeOff(user.id, id);
  }

  /** معرض الأعمال — her PORTFOLIO uploads (upload itself: POST /files?kind=PORTFOLIO). */
  @Get('portfolio')
  portfolio(@CurrentUser() user: UserPrincipal) {
    return this.self.listPortfolio(user.id);
  }

  @Delete('portfolio/:fileId')
  @HttpCode(204)
  async deletePortfolio(@CurrentUser() user: UserPrincipal, @Param('fileId', { schema: uuid }) fileId: string) {
    await this.self.deletePortfolio(user.id, fileId);
  }

  @Get('payout-account')
  payout(@CurrentUser() user: UserPrincipal) {
    return this.self.getPayout(user.id);
  }

  @Put('payout-account')
  setPayout(@CurrentUser() user: UserPrincipal, @Body({ schema: payoutBody }) body: z.infer<typeof payoutBody>) {
    return body.method === 'STC_PAY' ? this.self.setPayoutStcPay(user.id, body.phone) : this.self.setPayout(user.id, body.bankName, body.iban);
  }
}
