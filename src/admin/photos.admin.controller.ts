import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { z } from 'zod';

import { AuditService } from '../common/audit.service.js';
import { type AdminPrincipal, AdminApi, ClientInfo, CurrentAdmin, RequirePermissions } from '../common/auth-context.js';
import { conflict, notFound } from '../common/errors.js';
import { paginate, pagination, text, uuid } from '../common/schemas.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { PrismaService } from '../prisma/prisma.service.js';

const listSchema = pagination.extend({
  status: z.enum(['PENDING', 'APPROVED', 'REJECTED']).default('PENDING'),
  expertId: uuid.optional(),
});
const approveSchema = z.strictObject({ ids: z.array(uuid).min(1).max(100) });
const rejectSchema = z.strictObject({ reason: text(200, 2) });

/**
 * مراجعة صور الأعمال — work photos experts attach to their services reach customers only after approval
 * (requirements §10). Decisions are compare-and-set on PENDING (two admins can't decide the same photo twice) and audited.
 */
@AdminApi()
@RequirePermissions('PHOTOS')
@Controller('admin/photos')
export class AdminPhotosController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
  ) {}

  @Get()
  async list(@Query({ schema: listSchema }) q: z.infer<typeof listSchema>) {
    const where = { status: q.status, service: { deletedAt: null, ...(q.expertId ? { expertId: q.expertId } : {}) } };
    const [rows, total, pending] = await Promise.all([
      this.prisma.servicePhoto.findMany({
        where,
        // Oldest first while waiting (fair queue); newest first in the history tabs.
        orderBy: { createdAt: q.status === 'PENDING' ? 'asc' : 'desc' },
        ...paginate(q),
        select: {
          id: true,
          fileId: true,
          status: true,
          rejectReason: true,
          createdAt: true,
          reviewedAt: true,
          service: { select: { id: true, name: true, categoryId: true, expert: { select: { userId: true, displayName: true, avatarFileId: true } } } },
        },
      }),
      this.prisma.servicePhoto.count({ where }),
      this.prisma.servicePhoto.count({ where: { status: 'PENDING', service: { deletedAt: null } } }),
    ]);
    return {
      pendingCount: pending,
      total,
      items: rows.map(({ service, ...p }) => ({
        ...p,
        serviceId: service.id,
        serviceName: service.name,
        categoryId: service.categoryId,
        expert: { id: service.expert.userId, name: service.expert.displayName, avatarFileId: service.expert.avatarFileId },
      })),
    };
  }

  /** Approve one or many (bulk from the queue). Already-decided photos are skipped, not re-decided. */
  @Post('approve')
  @HttpCode(200)
  async approve(
    @Body({ schema: approveSchema }) body: z.infer<typeof approveSchema>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    const ids = [...new Set(body.ids)];
    const approved = await this.prisma.$transaction(async (tx) => {
      const res = await tx.servicePhoto.updateMany({
        where: { id: { in: ids }, status: 'PENDING' },
        data: { status: 'APPROVED', reviewedAt: new Date(), reviewedById: admin.id, rejectReason: null },
      });
      await this.audit.log(admin, { action: 'photos_approved', area: 'experts', targetType: 'service_photo', meta: { ids, approved: res.count }, ip: client.ip }, tx);
      return res.count;
    });
    return { approved, skipped: ids.length - approved };
  }

  /** Reject with a reason (shown to the expert). An approved photo can also be taken down this way. */
  @Post(':id/reject')
  @HttpCode(200)
  async reject(
    @Param('id', { schema: uuid }) id: string,
    @Body({ schema: rejectSchema }) body: z.infer<typeof rejectSchema>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    const photo = await this.prisma.servicePhoto.findUnique({
      where: { id },
      select: { status: true, service: { select: { name: true, expertId: true } } },
    });
    if (!photo) throw notFound();
    await this.prisma.$transaction(async (tx) => {
      const res = await tx.servicePhoto.updateMany({
        where: { id, status: { in: ['PENDING', 'APPROVED'] } },
        data: { status: 'REJECTED', rejectReason: body.reason, reviewedAt: new Date(), reviewedById: admin.id },
      });
      if (res.count !== 1) throw conflict('already_decided', 'تمت مراجعة هذه الصورة من قبل');
      await this.audit.log(
        admin,
        { action: 'photo_rejected', area: 'experts', targetType: 'service_photo', targetId: id, meta: { reason: body.reason, was: photo.status }, ip: client.ip },
        tx,
      );
    });
    this.notifications.photoRejected(photo.service.expertId, photo.service.name, body.reason);
    return { id, status: 'REJECTED' };
  }
}
