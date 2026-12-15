import { Controller, Get, Global, Injectable, Module } from '@nestjs/common';

import { GuestApi, Public } from '../common/auth-context.js';

import type { PlatformSettings } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { DEFAULT_CONFIG, readConfig } from '../assistant/assistant.config.js';
import { availablePayMethods } from '../payments/pay-methods.js';
import { readJoinIntro } from '../join/join-intro.js';

/** Platform settings (single row id=1), cached for a few seconds. Business rules read them from here, never from the client. */
@Injectable()
export class SettingsService {
  private cache?: { value: PlatformSettings; at: number };

  constructor(private readonly prisma: PrismaService) {}

  async get(): Promise<PlatformSettings> {
    if (this.cache && Date.now() - this.cache.at < 5_000) return this.cache.value;
    const value = await this.prisma.platformSettings.upsert({ where: { id: 1 }, update: {}, create: { id: 1 } });
    this.cache = { value, at: Date.now() };
    return value;
  }

  invalidate() {
    this.cache = undefined;
  }
}

/** What the app needs from إعدادات المنصة — public, no business rules or money settings beyond what customers see. */
@Controller('app-config')
export class AppConfigController {
  constructor(
    private readonly settings: SettingsService,
    private readonly prisma: PrismaService,
  ) {}

  /** The live assistant config's intro (newest version), or the defaults. */
  private async assistantIntro() {
    const row = await this.prisma.aiConfigVersion.findFirst({ orderBy: { createdAt: 'desc' }, select: { config: true } });
    const c = row ? readConfig(row.config) : DEFAULT_CONFIG;
    return { name: c.name, greeting: c.greeting, chips: c.chips };
  }

  /**
   * Google Maps keys for the APP BUILD (app.config.js reads them while building — native SDKs need them at start).
   * Public on purpose: the same keys ship inside every app; they are restricted to Hawaa's package in Google Cloud.
   */
  @Public()
  @Get('maps-keys')
  async mapsKeys() {
    const s = await this.settings.get();
    return { android: s.googleMapsAndroidKey, ios: s.googleMapsIosKey };
  }

  @GuestApi()
  @Get()
  async get() {
    const s = await this.settings.get();
    // مساعدة حواء الذكية answers with AI only when it's on, set up, and the chosen provider has a key.
    const assistantAi = !!(s.aiEnabled && s.aiProvider && s.aiModel) && (await this.prisma.aiProviderKey.count({ where: { provider: s.aiProvider! } })) > 0;
    return {
      assistantAi,
      /** مساعدة حواء's name, greeting and quick replies (dashboard › مساعدة حواء). */
      assistant: await this.assistantIntro(),
      platformName: s.platformName,
      /** International digits for wa.me (05xxxxxxxx → 9665xxxxxxxx), or '' when not set. */
      supportWhatsapp: s.supportWhatsapp ? `966${s.supportWhatsapp.slice(1)}` : '',
      supportHours: s.supportHours,
      /** «عن حواء» (empty → the app's built-in text). */
      aboutText: s.aboutText,
      latestVersion: s.appVersion,
      maintenanceMode: s.maintenanceMode,
      acceptExpertApplications: s.acceptExpertApplications,
      /** «انضمي كخبيرة» intro: titles + rows (dashboard › طلبات الانضمام › محتوى صفحة الانضمام), or the defaults. */
      joinIntro: readJoinIntro(s.joinIntro),
      /**
       * «جربي مجاناً» on the join screen: the commission exemptions every newly approved expert gets (dashboard ›
       * الإعدادات › عروض الإعفاء من العمولة, active + «للحسابات الجديدة»), in the order they're granted. Only the
       * length is public — no names or ids. Empty → the app hides the block.
       */
      newExpertOffers: await this.prisma.commissionExemptionOffer.findMany({
        where: { active: true, forNewExperts: true },
        orderBy: { createdAt: 'asc' },
        select: { limitKind: true, limitValue: true },
      }),
      /** Offered at checkout: switched on AND payable (HyperPay entity set, or development without HyperPay). */
      payments: availablePayMethods(s),
      /**
       * «تحديد الموقع» map (dashboard › الإعدادات › الخرائط). The app draws it with react-native-maps: google = the native
       * map, osm / mapbox = their tiles on top. A mapbox choice without a token falls back to google.
       */
      maps: {
        provider: s.mapProvider === 'mapbox' && !s.mapboxToken ? 'google' : s.mapProvider,
        ...(s.mapProvider === 'mapbox' && s.mapboxToken ? { mapbox: { token: s.mapboxToken, styleUrl: s.mapboxStyleUrl } } : {}),
      },
    };
  }
}

@Global()
@Module({ providers: [SettingsService], controllers: [AppConfigController], exports: [SettingsService] })
export class SettingsModule {}
