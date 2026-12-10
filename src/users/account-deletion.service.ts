import { Injectable, Logger } from '@nestjs/common';

import { AuditService } from '../common/audit.service.js';
import { conflict } from '../common/errors.js';
import { FilesService } from '../files/files.service.js';
import { PrismaService } from '../prisma/prisma.service.js';

const LIVE_BOOKING = ['PENDING_PAYMENT', 'UPCOMING', 'IN_PROGRESS'] as const;

/**
 * حذف الحساب (requirements §3.22, §10; App Store 5.1.1(v)). The owner deletes her own account:
 *  - personal data is wiped (name, phone, addresses, profile, IBAN, uploaded files, inbox, devices);
 *  - bookings, payments, wallet ledger, reviews and complaints stay as anonymous records (financial/legal duty);
 *  - the phone is released, so the same number can register again as a new, empty account;
 *  - every session ends immediately.
 * Refused while something is still in progress (live booking, pending withdrawal, expert balance to pay out),
 * so nobody is left with an appointment or money in limbo.
 */
@Injectable()
export class AccountDeletionService {
  private readonly logger = new Logger('AccountDeletion');

  constructor(
    private readonly prisma: PrismaService,
    private readonly files: FilesService,
    private readonly audit: AuditService,
  ) {}

  /** What blocks deletion right now (the app shows it before asking to confirm). */
  async blockers(userId: string) {
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { role: true, walletBalance: true, expert: { select: { userId: true } } },
    });
    const [customerLive, expertLive, pendingWithdrawals] = await Promise.all([
      this.prisma.booking.count({ where: { customerId: userId, status: { in: [...LIVE_BOOKING] }, items: { some: { status: 'ACTIVE' } } } }),
      user.expert
        ? this.prisma.bookingItem.count({ where: { expertId: userId, status: 'ACTIVE', booking: { status: { in: [...LIVE_BOOKING] } } } })
        : 0,
      user.expert ? this.prisma.withdrawal.count({ where: { expertId: userId, status: 'PENDING' } }) : 0,
    ]);
    const list: { code: string; message: string }[] = [];
    if (customerLive) list.push({ code: 'live_bookings', message: 'لديك حجوزات قائمة — ألغيها أو انتظري انتهاءها أولاً' });
    if (expertLive) list.push({ code: 'expert_live_bookings', message: 'لديك مواعيد قائمة مع عميلات — أنهيها أو اعتذري عنها أولاً' });
    if (pendingWithdrawals) list.push({ code: 'pending_withdrawal', message: 'لديك طلب سحب قيد المراجعة' });
    const openRefunds = await this.prisma.refund.count({ where: { customerId: userId, status: { in: ['PENDING_APPROVAL', 'PROCESSING'] } } });
    if (openRefunds) list.push({ code: 'pending_refund', message: 'لديك استرداد قيد المعالجة — انتظري إتمامه أولاً' });
    if (user.expert && user.walletBalance > 0) list.push({ code: 'expert_balance', message: 'لديك رصيد مستحق — اطلبي سحبه أولاً' });
    return {
      blockers: list,
      /** Customer credit (refunds) is lost on deletion — the app asks her to confirm it explicitly. */
      walletBalanceHalalas: user.expert ? 0 : user.walletBalance,
    };
  }

  async delete(userId: string, opts: { forfeitWallet: boolean; reason?: string; ip: string | null }) {
    const check = await this.blockers(userId);
    if (check.blockers.length) throw conflict(check.blockers[0].code, check.blockers[0].message);
    if (check.walletBalanceHalalas > 0 && !opts.forfeitWallet) {
      throw conflict('wallet_balance', 'لديك رصيد في المحفظة سيُفقد عند حذف الحساب — استخدميه في حجز أو أكّدي الحذف');
    }

    const now = new Date();
    const summary = await this.prisma.$transaction(async (tx) => {
      // Lock the user row: a booking/withdrawal racing this request either lands first (and the re-check fails) or after (and fails on the deleted account).
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId}::uuid FOR UPDATE`;
      const user = await tx.user.findUniqueOrThrow({
        where: { id: userId },
        select: { phone: true, role: true, deletedAt: true, walletBalance: true, loyaltyPoints: true, expert: { select: { userId: true } } },
      });
      if (user.deletedAt) throw conflict('already_deleted', 'تم حذف الحساب من قبل');
      const live = await tx.booking.count({ where: { customerId: userId, status: { in: [...LIVE_BOOKING] }, items: { some: { status: 'ACTIVE' } } } });
      const expertLive = user.expert
        ? await tx.bookingItem.count({ where: { expertId: userId, status: 'ACTIVE', booking: { status: { in: [...LIVE_BOOKING] } } } })
        : 0;
      if (live || expertLive) throw conflict('live_bookings', 'لديك حجوزات قائمة — ألغيها أو انتظري انتهاءها أولاً');

      await tx.user.update({
        where: { id: userId },
        data: {
          // Unique placeholder → the real number is free to sign up again.
          phone: `deleted:${userId}`,
          referralCode: null,
          firstName: null,
          lastName: null,
          cityId: null,
          passwordHash: null,
          status: 'BLOCKED',
          deletedAt: now,
          walletBalance: 0,
          loyaltyPoints: 0,
        },
      });
      await tx.session.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: now, revokeReason: 'account_deleted' } });
      await tx.otpChallenge.deleteMany({ where: { phone: user.phone } });
      await tx.pushToken.deleteMany({ where: { userId } });
      await tx.notification.deleteMany({ where: { userId } });
      // Past bookings keep the district (statistics) but not the street or the map pin.
      await tx.booking.updateMany({ where: { customerId: userId }, data: { addressStreet: '', latitude: null, longitude: null } });
      await tx.joinRequest.updateMany({
        where: { userId },
        data: { address: '', latitude: null, longitude: null, socialUrl: '', socialUrl2: null, logoFileId: null, certificateFileId: null, pendingKey: null },
      });
      if (user.expert) {
        await tx.expertProfile.update({
          where: { userId },
          data: {
            displayName: 'حساب محذوف',
            bio: null,
            experience: null,
            socialUrl: null,
            avatarFileId: null,
            payoutBankName: null,
            payoutIbanEnc: null,
            payoutIbanLast4: null,
            status: 'SUSPENDED',
          },
        });
        await tx.expertService.updateMany({ where: { expertId: userId, deletedAt: null }, data: { deletedAt: now, active: false } });
        await tx.availability.deleteMany({ where: { expertId: userId } });
        await tx.expertTimeOff.deleteMany({ where: { expertId: userId } });
        await tx.slotLock.deleteMany({ where: { expertId: userId } });
      }
      await this.audit.log(
        null,
        {
          action: 'account_deleted',
          area: user.expert ? 'experts' : 'customers',
          targetType: 'user',
          targetId: userId,
          meta: { role: user.role, forfeitedWalletHalalas: user.walletBalance, forfeitedPoints: user.loyaltyPoints, reason: opts.reason ?? null },
          ip: opts.ip,
        },
        tx,
      );
      return { expert: !!user.expert };
    });

    // Bytes last (outside the transaction): a failure here leaves orphan files, never a half-deleted account.
    const purged = await this.files.purgeOwner(userId).catch((e: Error) => {
      this.logger.error(`file purge failed for ${userId}: ${e.message}`);
      return 0;
    });
    return { ok: true, expert: summary.expert, filesRemoved: purged };
  }
}
