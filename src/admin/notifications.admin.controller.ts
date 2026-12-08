import { Body, Controller, Get, HttpCode, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';

import { assertCities } from '../banners/banner-rules.js';
import { AuditService } from '../common/audit.service.js';
import { type AdminPrincipal, AdminApi, ClientInfo, CurrentAdmin, RequirePermissions } from '../common/auth-context.js';
import { badRequest, conflict, forbidden, notFound } from '../common/errors.js';
import { dateKey, paginate, pagination, slug, text, uuid } from '../common/schemas.js';
import { addMinutes, riyadhToUtc, utcToRiyadh } from '../common/time.js';
import {
  ALERT_KEYS,
  AUDIENCES,
  AUTO_ALERTS,
  type Audience,
  CUSTOMER_CAMPAIGN_LINK,
  EXPERT_CAMPAIGN_LINK,
} from '../notifications/alerts.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { BODY_MAX, NOTIFICATION_TEMPLATES, TEMPLATE_IDS, TEMPLATE_VARS, templateById, TITLE_MAX, unknownVars } from '../notifications/templates.js';
import { SmsService } from '../auth/sms.service.js';
import { PrismaService } from '../prisma/prisma.service.js';

const MAX_SCHEDULE_DAYS = 90;

const csvCities = z
  .string()
  .max(400)
  .optional()
  .transform((s) => (s ? s.split(',').filter(Boolean) : []))
  .pipe(z.array(slug).max(30));

const estimateQuery = z.object({
  audience: z.enum(AUDIENCES),
  cityIds: csvCities,
  includeExperts: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
});

const listQuery = pagination.extend({ tab: z.enum(['sent', 'scheduled']).default('sent') });

const sendBody = z.strictObject({
  title: text(60, 2),
  body: text(180, 2),
  link: z.string().max(100).nullable().default(null),
  audience: z.enum(AUDIENCES),
  cityIds: z.array(slug).max(30).default([]),
  includeExperts: z.boolean().default(false),
  /** Riyadh local time; omitted = send now. */
  sendAt: z.strictObject({ date: dateKey, time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/) }).nullable().default(null),
});

const alertBody = z.strictObject({ enabled: z.boolean() });

/** null text = back to the default wording. */
const templateBody = z.strictObject({
  title: z.string().trim().min(2).max(TITLE_MAX).nullable(),
  body: z.string().trim().min(2).max(BODY_MAX).nullable(),
  sms: z.boolean(),
});

/** Start of a Riyadh calendar month (offset in months from the current one). */
const monthStart = (offset = 0) => {
  const [y, m] = utcToRiyadh(new Date()).date.slice(0, 7).split('-').map(Number);
  return riyadhToUtc(new Date(Date.UTC(y, m - 1 + offset, 1)).toISOString().slice(0, 10), '00:00');
};

const AUDIENCE_LABEL: Record<Audience, string> = { customers: 'كل العميلات', points: 'لديهن نقاط', new: 'عميلات جدد', experts: 'الخبيرات' };

/** الإشعارات والتنبيهات — broadcasts (send now / schedule / cancel) and the automatic alert switches. */
@AdminApi()
@RequirePermissions('NOTIFICATIONS')
@Controller('admin/notifications')
export class AdminNotificationsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
    private readonly sms: SmsService,
  ) {}

  /** KPIs + automatic alerts + where a notification may link to. */
  @Get('overview')
  async overview() {
    const [thisMonth, lastMonth] = [monthStart(), monthStart(-1)];
    const [sentThisMonth, scheduled, rateNow, ratePrev, switches, categories, devices] = await Promise.all([
      this.prisma.notificationCampaign.count({ where: { status: 'SENT', sentAt: { gte: thisMonth } } }),
      this.prisma.notificationCampaign.count({ where: { status: 'SCHEDULED' } }),
      this.openRate({ gte: thisMonth }),
      this.openRate({ gte: lastMonth, lt: thisMonth }),
      this.prisma.autoAlertSetting.findMany(),
      this.prisma.category.findMany({ where: { active: true }, orderBy: { sortOrder: 'asc' }, select: { id: true, nameAr: true } }),
      this.prisma.pushToken.count(),
    ]);
    const enabled = new Map(switches.map((s) => [s.key, s.enabled]));
    const alerts = AUTO_ALERTS.map((a) => ({ ...a, enabled: enabled.get(a.key) ?? true }));
    return {
      kpis: {
        sentThisMonth,
        openRate: rateNow,
        openRateTrend: rateNow !== null && ratePrev !== null ? rateNow - ratePrev : null,
        scheduled,
        alertsEnabled: alerts.filter((a) => a.enabled).length,
        devices,
      },
      alerts,
      links: {
        customer: [
          { value: 'hawaa://home', label: 'الصفحة الرئيسية' },
          ...categories.map((c) => ({ value: `hawaa://category/${c.id}`, label: `قسم ${c.nameAr}` })),
          { value: 'hawaa://orders', label: 'طلباتي' },
          { value: 'hawaa://loyalty', label: 'نقاطي' },
          { value: 'hawaa://assistant', label: 'مساعدة حواء' },
          { value: 'hawaa://join', label: 'انضمي كخبيرة' },
        ],
        expert: [
          { value: 'hawaa://bookings', label: 'حجوزاتي' },
          { value: 'hawaa://services/new', label: 'إضافة خدمة' },
          { value: 'hawaa://schedule', label: 'ساعات العمل' },
          { value: 'hawaa://wallet', label: 'المستحقات' },
          { value: 'hawaa://gallery', label: 'معرض الأعمال' },
        ],
      },
    };
  }

  /** Recipient-weighted open rate (%) of campaigns sent in the period; null when nothing was sent. */
  private async openRate(sentAt: { gte: Date; lt?: Date }) {
    const where = { campaign: { status: 'SENT' as const, sentAt } };
    const [total, opened] = await Promise.all([
      this.prisma.notification.count({ where }),
      this.prisma.notification.count({ where: { ...where, readAt: { not: null } } }),
    ]);
    return total ? Math.round((opened / total) * 100) : null;
  }

  @Get()
  async list(@Query({ schema: listQuery }) q: z.infer<typeof listQuery>) {
    const where = q.tab === 'sent' ? { status: { in: ['SENT' as const, 'SENDING' as const] } } : { status: 'SCHEDULED' as const };
    const [rows, total, counts] = await Promise.all([
      this.prisma.notificationCampaign.findMany({
        where,
        orderBy: q.tab === 'sent' ? { scheduledAt: 'desc' } : { scheduledAt: 'asc' },
        ...paginate(q),
        include: { createdBy: { select: { name: true } } },
      }),
      this.prisma.notificationCampaign.count({ where }),
      this.prisma.notificationCampaign.groupBy({ by: ['status'], _count: true }),
    ]);
    const opened = rows.length
      ? await this.prisma.notification.groupBy({
          by: ['campaignId'],
          where: { campaignId: { in: rows.map((r) => r.id) }, readAt: { not: null } },
          _count: true,
        })
      : [];
    const openedBy = new Map(opened.map((o) => [o.campaignId, o._count]));
    const cities = await this.prisma.city.findMany({ select: { id: true, nameAr: true } });
    const cityName = new Map(cities.map((c) => [c.id, c.nameAr]));
    const count = (s: string) => counts.find((c) => c.status === s)?._count ?? 0;

    return {
      items: rows.map((c) => ({
        id: c.id,
        title: c.title,
        body: c.body,
        link: c.link,
        audience: c.audience,
        audienceLabel: AUDIENCE_LABEL[c.audience as Audience] ?? c.audience,
        cities: c.cityIds.map((id) => cityName.get(id) ?? id),
        includeExperts: c.includeExperts,
        status: c.status,
        at: (c.sentAt ?? c.scheduledAt).toISOString(),
        recipients: c.recipients,
        pushed: c.pushed,
        openRate: c.status === 'SENT' && c.recipients ? Math.round(((openedBy.get(c.id) ?? 0) / c.recipients) * 100) : null,
        createdBy: c.createdBy.name,
      })),
      total,
      counts: { sent: count('SENT') + count('SENDING'), scheduled: count('SCHEDULED') },
    };
  }

  /** How many accounts a campaign would reach right now, and how many of them have a device for push. */
  @Get('estimate')
  async estimate(@Query({ schema: estimateQuery }) q: z.infer<typeof estimateQuery>) {
    const where = this.notifications.audienceWhere(q.audience, q.cityIds, q.includeExperts);
    const [recipients, withPush] = await Promise.all([
      this.prisma.user.count({ where }),
      this.prisma.user.count({ where: { ...where, pushTokens: { some: {} } } }),
    ]);
    return { recipients, withPush };
  }

  @Post()
  async send(@CurrentAdmin() admin: AdminPrincipal, @ClientInfo() client: ClientInfo, @Body({ schema: sendBody }) b: z.infer<typeof sendBody>) {
    const pattern = b.audience === 'experts' ? EXPERT_CAMPAIGN_LINK : CUSTOMER_CAMPAIGN_LINK;
    if (b.link && !pattern.test(b.link)) throw badRequest('invalid_link', 'هذا الرابط لا يعمل في التطبيق المستهدف');
    const category = b.link && /^hawaa:\/\/category\/(.+)$/.exec(b.link)?.[1];
    if (category && !(await this.prisma.category.count({ where: { id: category, active: true } }))) throw badRequest('invalid_link', 'القسم غير متاح');
    const cityIds = [...new Set(b.cityIds)];
    await assertCities(this.prisma, cityIds);

    const now = new Date();
    let scheduledAt = now;
    if (b.sendAt) {
      try {
        scheduledAt = riyadhToUtc(b.sendAt.date, b.sendAt.time);
      } catch {
        throw badRequest('invalid_date', 'التاريخ غير صحيح');
      }
      if (scheduledAt <= addMinutes(now, 1)) throw badRequest('in_past', 'وقت الإرسال يجب أن يكون في المستقبل');
      if (scheduledAt > addMinutes(now, MAX_SCHEDULE_DAYS * 24 * 60)) throw badRequest('too_far', `يمكن الجدولة حتى ${MAX_SCHEDULE_DAYS} يوماً`);
    }

    const campaign = await this.prisma.$transaction(async (tx) => {
      const c = await tx.notificationCampaign.create({
        data: {
          title: b.title,
          body: b.body,
          link: b.link,
          audience: b.audience,
          cityIds,
          includeExperts: b.audience !== 'experts' && b.includeExperts,
          scheduledAt,
          createdById: admin.id,
        },
      });
      await this.audit.log(
        admin,
        {
          action: b.sendAt ? 'notification_scheduled' : 'notification_sent',
          area: 'notifications',
          targetType: 'notification',
          targetId: c.id,
          meta: { title: c.title, audience: c.audience, cityIds, at: scheduledAt.toISOString() },
          ip: client.ip,
        },
        tx,
      );
      return c;
    });

    // Send now: in the background (thousands of rows/pushes) — the list shows it as "sending" until done.
    if (!b.sendAt) void this.notifications.sendCampaign(campaign.id).catch(() => undefined);
    return { id: campaign.id, status: b.sendAt ? 'SCHEDULED' : 'SENDING', scheduledAt: scheduledAt.toISOString() };
  }

  @Post(':id/cancel')
  @HttpCode(200)
  async cancel(@CurrentAdmin() admin: AdminPrincipal, @ClientInfo() client: ClientInfo, @Param('id', { schema: uuid }) id: string) {
    const done = await this.prisma.notificationCampaign.updateMany({ where: { id, status: 'SCHEDULED' }, data: { status: 'CANCELLED', cancelledAt: new Date() } });
    if (done.count !== 1) {
      if (!(await this.prisma.notificationCampaign.count({ where: { id } }))) throw notFound();
      throw conflict('not_scheduled', 'تم إرسال هذا الإشعار أو إلغاؤه من قبل');
    }
    await this.audit.log(admin, { action: 'notification_cancelled', area: 'notifications', targetType: 'notification', targetId: id, ip: client.ip });
    return { ok: true };
  }

  @Patch('alerts/:key')
  async toggleAlert(
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
    @Param('key', { schema: z.enum(ALERT_KEYS) }) key: (typeof ALERT_KEYS)[number],
    @Body({ schema: alertBody }) b: z.infer<typeof alertBody>,
  ) {
    await this.prisma.$transaction(async (tx) => {
      await tx.autoAlertSetting.upsert({ where: { key }, create: { key, enabled: b.enabled, updatedById: admin.id }, update: { enabled: b.enabled, updatedById: admin.id } });
      await this.audit.log(
        admin,
        { action: b.enabled ? 'auto_alert_enabled' : 'auto_alert_disabled', area: 'notifications', targetType: 'auto_alert', targetId: key, ip: client.ip },
        tx,
      );
    });
    this.notifications.invalidateSwitches();
    return { key, enabled: b.enabled };
  }

  /** قوالب الإشعارات — every automatic notification's text (default + the admin's edit) and its SMS switch. */
  @Get('templates')
  async templates(@CurrentAdmin() admin: AdminPrincipal) {
    const [rows, smsReady] = await Promise.all([this.prisma.notificationTemplate.findMany(), this.sms.noticeReady()]);
    const saved = new Map(rows.map((r) => [r.id, r]));
    return {
      smsReady,
      /** SEND_SMS — may turn SMS on / off (the text itself only needs NOTIFICATIONS). */
      canSms: admin.permissions.includes('SEND_SMS'),
      templates: NOTIFICATION_TEMPLATES.map((t) => {
        const r = saved.get(t.id);
        return {
          id: t.id,
          alert: t.alert,
          to: t.to,
          label: t.label,
          defaultTitle: t.title,
          defaultBody: t.body,
          vars: t.vars.map((v) => ({ key: v, ...TEMPLATE_VARS[v] })),
          title: r?.title ?? null,
          body: r?.body ?? null,
          sms: r?.sms ?? false,
        };
      }),
    };
  }

  @Put('templates/:id')
  async saveTemplate(
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
    @Param('id', { schema: z.enum(TEMPLATE_IDS) }) id: (typeof TEMPLATE_IDS)[number],
    @Body({ schema: templateBody }) b: z.infer<typeof templateBody>,
  ) {
    const t = templateById.get(id)!;
    // The same wording as the default is stored as "default" (later improvements to the default then apply).
    const title = b.title === null || b.title === t.title ? null : b.title;
    const body = b.body === null || b.body === t.body ? null : b.body;
    const bad = [...unknownVars(title ?? '', t.vars), ...unknownVars(body ?? '', t.vars)];
    if (bad.length) throw badRequest('template_unknown_var', `متغير غير متاح في هذا الإشعار: {${bad[0]}}`);
    // Turning SMS on / off costs (or saves) Taqnyat balance → its own permission. Editing the text alone doesn't need it.
    const before = await this.prisma.notificationTemplate.findUnique({ where: { id }, select: { sms: true } });
    if (b.sms !== (before?.sms ?? false) && !admin.permissions.includes('SEND_SMS')) throw forbidden('sms_forbidden', 'ليس لديك صلاحية تفعيل رسائل SMS');
    await this.prisma.$transaction(async (tx) => {
      if (title === null && body === null && !b.sms) await tx.notificationTemplate.deleteMany({ where: { id } });
      else await tx.notificationTemplate.upsert({ where: { id }, create: { id, title, body, sms: b.sms, updatedById: admin.id }, update: { title, body, sms: b.sms, updatedById: admin.id } });
      await this.audit.log(
        admin,
        { action: 'notification_template_updated', area: 'notifications', targetType: 'notification_template', targetId: id, meta: { edited: title !== null || body !== null, sms: b.sms }, ip: client.ip },
        tx,
      );
    });
    this.notifications.invalidateTemplates();
    return { id, title, body, sms: b.sms };
  }
}
