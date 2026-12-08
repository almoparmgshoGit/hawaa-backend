import { Body, Controller, Delete, Get, HttpCode, Module, Patch, Post, Query } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';

import { ClientInfo, CurrentUser, type UserPrincipal } from '../common/auth-context.js';
import { badRequest } from '../common/errors.js';
import { personName, slug, text } from '../common/schemas.js';
import { FilesModule } from '../files/files.module.js';
import { LoyaltyService } from '../loyalty/loyalty.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SettingsService } from '../settings/settings.service.js';
import { AccountDeletionService } from './account-deletion.service.js';

const ME_SELECT = {
  id: true,
  phone: true,
  firstName: true,
  lastName: true,
  cityId: true,
  role: true,
  walletBalance: true,
  loyaltyPoints: true,
} as const;

/** Only these fields are writable by the user — role, status, balances are never accepted (Mass Assignment). */
const updateMeSchema = z
  .strictObject({ firstName: personName.optional(), lastName: personName.optional(), cityId: slug.optional() })
  .refine((b) => Object.keys(b).length > 0, 'nothing to update');

const pointsQuery = z.object({
  page: z.coerce.number().int().min(1).max(1000).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(30),
});

/** `confirm: true` is required so a stray DELETE can't remove an account. */
const applyCodeSchema = z.strictObject({ code: z.string().trim().toUpperCase().regex(/^[A-Z0-9]{5,12}$/, 'كود غير صحيح') });

const deleteMeSchema = z.strictObject({
  confirm: z.literal(true),
  forfeitWallet: z.boolean().optional(),
  reason: text(300).optional(),
});

@Controller('me')
export class MeController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly loyalty: LoyaltyService,
    private readonly deletion: AccountDeletionService,
  ) {}

  /** Before «حذف الحساب»: what blocks it, and the wallet credit she would lose. */
  @Get('deletion')
  deletionCheck(@CurrentUser() user: UserPrincipal) {
    return this.deletion.blockers(user.id);
  }

  /** Deletes her own account (irreversible). Sessions end; the app signs out on success. */
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Delete()
  @HttpCode(200)
  deleteAccount(
    @CurrentUser() user: UserPrincipal,
    @Body({ schema: deleteMeSchema }) body: z.infer<typeof deleteMeSchema>,
    @ClientInfo() client: ClientInfo,
  ) {
    return this.deletion.delete(user.id, { forfeitWallet: body.forfeitWallet ?? false, reason: body.reason, ip: client.ip });
  }

  @Get()
  me(@CurrentUser() user: UserPrincipal) {
    return this.prisma.user.findUniqueOrThrow({ where: { id: user.id }, select: ME_SELECT });
  }

  @Patch()
  async update(@CurrentUser() user: UserPrincipal, @Body({ schema: updateMeSchema }) body: z.infer<typeof updateMeSchema>) {
    if (body.cityId) {
      const city = await this.prisma.city.findFirst({ where: { id: body.cityId, enabled: true }, select: { id: true } });
      if (!city) throw badRequest('invalid_city', 'المدينة غير متاحة');
    }
    return this.prisma.$transaction(async (tx) => {
      const before = await tx.user.findUniqueOrThrow({ where: { id: user.id }, select: { firstName: true, role: true } });
      const updated = await tx.user.update({ where: { id: user.id }, data: body, select: ME_SELECT });
      // First time her name is saved → "إكمال الملف الشخصي" earning methods (once per customer per rule).
      if (!before.firstName && updated.firstName && before.role === 'CUSTOMER') {
        await this.loyalty.award(tx, { trigger: 'PROFILE_COMPLETED', userId: user.id, ref: user.id });
        return tx.user.findUniqueOrThrow({ where: { id: user.id }, select: ME_SELECT });
      }
      return updated;
    });
  }

  @Get('wallet')
  async wallet(@CurrentUser() user: UserPrincipal) {
    const [me, transactions] = await Promise.all([
      this.prisma.user.findUniqueOrThrow({ where: { id: user.id }, select: { walletBalance: true } }),
      this.prisma.walletTxn.findMany({
        where: { userId: user.id },
        orderBy: { createdAt: 'desc' },
        take: 50,
        select: { id: true, kind: true, amountHalalas: true, note: true, createdAt: true },
      }),
    ]);
    return { balanceHalalas: me.walletBalance, transactions };
  }

  /** ادعي صديقاتك: her invite code, the referral methods in force and her results. */
  @Get('referral')
  referral(@CurrentUser() user: UserPrincipal) {
    return this.loyalty.referralSummary(user.id);
  }

  /** A new customer enters a friend's invite code (once, before her first booking). */
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('referral/apply')
  @HttpCode(200)
  applyReferral(@CurrentUser() user: UserPrincipal, @Body({ schema: applyCodeSchema }) body: z.infer<typeof applyCodeSchema>) {
    return this.loyalty.applyAppCode(user.id, body.code);
  }

  /** نقاط الولاء: balance, the rules in force (shown to the customer), points expiring soon, and the history. */
  @Get('points')
  async points(@CurrentUser() user: UserPrincipal, @Query({ schema: pointsQuery }) q: z.infer<typeof pointsQuery>) {
    await this.loyalty.expireUser(user.id); // lazy: due lots expire before the balance is shown
    const s = await this.settings.get();
    const soon = new Date(Date.now() + 30 * 86_400_000);
    const [me, expiring, items, total, ways] = await Promise.all([
      this.prisma.user.findUniqueOrThrow({ where: { id: user.id }, select: { loyaltyPoints: true } }),
      this.prisma.pointsTxn.aggregate({
        where: { userId: user.id, remaining: { gt: 0 }, expiresAt: { gt: new Date(), lte: soon } },
        _sum: { remaining: true },
        _min: { expiresAt: true },
      }),
      this.prisma.pointsTxn.findMany({
        where: { userId: user.id },
        orderBy: { createdAt: 'desc' },
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
        select: { id: true, kind: true, points: true, balanceAfter: true, note: true, expiresAt: true, createdAt: true, booking: { select: { number: true } } },
      }),
      this.prisma.pointsTxn.count({ where: { userId: user.id } }),
      this.loyalty.activeRules(),
    ]);
    return {
      balance: me.loyaltyPoints,
      valueHalalas: this.loyalty.valueOf(me.loyaltyPoints, s),
      expiringSoon: expiring._sum.remaining ? { points: expiring._sum.remaining, at: expiring._min.expiresAt } : null,
      rules: {
        enabled: s.loyaltyEnabled,
        redeemPoints: s.pointsRedeemPoints,
        redeemHalalas: s.pointsRedeemHalalas,
        minRedeem: s.pointsMinRedeem,
        maxDiscountPct: s.pointsMaxDiscountPct,
        validityMonths: s.pointsValidityMonths,
      },
      /** طرق كسب النقاط — exactly the methods the admin has switched on. */
      ways: s.loyaltyEnabled ? ways.map((w) => ({ id: w.id, name: w.name, description: w.description })) : [],
      items: items.map(({ booking, ...t }) => ({ ...t, bookingNumber: booking ? `HW-${booking.number}` : null })),
      total,
      page: q.page,
      pageSize: q.pageSize,
    };
  }
}

@Module({ imports: [FilesModule], controllers: [MeController], providers: [AccountDeletionService] })
export class UsersModule {}
