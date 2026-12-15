import { Controller, Get } from '@nestjs/common';

import { BookingsService } from '../bookings/bookings.service.js';
import { type AdminPrincipal, AdminApi, CurrentAdmin } from '../common/auth-context.js';
import type { AdminPermission } from '../generated/prisma/enums.js';
import { PrismaService } from '../prisma/prisma.service.js';

/**
 * Sidebar counters (عدّاد الأقسام): what is waiting for someone in the dashboard, per page. Each counter needs the
 * permission that can act on it — a section she can't open shows no number. Polled by the dashboard every 30 s.
 */
@AdminApi()
@Controller('admin/nav-counts')
export class AdminNavCountsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly bookings: BookingsService,
  ) {}

  @Get()
  async counts(@CurrentAdmin() admin: AdminPrincipal) {
    const can = (p: AdminPermission) => admin.permissions.includes(p);
    const zero = Promise.resolve(0);

    const [join, servicePhotos, portfolio, declined, overdue, withdrawals, refunds, complaints] = await Promise.all([
      can('JOIN_REQUESTS') ? this.prisma.joinRequest.count({ where: { status: 'PENDING' } }) : zero,
      can('PHOTOS') ? this.prisma.servicePhoto.count({ where: { status: 'PENDING', service: { deletedAt: null } } }) : zero,
      can('PHOTOS') ? this.prisma.storedFile.count({ where: { kind: 'PORTFOLIO', reviewStatus: 'PENDING', ownerId: { not: null } } }) : zero,
      // A service the expert declined waits for the admins to reassign or cancel it.
      can('BOOKINGS')
        ? this.prisma.booking
            .findMany({
              where: { status: { in: ['UPCOMING', 'IN_PROGRESS'] }, items: { some: { status: 'ACTIVE', declinedAt: { not: null } } } },
              select: { id: true },
              take: 5000,
            })
            .then((rows) => rows.map((r) => r.id))
        : Promise.resolve([] as string[]),
      // Appointment over but never closed → the admins complete or cancel it.
      can('BOOKINGS') ? this.bookings.overdueBookingIds() : Promise.resolve([] as string[]),
      can('WITHDRAWALS') ? this.prisma.withdrawal.count({ where: { status: 'PENDING' } }) : zero,
      can('REFUNDS') ? this.prisma.refund.count({ where: { status: 'PENDING_APPROVAL' } }) : zero,
      can('COMPLAINTS') ? this.prisma.complaint.count({ where: { status: 'OPEN' } }) : zero,
    ]);

    return {
      '/join-requests': join,
      '/photos': servicePhotos + portfolio,
      // One booking can be both declined and overdue — count it once.
      '/bookings': new Set([...declined, ...overdue]).size,
      '/payments': withdrawals + refunds,
      '/complaints': complaints,
    };
  }
}
