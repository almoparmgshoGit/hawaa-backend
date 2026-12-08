import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { z } from 'zod';

import { TokensService } from '../auth/tokens.service.js';
import { type AdminPrincipal, AdminApi, ClientInfo, CurrentAdmin, RequirePermissions } from '../common/auth-context.js';
import { AuditService } from '../common/audit.service.js';
import { badRequest, notFound } from '../common/errors.js';
import { halalas, text, uuid } from '../common/schemas.js';
import { addHours, sar } from '../common/time.js';
import { syncBookingPause } from '../experts/penalties.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { PrismaService } from '../prisma/prisma.service.js';

const base = { reason: text(300), itemId: uuid.optional() };
const penaltyBody = z.discriminatedUnion('kind', [
  /** حظر من المنصة. */
  z.strictObject({ kind: z.literal('BAN'), ...base }),
  /** إيقاف استقبال الطلبات لعدد أيام. */
  z.strictObject({ kind: z.literal('BOOKING_PAUSE'), ...base, days: z.number().int().min(1).max(365) }),
  /** خصم مادي — from her next booking / a % of each booking / a fixed amount per booking, until paid. */
  z.strictObject({
    kind: z.literal('FINE'),
    ...base,
    amountHalalas: halalas(),
    method: z.enum(['NEXT_BOOKING', 'PERCENT', 'FIXED']),
    percent: z.number().int().min(1).max(100).optional(),
    fixedHalalas: halalas().optional(),
  }),
]);
type PenaltyBody = z.infer<typeof penaltyBody>;

const riyals = (h: number) => `${sar(h).toLocaleString('en-US', { maximumFractionDigits: 2 })} ر.س`;
const METHOD_TEXT = {
  NEXT_BOOKING: 'من أرباح حجوزاتك القادمة',
  PERCENT: (p: number) => `بنسبة ${p}% من أرباح كل حجز`,
  FIXED: (h: number) => `بمبلغ ${riyals(h)} من أرباح كل حجز`,
};

/**
 * عقوبات الخبيرة: ban from the platform, pause new bookings for N days, or a fine collected from her earnings until
 * paid. Notes and warnings stay on AdminExpertsController (…/notes, …/warn). Every action is audit-logged.
 */
@AdminApi()
@RequirePermissions('PENALTIES')
@Controller('admin/experts')
export class AdminPenaltiesController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly tokens: TokensService,
    private readonly notifications: NotificationsService,
  ) {}

  @Get(':id/penalties')
  async list(@Param('id', { schema: uuid }) id: string) {
    const expert = await this.prisma.expertProfile.findUnique({ where: { userId: id }, select: { status: true, bookingsPausedUntil: true } });
    if (!expert) throw notFound();
    const [rows, declines] = await Promise.all([
      this.prisma.expertPenalty.findMany({ where: { expertId: id }, orderBy: { createdAt: 'desc' }, take: 100 }),
      this.prisma.expertDecline.count({ where: { expertId: id } }),
    ]);
    const adminIds = [...new Set(rows.flatMap((r) => [r.adminId, r.liftedById]).filter((x): x is string => !!x))];
    const admins = adminIds.length ? await this.prisma.adminUser.findMany({ where: { id: { in: adminIds } }, select: { id: true, name: true } }) : [];
    const name = (x: string | null) => admins.find((a) => a.id === x)?.name ?? null;
    const now = new Date();
    return {
      status: expert.status,
      bookingsPausedUntil: expert.bookingsPausedUntil && expert.bookingsPausedUntil > now ? expert.bookingsPausedUntil : null,
      declinesCount: declines,
      fineDueHalalas: rows.filter((r) => r.kind === 'FINE' && r.status === 'ACTIVE').reduce((s, r) => s + r.amountHalalas - r.collectedHalalas, 0),
      items: rows.map(({ adminId, liftedById, ...r }) => ({
        ...r,
        // A pause past its end is over even before anyone touches it.
        status: r.kind === 'BOOKING_PAUSE' && r.status === 'ACTIVE' && r.pausedUntil && r.pausedUntil <= now ? ('SETTLED' as const) : r.status,
        by: name(adminId),
        liftedBy: name(liftedById),
      })),
    };
  }

  @Post(':id/penalties')
  async create(
    @Param('id', { schema: uuid }) id: string,
    @Body({ schema: penaltyBody }) body: PenaltyBody,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    if (body.kind === 'FINE') {
      if (body.method === 'PERCENT' && !body.percent) throw badRequest('percent_required', 'حدّدي نسبة الخصم من كل حجز');
      if (body.method === 'FIXED' && !body.fixedHalalas) throw badRequest('fixed_required', 'حدّدي مبلغ الخصم من كل حجز');
    }
    const now = new Date();
    const penalty = await this.prisma.$transaction(async (tx) => {
      const expert = await tx.expertProfile.findUnique({ where: { userId: id }, select: { status: true } });
      if (!expert) throw notFound();
      if (body.itemId && !(await tx.bookingItem.count({ where: { id: body.itemId } }))) throw badRequest('invalid_item', 'الخدمة غير موجودة');
      if (body.kind === 'BAN' && expert.status === 'SUSPENDED') throw badRequest('already_banned', 'الخبيرة محظورة بالفعل');

      const p = await tx.expertPenalty.create({
        data: {
          expertId: id,
          kind: body.kind,
          reason: body.reason,
          itemId: body.itemId,
          adminId: admin.id,
          ...(body.kind === 'BOOKING_PAUSE' ? { pauseDays: body.days, pausedUntil: addHours(now, body.days * 24) } : {}),
          ...(body.kind === 'FINE'
            ? {
                amountHalalas: body.amountHalalas,
                fineMethod: body.method,
                finePercent: body.method === 'PERCENT' ? body.percent : null,
                fineFixedHalalas: body.method === 'FIXED' ? body.fixedHalalas : null,
              }
            : {}),
        },
      });
      if (body.kind === 'BAN') await tx.expertProfile.update({ where: { userId: id }, data: { status: 'SUSPENDED' } });
      if (body.kind === 'BOOKING_PAUSE') await syncBookingPause(tx, id);
      // Also on her record of warnings & notes (admins see one history).
      await tx.expertNote.create({ data: { expertId: id, kind: 'NOTE', text: `عقوبة — ${describe(body)}: ${body.reason}`, adminId: admin.id } });
      await this.audit.log(
        admin,
        { action: 'expert_penalized', area: 'experts', targetType: 'expert', targetId: id, meta: { penaltyId: p.id, ...body }, ip: client.ip },
        tx,
      );
      return p;
    });

    if (body.kind === 'BAN') {
      await this.tokens.revokeAll('user', id, 'suspended');
      this.notifications.expertPenalized(id, 'warning.ban', { reason: body.reason }, penalty.id);
    } else if (body.kind === 'BOOKING_PAUSE') {
      this.notifications.expertPenalized(id, 'warning.pause', { days: String(body.days), reason: body.reason }, penalty.id);
    } else {
      this.notifications.expertPenalized(id, 'warning.fine', { amount: riyals(body.amountHalalas), method: methodText(body), reason: body.reason }, penalty.id);
    }
    return penalty;
  }

  /** رفع العقوبة مبكراً: a ban re-activates her account (if no other ban is active), a pause ends, a fine stops being collected. */
  @Post(':id/penalties/:penaltyId/lift')
  @HttpCode(204)
  async lift(
    @Param('id', { schema: uuid }) id: string,
    @Param('penaltyId', { schema: uuid }) penaltyId: string,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    await this.prisma.$transaction(async (tx) => {
      const p = await tx.expertPenalty.findFirst({ where: { id: penaltyId, expertId: id }, select: { kind: true, status: true, amountHalalas: true, collectedHalalas: true } });
      if (!p) throw notFound();
      if (p.status !== 'ACTIVE') throw badRequest('not_active', 'العقوبة منتهية بالفعل');
      await tx.expertPenalty.update({ where: { id: penaltyId }, data: { status: 'LIFTED', endedAt: new Date(), liftedById: admin.id } });
      if (p.kind === 'BOOKING_PAUSE') await syncBookingPause(tx, id);
      if (p.kind === 'BAN' && !(await tx.expertPenalty.count({ where: { expertId: id, kind: 'BAN', status: 'ACTIVE' } }))) {
        await tx.expertProfile.updateMany({ where: { userId: id, status: 'SUSPENDED' }, data: { status: 'ACTIVE' } });
      }
      await this.audit.log(
        admin,
        { action: 'expert_penalty_lifted', area: 'experts', targetType: 'expert', targetId: id, meta: { penaltyId, kind: p.kind, collectedHalalas: p.collectedHalalas }, ip: client.ip },
        tx,
      );
    });
  }
}

function methodText(b: Extract<PenaltyBody, { kind: 'FINE' }>) {
  return b.method === 'PERCENT' ? METHOD_TEXT.PERCENT(b.percent ?? 0) : b.method === 'FIXED' ? METHOD_TEXT.FIXED(b.fixedHalalas ?? 0) : METHOD_TEXT.NEXT_BOOKING;
}

function describe(b: PenaltyBody) {
  if (b.kind === 'BAN') return 'حظر من المنصة';
  if (b.kind === 'BOOKING_PAUSE') return `إيقاف استقبال الطلبات ${b.days} يوم`;
  return `خصم ${riyals(b.amountHalalas)} ${methodText(b)}`;
}
