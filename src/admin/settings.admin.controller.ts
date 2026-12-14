import { Body, Controller, Get, HttpCode, Patch, Post, Put } from '@nestjs/common';
import { z } from 'zod';

import { AuditService } from '../common/audit.service.js';
import {
  type AdminPrincipal,
  AdminApi,
  ClientInfo,
  CurrentAdmin,
  RequirePermissions,
} from '../common/auth-context.js';
import { badRequest, forbidden } from '../common/errors.js';
import { MAX_TEST_PHONES, SMS_PROVIDERS, SmsService } from '../auth/sms.service.js';
import { AssistantService } from '../assistant/assistant.service.js';
import { AI_PROVIDERS } from '../assistant/providers.js';
import { assistantConfigSchema } from '../assistant/assistant.config.js';
import { chatMessages } from '../assistant/assistant.module.js';
import { saudiPhone, slug, uuid } from '../common/schemas.js';
import { Throttle } from '@nestjs/throttler';
import type { PlatformSettings } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { bookingCommission, COMMISSION_SELECT } from '../common/commission.js';
import { SettingsService } from '../settings/settings.service.js';
import { PaymentGatewayService } from '../payments/payment-gateway.service.js';

const int = (min: number, max: number) => z.number().int().min(min).max(max);

/** The settings row without the SMS secrets — the encrypted keys never leave the server. */
/** smsTestPhones: shown (to the owner) only through GET /admin/settings/sms. */
const withoutSecrets = ({ smsApiKeyEnc: _a, taqnyatApiKeyEnc: _t, hyperpayTokenEnc: _h, hyperpayWebhookKeyEnc: _w, smsTestPhones: _p, ...rest }: PlatformSettings) => rest;

/** A provider API key: printable ASCII, no spaces. Write-only. */
const smsKey = z.string().trim().min(10).max(500).regex(/^[!-~]+$/, 'invalid key');
const noKeyClash = (v: { apiKey?: string; clearKey?: true }) => !(v.apiKey && v.clearKey);

/** رسائل التحقق: the active provider + each provider's settings. Keys are write-only. */
const smsProviderUpdate = z
  .strictObject({
    provider: z.enum(SMS_PROVIDERS).optional(),
    codeLength: int(4, 8).optional(),
    /** Test numbers — their codes show in تنبيهات لوحة التحكم, never by SMS. Replaces the list. */
    testPhones: z.array(saudiPhone).max(MAX_TEST_PHONES).optional(),
    authentica: z
      .strictObject({
        apiKey: smsKey.optional(),
        /** Removes the stored key. */
        clearKey: z.literal(true).optional(),
        templateId: z.number().int().positive().max(1_000_000).nullable().optional(),
      })
      .refine(noKeyClash, 'apiKey and clearKey together')
      .optional(),
    taqnyat: z
      .strictObject({
        apiKey: smsKey.optional(),
        clearKey: z.literal(true).optional(),
        /** Approved sender name (case sensitive): letters, digits, space . - _ */
        sender: z.string().trim().min(2).max(30).regex(/^[\p{L}\p{N} ._-]+$/u, 'invalid sender').optional(),
        templateName: z.string().trim().min(1).max(100).regex(/^[\p{L}\p{N} ._-]+$/u, 'invalid template').nullable().optional(),
      })
      .refine(noKeyClash, 'apiKey and clearKey together')
      .optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'nothing to update');

/** بوابة الدفع (HyperPay). Token and webhook secret are write-only; entity ids are 32 hex (null = remove). */
const entityId = z.string().trim().toLowerCase().regex(/^[a-f0-9]{32}$/, 'invalid entity').nullable().optional();
const gatewayUpdate = z
  .strictObject({
    mode: z.enum(['test', 'live']).optional(),
    token: z.string().trim().min(20).max(500).regex(/^[!-~]+$/, 'invalid token').optional(),
    clearToken: z.literal(true).optional(),
    entityCard: entityId,
    entityMada: entityId,
    entityApplePay: entityId,
    webhookKey: z.string().trim().regex(/^[a-fA-F0-9]{64}$/, 'invalid webhook secret').optional(),
    clearWebhookKey: z.literal(true).optional(),
  })
  .refine((v) => !(v.token && v.clearToken) && !(v.webhookKey && v.clearWebhookKey), 'set and clear together')
  .refine((v) => Object.keys(v).length > 0, 'nothing to update');

const smsTest = z.strictObject({ provider: z.enum(SMS_PROVIDERS).optional() });

/** مساعدة حواء الذكية. Keys are write-only; the model id comes from the provider's list (free text, checked loosely). */
const aiProvider = z.enum(AI_PROVIDERS);
const aiUpdate = z
  .strictObject({
    enabled: z.boolean().optional(),
    provider: aiProvider.optional(),
    model: z.string().trim().min(2).max(100).regex(/^[A-Za-z0-9._:\-/@]+$/, 'invalid model').optional(),
    dailyLimit: int(1, 500).optional(),
    apiKey: z.string().trim().min(10).max(500).regex(/^[!-~]+$/, 'invalid key').optional(),
    keyProvider: aiProvider.optional(),
    clearKeyFor: aiProvider.optional(),
  })
  .refine((v) => !(v.apiKey && v.clearKeyFor), 'apiKey and clearKeyFor together')
  .refine((v) => Object.keys(v).length > 0, 'nothing to update');
const aiModelsBody = z.strictObject({ provider: aiProvider });
const aiConfigSave = z.strictObject({ config: assistantConfigSchema, note: z.string().trim().max(120).optional() });
const aiRestore = z.strictObject({ versionId: z.union([uuid, z.literal('default')]) });
const aiPreview = z.strictObject({ messages: chatMessages, cityId: slug.optional(), config: assistantConfigSchema.optional() });

const settingsUpdate = z
  .strictObject({
    depositPct: int(0, 100),
    commissionPct: int(0, 100),
    minBookingHalalas: int(0, 1_000_000),
    maxAdvanceDays: int(1, 365),
    minLeadHours: int(0, 168),
    freeCancelHours: int(0, 168),
    acceptWindowMinutes: int(5, 240),
    autoCompleteHours: int(1, 72),
    // Refunds
    refundApproval: z.enum(['NONE', 'ALWAYS', 'ABOVE']),
    refundApprovalAboveHalalas: int(0, 100_000_000),
    refundToWalletEnabled: z.boolean(),
    refundToCardEnabled: z.boolean(),
    refundDefaultDestination: z.enum(['WALLET', 'ORIGINAL_PAYMENT']),
    // تصفية مستحقات الخبيرات: the weekdays (0 = Sunday … 6) the company pays them by hand.
    settlementWeekdays: z.array(int(0, 6)).min(1).max(7).transform((d) => [...new Set(d)].sort()),
    // Old payout modes (withdrawals) — no longer used, kept so older dashboards don't break.
    payoutOnRequestEnabled: z.boolean(),
    payoutScheduledEnabled: z.boolean(),
    payoutSchedule: z.enum(['WEEKLY', 'MONTHLY']),
    payoutScheduleDay: int(0, 28),
    payoutScheduledMinHalalas: int(0, 10_000_000),
    payoutScheduledFeeHalalas: int(0, 100_000),
    lateCancel: z.enum(['no-refund', 'half-refund']),
    expertCancel: z.enum(['full-refund', 'full-refund-credit']),
    expertCancelCreditHalalas: int(0, 100_000),
    expertWarnAfter: int(1, 10),
    platformName: z.string().trim().min(1).max(40),
    supportHours: z.string().trim().max(60),
    aboutText: z.string().trim().max(2000),
    appVersion: z.string().trim().regex(/^\d{1,3}\.\d{1,3}\.\d{1,3}$/),
    paymentMadaEnabled: z.boolean(),
    paymentApplePayEnabled: z.boolean(),
    paymentStcPayEnabled: z.boolean(),
    paymentCardEnabled: z.boolean(),
    minWithdrawalHalalas: int(0, 10_000_000),
    withdrawalFeeHalalas: int(0, 100_000),
    maxCompanions: int(0, 10),
    supportWhatsapp: z.union([z.string().regex(/^05\d{8}$/), z.literal('')]),
    acceptExpertApplications: z.boolean(),
    maintenanceMode: z.boolean(),
    // الخرائط
    mapProvider: z.enum(['google', 'osm', 'mapbox', 'none']),
    mapboxToken: z.union([z.string().trim().regex(/^pk\.[\w.-]{20,400}$/, 'مفتاح Mapbox العام يبدأ بـ pk.'), z.literal('')]),
    googleMapsAndroidKey: z.union([z.string().trim().regex(/^AIza[\w-]{30,60}$/, 'مفتاح Google يبدأ بـ AIza'), z.literal('')]),
    googleMapsIosKey: z.union([z.string().trim().regex(/^AIza[\w-]{30,60}$/, 'مفتاح Google يبدأ بـ AIza'), z.literal('')]),
    mapboxStyleUrl: z.string().trim().regex(/^mapbox:\/\/styles\/[\w.-]+\/[\w.-]+$/, 'الصيغة: mapbox://styles/<user>/<style>'),
  })
  .partial();

@AdminApi()
@RequirePermissions('SETTINGS')
@Controller('admin/settings')
export class AdminSettingsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
    private readonly sms: SmsService,
    private readonly assistant: AssistantService,
    private readonly gateway: PaymentGatewayService,
  ) {}

  @Get()
  async get() {
    return withoutSecrets(await this.settings.get());
  }

  @Patch()
  async update(
    @Body({ schema: settingsUpdate }) body: z.infer<typeof settingsUpdate>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    const updated = await this.prisma.$transaction(async (tx) => {
      const current = await tx.platformSettings.upsert({ where: { id: 1 }, update: {}, create: { id: 1 } });
      // The commission may be higher than the deposit: on a deposit booking the difference becomes her commission
      // debt (taken from her next earnings); on a full payment it comes out of what she was paid.
      // Refund destinations / payout modes are checked on the merged result (the DB CHECK is the last line).
      const m = { ...current, ...body };
      if (!m.refundToWalletEnabled && !m.refundToCardEnabled) throw badRequest('refund_destination_required', 'فعّلي وجهة استرداد واحدة على الأقل');
      if ((m.refundDefaultDestination === 'WALLET' && !m.refundToWalletEnabled) || (m.refundDefaultDestination === 'ORIGINAL_PAYMENT' && !m.refundToCardEnabled)) {
        throw badRequest('refund_default_disabled', 'الوجهة الافتراضية للاسترداد غير مفعّلة');
      }
      if (m.mapProvider === 'mapbox' && !m.mapboxToken) throw badRequest('mapbox_token_required', 'أضيفي مفتاح Mapbox العام أولاً');
      if (!m.paymentMadaEnabled && !m.paymentCardEnabled && !m.paymentApplePayEnabled && !m.paymentStcPayEnabled) {
        throw badRequest('payment_method_required', 'فعّلي وسيلة دفع واحدة على الأقل');
      }
      const next = await tx.platformSettings.update({ where: { id: 1 }, data: body });
      await this.audit.log(admin, { action: 'settings_updated', area: 'settings', meta: body, ip: client.ip }, tx);
      return next;
    });
    this.settings.invalidate();
    return withoutSecrets(updated);
  }

  // ── رسائل التحقق (SMS) — owner only: the key decides who can receive sign-in codes ──

  /** Only the platform owner (the locked role) — like Sanad Car's «مدير النظام». */
  private async requireOwner(admin: AdminPrincipal, message = 'هذا الإعداد متاح لمالك المنصة فقط') {
    const role = await this.prisma.adminRole.findUnique({ where: { id: admin.roleId }, select: { locked: true } });
    if (!role?.locked) throw forbidden('owner_only', message);
  }

  @Get('sms')
  async smsStatus(@CurrentAdmin() admin: AdminPrincipal) {
    const owner = await this.isOwner(admin);
    const status = await this.sms.providerStatus();
    // Test numbers are owner business (their codes show in the dashboard).
    return { ...status, testPhones: owner ? status.testPhones : [], canEdit: owner };
  }

  @Put('sms')
  @RequirePermissions('INTEGRATIONS')
  async updateSms(
    @Body({ schema: smsProviderUpdate }) body: z.infer<typeof smsProviderUpdate>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    await this.requireOwner(admin);
    const { authentica: a, taqnyat: t, ...rest } = body;
    const key = (p?: { apiKey?: string; clearKey?: true }) => (p?.clearKey ? null : p?.apiKey);
    await this.sms.updateProvider({
      ...rest,
      ...(a && { authentica: { apiKey: key(a), ...(a.templateId !== undefined && { templateId: a.templateId }) } }),
      ...(t && {
        taqnyat: {
          apiKey: key(t),
          ...(t.sender !== undefined && { sender: t.sender }),
          ...(t.templateName !== undefined && { templateName: t.templateName }),
        },
      }),
    });
    // Never a key in the audit log — only what changed.
    const keyMeta = (p?: { apiKey?: string; clearKey?: true }) =>
      p?.clearKey ? { keyRemoved: true } : p?.apiKey ? { keyChanged: true, keyLast4: p.apiKey.slice(-4) } : {};
    const meta = {
      ...rest,
      ...(rest.testPhones && { testPhones: rest.testPhones.length }),
      ...(a && { authentica: { ...keyMeta(a), ...(a.templateId !== undefined && { templateId: a.templateId }) } }),
      ...(t && {
        taqnyat: {
          ...keyMeta(t),
          ...(t.sender !== undefined && { sender: t.sender }),
          ...(t.templateName !== undefined && { templateName: t.templateName }),
        },
      }),
    };
    await this.audit.log(admin, { action: 'sms_provider_updated', area: 'settings', meta, ip: client.ip });
    return { ...(await this.sms.providerStatus()), canEdit: true };
  }

  /** «اختبار الربط»: is the key valid (and Taqnyat's sender active) + remaining balance. Sends nothing. Default: the active provider. */
  @Post('sms/test')
  @RequirePermissions('INTEGRATIONS')
  @HttpCode(200)
  async testSms(@Body({ schema: smsTest }) body: z.infer<typeof smsTest>, @CurrentAdmin() admin: AdminPrincipal) {
    await this.requireOwner(admin);
    return this.sms.testConnection(body.provider);
  }

  // ── مساعدة حواء الذكية (AI) — owner only: the key is billed to the platform ──

  @Get('ai')
  async aiStatus(@CurrentAdmin() admin: AdminPrincipal) {
    return { ...(await this.assistant.status()), canEdit: await this.isOwner(admin) };
  }

  @Put('ai')
  @RequirePermissions('INTEGRATIONS')
  async updateAi(
    @Body({ schema: aiUpdate }) body: z.infer<typeof aiUpdate>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    await this.requireOwner(admin);
    const status = await this.assistant.update(body);
    // Never the key in the audit log — only what changed.
    const { apiKey, ...rest } = body;
    const meta = { ...rest, ...(apiKey && { keyChanged: true, keyLast4: apiKey.slice(-4) }) };
    await this.audit.log(admin, { action: 'ai_assistant_updated', area: 'settings', meta, ip: client.ip });
    return { ...status, canEdit: true };
  }

  /** The provider's models with the saved key — also «اختبار الربط». */
  @Post('ai/models')
  @RequirePermissions('INTEGRATIONS')
  @HttpCode(200)
  async aiModels(@Body({ schema: aiModelsBody }) body: z.infer<typeof aiModelsBody>, @CurrentAdmin() admin: AdminPrincipal) {
    await this.requireOwner(admin);
    return this.assistant.models(body.provider);
  }

  // ── مساعدة حواء › الشخصية والمعرفة والأدوات — owner only (it speaks to every customer) ──

  @Get('ai/config')
  async aiConfig(@CurrentAdmin() admin: AdminPrincipal) {
    return { ...(await this.assistant.configView()), canEdit: await this.isOwner(admin) };
  }

  @Put('ai/config')
  async saveAiConfig(
    @Body({ schema: aiConfigSave }) body: z.infer<typeof aiConfigSave>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    await this.requireOwner(admin);
    const view = await this.assistant.saveConfig(body.config, await this.adminRef(admin), body.note);
    await this.audit.log(admin, { action: 'ai_config_updated', area: 'settings', meta: { note: body.note ?? null, versionId: view.versionId }, ip: client.ip });
    return { ...view, canEdit: true };
  }

  @Get('ai/config/versions')
  async aiConfigVersions(@CurrentAdmin() admin: AdminPrincipal) {
    await this.requireOwner(admin);
    return this.assistant.versions();
  }

  @Post('ai/config/restore')
  @HttpCode(200)
  async restoreAiConfig(
    @Body({ schema: aiRestore }) body: z.infer<typeof aiRestore>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    await this.requireOwner(admin);
    const view = await this.assistant.restore(body.versionId, await this.adminRef(admin));
    await this.audit.log(admin, { action: 'ai_config_restored', area: 'settings', meta: { from: body.versionId, versionId: view.versionId }, ip: client.ip });
    return { ...view, canEdit: true };
  }

  /** «جرّبي المساعدة»: a reply with the live or a draft config, as a customer without an account. Billed, not counted. */
  @Post('ai/preview')
  @HttpCode(200)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async previewAi(@Body({ schema: aiPreview }) body: z.infer<typeof aiPreview>, @CurrentAdmin() admin: AdminPrincipal) {
    await this.requireOwner(admin);
    return this.assistant.preview(body.messages, body.cityId, body.config);
  }

  private async adminRef(admin: AdminPrincipal) {
    const row = await this.prisma.adminUser.findUnique({ where: { id: admin.id }, select: { name: true } });
    return { id: admin.id, name: row?.name ?? null };
  }

  // ── بوابة الدفع (HyperPay) — owner only: the token moves the platform's money ──

  @Get('payment-gateway')
  async gatewayStatus(@CurrentAdmin() admin: AdminPrincipal) {
    return { ...(await this.gateway.status()), canEdit: await this.isOwner(admin) };
  }

  @Put('payment-gateway')
  @RequirePermissions('INTEGRATIONS')
  async updateGateway(
    @Body({ schema: gatewayUpdate }) body: z.infer<typeof gatewayUpdate>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    await this.requireOwner(admin, 'ربط بوابة الدفع متاح لمالك المنصة فقط');
    const { token, clearToken, webhookKey, clearWebhookKey, ...rest } = body;
    await this.gateway.update({
      ...rest,
      ...(clearToken ? { token: null } : token !== undefined ? { token } : {}),
      ...(clearWebhookKey ? { webhookKey: null } : webhookKey !== undefined ? { webhookKey } : {}),
    });
    // Never a secret in the audit log — only what changed.
    const meta = {
      ...rest,
      ...(clearToken ? { tokenRemoved: true } : token ? { tokenChanged: true, tokenLast4: token.slice(-4) } : {}),
      ...(clearWebhookKey ? { webhookKeyRemoved: true } : webhookKey ? { webhookKeyChanged: true } : {}),
    };
    await this.audit.log(admin, { action: 'payment_gateway_updated', area: 'settings', meta, ip: client.ip });
    return { ...(await this.gateway.status()), canEdit: true };
  }

  /** «اختبار الربط»: prepares a 1.00 SAR checkout per saved entity (nobody is charged). */
  @Post('payment-gateway/test')
  @RequirePermissions('INTEGRATIONS')
  @HttpCode(200)
  async testGateway(@CurrentAdmin() admin: AdminPrincipal) {
    await this.requireOwner(admin, 'ربط بوابة الدفع متاح لمالك المنصة فقط');
    return this.gateway.test();
  }

  private async isOwner(admin: AdminPrincipal) {
    return this.requireOwner(admin).then(
      () => true,
      () => false,
    );
  }
}

/** Home dashboard counters — any signed-in admin. Aggregates only, no row dumps. */
@AdminApi()
@Controller('admin/dashboard')
export class AdminDashboardController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  async get() {
    const now = new Date();
    // Month boundaries in Riyadh time (UTC+3).
    const riyadh = new Date(now.getTime() + 3 * 3_600_000);
    const monthStart = new Date(Date.UTC(riyadh.getUTCFullYear(), riyadh.getUTCMonth(), 1) - 3 * 3_600_000);

    const [byStatus, customers, activeExperts, pendingJoin, openComplaints, revenue] = await Promise.all([
      this.prisma.booking.groupBy({ by: ['status'], _count: { _all: true } }),
      this.prisma.user.count({ where: { role: 'CUSTOMER' } }),
      this.prisma.expertProfile.count({ where: { status: 'ACTIVE' } }),
      this.prisma.joinRequest.count({ where: { status: 'PENDING' } }),
      this.prisma.complaint.count({ where: { status: { in: ['OPEN', 'IN_PROGRESS'] } } }),
      this.prisma.booking.findMany({ where: { status: 'COMPLETED', createdAt: { gte: monthStart } }, select: COMMISSION_SELECT }),
    ]);

    // Service value at full price; commission on it (discounts are the platform's cost, reported separately).
    const revenueHalalas = revenue.reduce((s, b) => s + b.subtotalHalalas, 0);
    // Per service: exempt experts' services carry 0%.
    const commissionHalalas = revenue.reduce((s, b) => s + bookingCommission(b), 0);

    return {
      bookingsByStatus: Object.fromEntries(byStatus.map((b) => [b.status, b._count._all])),
      customers,
      activeExperts,
      pendingJoinRequests: pendingJoin,
      openComplaints,
      month: { from: monthStart.toISOString(), revenueHalalas, commissionHalalas },
    };
  }
}

/**
 * Per-city figures for المدن والمناطق: completed booking value and the average of visible reviews.
 * (Counts of experts/customers/bookings come with GET /admin/cities.)
 */
@AdminApi()
@RequirePermissions('CITIES')
@Controller('admin/city-stats')
export class AdminCityStatsController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  async get() {
    const [value, ratings] = await Promise.all([
      this.prisma.booking.groupBy({ by: ['cityId'], where: { status: 'COMPLETED' }, _sum: { totalHalalas: true } }),
      // Parameter-free tagged template (no user input) → no injection surface.
      this.prisma.$queryRaw<{ cityId: string; avg: number; n: number }[]>`
        SELECT b."cityId", AVG(r.rating)::float AS avg, COUNT(*)::int AS n
        FROM "Review" r
        JOIN "BookingItem" i ON i.id = r."itemId"
        JOIN "Booking" b ON b.id = i."bookingId"
        WHERE r.hidden = false
        GROUP BY b."cityId"`,
    ]);
    const byCity = new Map<string, { cityId: string; valueHalalas: number; ratingAvg: number | null; ratingCount: number }>();
    const row = (cityId: string) => byCity.get(cityId) ?? byCity.set(cityId, { cityId, valueHalalas: 0, ratingAvg: null, ratingCount: 0 }).get(cityId)!;
    for (const v of value) row(v.cityId).valueHalalas = v._sum.totalHalalas ?? 0;
    for (const r of ratings) Object.assign(row(r.cityId), { ratingAvg: Math.round(r.avg * 10) / 10, ratingCount: r.n });
    return [...byCity.values()];
  }
}
