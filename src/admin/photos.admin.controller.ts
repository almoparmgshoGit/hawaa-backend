import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { z } from 'zod';

import { AuditService } from '../common/audit.service.js';
import { type AdminPrincipal, AdminApi, ClientInfo, CurrentAdmin, RequirePermissions } from '../common/auth-context.js';
import { conflict, notFound } from '../common/errors.js';
import { paginate, pagination, text, uuid } from '../common/schemas.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { PrismaService } from '../prisma/prisma.service.js';

/** SERVICE = photos attached to a service (ServicePhoto); PORTFOLIO = معرض الأعمال uploads (StoredFile kind PORTFOLIO). */
const source = z.enum(['SERVICE', 'PORTFOLIO']).default('SERVICE');
const listSchema = pagination.extend({
  status: z.enum(['PENDING', 'APPROVED', 'REJECTED']).default('PENDING'),
  source,
  expertId: uuid.optional(),
});
const approveSchema = z.strictObject({ ids: z.array(uuid).min(1).max(100), source });
const rejectSchema = z.strictObject({ reason: text(200, 2), source });

const PORTFOLIO_LABEL = 'معرض الأعمال';

/**
 * مراجعة الصور — work photos experts attach to their services, and their معرض الأعمال uploads, reach customers
 * only after approval (requirements §10). One review queue with two sources. Decisions are compare-and-set on
 * PENDING (two admins can't decide the same photo twice) and audited.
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
    const [servicePending, portfolioPending] = await Promise.all([
      this.prisma.servicePhoto.count({ where: { status: 'PENDING', service: { deletedAt: null } } }),
      this.prisma.storedFile.count({ where: { kind: 'PORTFOLIO', reviewStatus: 'PENDING', ownerId: { not: null } } }),
    ]);
    const { items, total } = q.source === 'PORTFOLIO' ? await this.listPortfolio(q) : await this.listService(q);
    return {
      // Both sources (sidebar badge); per source for the board's switch.
      pendingCount: servicePending + portfolioPending,
      pendingBySource: { SERVICE: servicePending, PORTFOLIO: portfolioPending },
      total,
      items,
    };
  }

  private async listService(q: z.infer<typeof listSchema>) {
    const where = { status: q.status, service: { deletedAt: null, ...(q.expertId ? { expertId: q.expertId } : {}) } };
    const [rows, total] = await Promise.all([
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
    ]);
    return {
      total,
      items: rows.map(({ service, ...p }) => ({
        ...p,
        source: 'SERVICE' as const,
        serviceId: service.id as string | null,
        serviceName: service.name as string | null,
        categoryId: service.categoryId as string | null,
        expert: { id: service.expert.userId, name: service.expert.displayName, avatarFileId: service.expert.avatarFileId },
      })),
    };
  }

  private async listPortfolio(q: z.infer<typeof listSchema>) {
    const where = { kind: 'PORTFOLIO' as const, reviewStatus: q.status, ownerId: q.expertId ?? { not: null } };
    const [rows, total] = await Promise.all([
      this.prisma.storedFile.findMany({
        where,
        orderBy: { createdAt: q.status === 'PENDING' ? 'asc' : 'desc' },
        ...paginate(q),
        select: {
          id: true,
          reviewStatus: true,
          rejectReason: true,
          createdAt: true,
          reviewedAt: true,
          owner: { select: { id: true, firstName: true, expert: { select: { displayName: true, avatarFileId: true } } } },
        },
      }),
      this.prisma.storedFile.count({ where }),
    ]);
    return {
      total,
      items: rows.map(({ owner, reviewStatus, ...p }) => ({
        ...p,
        // For a portfolio photo the review id is the file id itself.
        fileId: p.id,
        status: reviewStatus ?? 'PENDING',
        source: 'PORTFOLIO' as const,
        serviceId: null,
        serviceName: null,
        categoryId: null,
        expert: { id: owner?.id ?? '', name: owner?.expert?.displayName ?? owner?.firstName ?? '—', avatarFileId: owner?.expert?.avatarFileId ?? null },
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
    const portfolio = body.source === 'PORTFOLIO';
    const approved = await this.prisma.$transaction(async (tx) => {
      const data = { reviewedAt: new Date(), reviewedById: admin.id, rejectReason: null };
      const res = portfolio
        ? await tx.storedFile.updateMany({ where: { id: { in: ids }, kind: 'PORTFOLIO', reviewStatus: 'PENDING' }, data: { ...data, reviewStatus: 'APPROVED' } })
        : await tx.servicePhoto.updateMany({ where: { id: { in: ids }, status: 'PENDING' }, data: { ...data, status: 'APPROVED' } });
      await this.audit.log(
        admin,
        {
          action: 'photos_approved',
          area: 'experts',
          targetType: portfolio ? 'portfolio_photo' : 'service_photo',
          meta: { ids, approved: res.count },
          ip: client.ip,
        },
        tx,
      );
      return res.count;
    });
    if (approved) void this.notifyApproved(ids, portfolio, admin.id);
    return { approved, skipped: ids.length - approved };
  }

  /** «تم اعتماد صور أعمالك» — one notification per expert, with how many of hers this admin just approved. */
  private async notifyApproved(ids: string[], portfolio: boolean, adminId: string) {
    const owners = portfolio
      ? (await this.prisma.storedFile.findMany({ where: { id: { in: ids }, reviewStatus: 'APPROVED', reviewedById: adminId }, select: { ownerId: true } })).map(
          (r) => r.ownerId,
        )
      : (
          await this.prisma.servicePhoto.findMany({
            where: { id: { in: ids }, status: 'APPROVED', reviewedById: adminId },
            select: { service: { select: { expertId: true } } },
          })
        ).map((r) => r.service.expertId);
    const byExpert = new Map<string, number>();
    for (const o of owners) if (o) byExpert.set(o, (byExpert.get(o) ?? 0) + 1);
    this.notifications.photosApproved(byExpert, portfolio);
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
    const portfolio = body.source === 'PORTFOLIO';
    let was: string;
    let expertId: string;
    let label: string;
    if (portfolio) {
      const file = await this.prisma.storedFile.findFirst({ where: { id, kind: 'PORTFOLIO' }, select: { reviewStatus: true, ownerId: true } });
      if (!file?.ownerId) throw notFound();
      [was, expertId, label] = [file.reviewStatus ?? 'APPROVED', file.ownerId, PORTFOLIO_LABEL];
    } else {
      const photo = await this.prisma.servicePhoto.findUnique({
        where: { id },
        select: { status: true, service: { select: { name: true, expertId: true } } },
      });
      if (!photo) throw notFound();
      [was, expertId, label] = [photo.status, photo.service.expertId, photo.service.name];
    }
    await this.prisma.$transaction(async (tx) => {
      const data = { rejectReason: body.reason, reviewedAt: new Date(), reviewedById: admin.id };
      const res = portfolio
        ? await tx.storedFile.updateMany({
            where: { id, kind: 'PORTFOLIO', reviewStatus: { in: ['PENDING', 'APPROVED'] } },
            data: { ...data, reviewStatus: 'REJECTED' },
          })
        : await tx.servicePhoto.updateMany({ where: { id, status: { in: ['PENDING', 'APPROVED'] } }, data: { ...data, status: 'REJECTED' } });
      if (res.count !== 1) throw conflict('already_decided', 'تمت مراجعة هذه الصورة من قبل');
      await this.audit.log(
        admin,
        {
          action: 'photo_rejected',
          area: 'experts',
          targetType: portfolio ? 'portfolio_photo' : 'service_photo',
          targetId: id,
          meta: { reason: body.reason, was },
          ip: client.ip,
        },
        tx,
      );
    });
    this.notifications.photoRejected(expertId, label, body.reason);
    return { id, status: 'REJECTED' };
  }
}
