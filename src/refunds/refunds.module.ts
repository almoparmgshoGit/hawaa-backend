import { Body, Controller, Get, Global, HttpCode, Module, Param, Post, Query } from '@nestjs/common';
import { z } from 'zod';

import { type AdminPrincipal, AdminApi, ClientInfo, CurrentAdmin, RequirePermissions } from '../common/auth-context.js';
import { paginate, pagination, text, uuid } from '../common/schemas.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SettingsService } from '../settings/settings.service.js';
import { allowedDestinations, RefundsService } from './refunds.service.js';

const listSchema = pagination.extend({
  status: z.enum(['PENDING_APPROVAL', 'PROCESSING', 'COMPLETED', 'REJECTED']).optional(),
});
const approveSchema = z.strictObject({
  destination: z.enum(['WALLET', 'ORIGINAL_PAYMENT']),
  /** Partial refund; defaults to the requested amount. */
  amountHalalas: z.number().int().min(1).max(100_000_000).optional(),
  note: text(300).optional(),
});
const rejectSchema = z.strictObject({ note: text(300, 2) });
const completeSchema = z.strictObject({ gatewayRef: text(80, 3) });

/** الاستردادات — staff queue (FINANCE). Approval policy and destinations come from the platform settings. */
@AdminApi()
@RequirePermissions('REFUNDS')
@Controller('admin/refunds')
export class AdminRefundsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly refunds: RefundsService,
    private readonly settings: SettingsService,
  ) {}

  @Get()
  async list(@Query({ schema: listSchema }) q: z.infer<typeof listSchema>) {
    const where: Prisma.RefundWhereInput = { status: q.status };
    const [rows, total, counts, s] = await Promise.all([
      this.prisma.refund.findMany({
        where,
        orderBy: { createdAt: q.status === 'PENDING_APPROVAL' || q.status === 'PROCESSING' ? 'asc' : 'desc' },
        ...paginate(q),
        select: {
          id: true,
          status: true,
          requestedHalalas: true,
          amountHalalas: true,
          destination: true,
          cancelledBy: true,
          reason: true,
          decisionNote: true,
          gatewayRef: true,
          createdAt: true,
          decidedAt: true,
          completedAt: true,
          itemId: true,
          booking: {
            select: {
              id: true,
              number: true,
              customer: { select: { id: true, firstName: true, lastName: true, phone: true } },
              payments: { where: { status: { in: ['PAID', 'REFUNDED'] } }, select: { provider: true, providerRef: true, amountHalalas: true } },
            },
          },
        },
      }),
      this.prisma.refund.count({ where }),
      this.prisma.refund.groupBy({ by: ['status'], _count: { _all: true }, _sum: { requestedHalalas: true } }),
      this.settings.get(),
    ]);
    return {
      items: rows.map((r) => ({ ...r, booking: { ...r.booking, number: `HW-${r.booking.number}` } })),
      total,
      page: q.page,
      pageSize: q.pageSize,
      counts: Object.fromEntries(counts.map((c) => [c.status, { count: c._count._all, requestedHalalas: c._sum.requestedHalalas ?? 0 }])),
      /** What the approve form offers (first = default). */
      destinations: allowedDestinations(s),
      policy: { approval: s.refundApproval, aboveHalalas: s.refundApprovalAboveHalalas },
    };
  }

  @Post(':id/approve')
  @HttpCode(200)
  approve(
    @Param('id', { schema: uuid }) id: string,
    @Body({ schema: approveSchema }) body: z.infer<typeof approveSchema>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    return this.refunds.approve(admin, id, body, client.ip);
  }

  @Post(':id/reject')
  @HttpCode(200)
  reject(
    @Param('id', { schema: uuid }) id: string,
    @Body({ schema: rejectSchema }) body: z.infer<typeof rejectSchema>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    return this.refunds.reject(admin, id, body.note, client.ip);
  }

  /** Original-payment refund executed in the gateway / by bank transfer → confirm with its reference. */
  @Post(':id/complete')
  @HttpCode(200)
  complete(
    @Param('id', { schema: uuid }) id: string,
    @Body({ schema: completeSchema }) body: z.infer<typeof completeSchema>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    return this.refunds.complete(admin, id, body.gatewayRef, client.ip);
  }
}

@Global()
@Module({ controllers: [AdminRefundsController], providers: [RefundsService], exports: [RefundsService] })
export class RefundsModule {}
