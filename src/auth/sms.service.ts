import { Injectable, Logger } from '@nestjs/common';

import { isProd } from '../config/env.js';
import { decrypt, encrypt } from '../common/crypto.js';
import { badRequest, serviceUnavailable } from '../common/errors.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SettingsService } from '../settings/settings.service.js';
import { AuthenticaClient, AuthenticaError } from './authentica.client.js';
import { TaqnyatClient, TaqnyatError } from './taqnyat.client.js';

export const OTP_UNAVAILABLE = () => serviceUnavailable('otp_unavailable', 'خدمة التحقق غير متاحة حالياً، حاولي بعد قليل');

export const SMS_PROVIDERS = ['authentica', 'taqnyat', 'dashboard'] as const;
export type SmsProvider = (typeof SMS_PROVIDERS)[number];
/** Providers that send real messages (and have a key to test). */
export type SmsSender = Exclude<SmsProvider, 'dashboard'>;

/** At most this many test numbers. */
export const MAX_TEST_PHONES = 20;

/**
 * How codes reach the phone — the provider is chosen in إعدادات المنصة › رسائل التحقق:
 *  - authentica: Authentica makes the code, sends it and checks it; this server never sees it.
 *  - taqnyat: this server makes the code (hash stored, checked here); Taqnyat only delivers the message.
 *  - dashboard: no SMS — this server makes the code and OtpService shows it in تنبيهات لوحة التحكم (INTEGRATIONS
 *    admins only). Chosen by the owner for all numbers (testing before launch), or used for her test numbers.
 *    Customer/expert sign-in only: never for an admin password reset.
 *  - console: the chosen provider isn't set up, outside production only — the code is printed in the API console.
 *  - null: production and the chosen provider isn't set up → sign-in is unavailable (never the console in production).
 */
export type OtpChannel =
  | { kind: 'console' }
  | { kind: 'dashboard'; codeLength: number }
  | { kind: 'authentica'; apiKey: string; templateId: number | null; codeLength: number }
  | { kind: 'taqnyat'; apiKey: string; sender: string; templateName: string | null; codeLength: number };

/** Does this server make (and check) the code? Only Authentica keeps it to itself. */
export const ownsCode = (channel: OtpChannel) => channel.kind !== 'authentica';

/** Dashboard change. apiKey: a new key, null = remove it, undefined = keep it. */
export type SmsProviderPatch = {
  provider?: SmsProvider;
  codeLength?: number;
  /** Replaces the list (normalised +9665XXXXXXXX). */
  testPhones?: string[];
  authentica?: { apiKey?: string | null; templateId?: number | null };
  taqnyat?: { apiKey?: string | null; sender?: string; templateName?: string | null };
};

export type SmsTestResult =
  | { ok: true; provider: SmsProvider; balance: number | null }
  | { ok: false; provider: SmsProvider; reason: 'no_key' | 'invalid_key' | 'ip_not_allowed' | 'unreachable' }
  /** senders = the active names in her Taqnyat account (not secret), so the dashboard can show the right one. */
  | { ok: false; provider: SmsProvider; reason: 'sender_invalid'; senders: string[] };

const mask = (phone: string) => `${phone.slice(0, 6)}*****${phone.slice(-2)}`;
const reasonOf = (error: unknown) => (error instanceof Error ? error.message : 'error');

@Injectable()
export class SmsService {
  private readonly logger = new Logger('SMS');

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly authentica: AuthenticaClient,
    private readonly taqnyat: TaqnyatClient,
  ) {}

  /** phone: the number signing in — a test number gets the dashboard channel. Omitted for admin password resets. */
  async channel(phone?: string): Promise<OtpChannel | null> {
    const s = await this.settings.get();
    if (s.smsProvider === 'dashboard' || (phone && s.smsTestPhones.includes(phone))) {
      return { kind: 'dashboard', codeLength: s.smsCodeLength };
    }
    if (s.smsProvider === 'taqnyat') {
      if (s.taqnyatApiKeyEnc && s.taqnyatSender) {
        return { kind: 'taqnyat', apiKey: decrypt(s.taqnyatApiKeyEnc), sender: s.taqnyatSender, templateName: s.taqnyatTemplateName, codeLength: s.smsCodeLength };
      }
    } else if (s.smsApiKeyEnc) {
      return { kind: 'authentica', apiKey: decrypt(s.smsApiKeyEnc), templateId: s.smsTemplateId, codeLength: s.smsCodeLength };
    }
    return isProd ? null : { kind: 'console' };
  }

  /**
   * Sends the code. code: the one this server made (console / Taqnyat); null for Authentica, which makes its own.
   * A provider failure is reported as "service unavailable", never details.
   */
  async deliver(channel: OtpChannel, phone: string, code: string | null) {
    if (channel.kind === 'console') {
      if (!code) throw OTP_UNAVAILABLE();
      return this.printOtp(phone, code);
    }
    // Shown as an admin alert by OtpService; nothing goes out from here.
    if (channel.kind === 'dashboard') throw OTP_UNAVAILABLE();
    try {
      if (channel.kind === 'authentica') await this.authentica.send(channel, phone);
      else {
        if (!code) throw new Error('no code to send');
        await this.taqnyat.send(channel, phone, code, `رمز التحقق في حواء: ${code}\nلا تشاركيه مع أي شخص.`);
      }
    } catch (error) {
      this.logger.error(`OTP for ${mask(phone)} not sent via ${channel.kind}: ${reasonOf(error)}`);
      throw OTP_UNAVAILABLE();
    }
  }

  /**
   * Notification texts by SMS (قوالب الإشعارات › SMS). Always through Taqnyat — Authentica only sends verification
   * codes — whichever provider sends the codes. Not set up → false (development: printed in the console).
   * Never throws: a failed SMS must not stop the in-app notification.
   */
  async noticeReady() {
    const s = await this.settings.get();
    return !!s.taqnyatApiKeyEnc && !!s.taqnyatSender;
  }

  async sendNotice(phone: string, text: string): Promise<boolean> {
    const s = await this.settings.get();
    if (!s.taqnyatApiKeyEnc || !s.taqnyatSender) {
      if (!isProd) this.logger.warn(`SMS (not sent — Taqnyat not set up) ${mask(phone)}: ${text}`);
      return false;
    }
    try {
      await this.taqnyat.send({ apiKey: decrypt(s.taqnyatApiKeyEnc), sender: s.taqnyatSender, templateName: null }, phone, '', text);
      return true;
    } catch (error) {
      this.logger.error(`Notification SMS to ${mask(phone)} not sent: ${reasonOf(error)}`);
      return false;
    }
  }

  /** Development only: the code in the API console. */
  private printOtp(phone: string, code: string) {
    if (isProd) throw OTP_UNAVAILABLE();
    const line = '═'.repeat(44);
    this.logger.warn(`\n╔${line}╗\n║  رمز التحقق (OTP)  ${phone}  →  ${code}   ║\n╚${line}╝`);
  }

  /**
   * Checks a code Authentica made. Uses the stored Authentica key even if the owner switched to Taqnyat meanwhile,
   * so codes already sent keep working; key removed → unavailable.
   */
  async check(phone: string, code: string): Promise<boolean> {
    const s = await this.settings.get();
    if (!s.smsApiKeyEnc) throw OTP_UNAVAILABLE();
    try {
      return await this.authentica.verify(decrypt(s.smsApiKeyEnc), phone, code);
    } catch (error) {
      this.logger.error(`OTP check for ${mask(phone)} failed: ${reasonOf(error)}`);
      throw OTP_UNAVAILABLE();
    }
  }

  // ── Dashboard (owner only — enforced by the controller) ──

  /** What the dashboard may see: never a key, only whether one is set and its last 4 characters. */
  async providerStatus() {
    const s = await this.settings.get();
    const provider = s.smsProvider as SmsProvider;
    const ready = provider === 'taqnyat' ? !!(s.taqnyatApiKeyEnc && s.taqnyatSender) : !!s.smsApiKeyEnc;
    return {
      provider,
      codeLength: s.smsCodeLength,
      /**
       * dashboard: every code shows in the dashboard (no SMS). Chosen provider not set up: codes go to the API console
       * (development) or sign-in stops (production).
       */
      mode: provider === 'dashboard' ? ('dashboard' as const) : ready ? ('live' as const) : isProd ? ('off' as const) : ('console' as const),
      testPhones: s.smsTestPhones,
      authentica: { keySet: !!s.smsApiKeyEnc, keyLast4: s.smsApiKeyLast4, templateId: s.smsTemplateId },
      taqnyat: { keySet: !!s.taqnyatApiKeyEnc, keyLast4: s.taqnyatApiKeyLast4, sender: s.taqnyatSender, templateName: s.taqnyatTemplateName },
    };
  }

  async updateProvider(patch: SmsProviderPatch) {
    const current = await this.settings.get();
    const a = patch.authentica ?? {};
    const t = patch.taqnyat ?? {};

    // Switching to a provider that isn't set up would stop sign-in — refuse it (removing the active key is allowed:
    // that's the explicit «حذف المفتاح» with its own confirmation).
    if (patch.provider && patch.provider !== current.smsProvider && patch.provider !== 'dashboard') {
      const ready =
        patch.provider === 'taqnyat'
          ? (t.apiKey !== undefined ? !!t.apiKey : !!current.taqnyatApiKeyEnc) && (t.sender ?? current.taqnyatSender)
          : a.apiKey !== undefined ? !!a.apiKey : !!current.smsApiKeyEnc;
      if (!ready) {
        throw badRequest(
          'sms_provider_not_ready',
          patch.provider === 'taqnyat' ? 'أضيفي مفتاح تقنيات واسم المرسل قبل تفعيلها' : 'أضيفي مفتاح Authentica قبل تفعيلها',
        );
      }
    }

    await this.prisma.platformSettings.upsert({ where: { id: 1 }, update: {}, create: { id: 1 } });
    await this.prisma.platformSettings.update({
      where: { id: 1 },
      data: {
        ...(patch.provider && { smsProvider: patch.provider }),
        ...(patch.codeLength !== undefined && { smsCodeLength: patch.codeLength }),
        ...(patch.testPhones && { smsTestPhones: [...new Set(patch.testPhones)].slice(0, MAX_TEST_PHONES) }),
        ...(a.apiKey === null
          ? { smsApiKeyEnc: null, smsApiKeyLast4: null }
          : a.apiKey !== undefined
            ? { smsApiKeyEnc: encrypt(a.apiKey), smsApiKeyLast4: a.apiKey.slice(-4) }
            : {}),
        ...(a.templateId !== undefined && { smsTemplateId: a.templateId }),
        ...(t.apiKey === null
          ? { taqnyatApiKeyEnc: null, taqnyatApiKeyLast4: null }
          : t.apiKey !== undefined
            ? { taqnyatApiKeyEnc: encrypt(t.apiKey), taqnyatApiKeyLast4: t.apiKey.slice(-4) }
            : {}),
        ...(t.sender !== undefined && { taqnyatSender: t.sender }),
        ...(t.templateName !== undefined && { taqnyatTemplateName: t.templateName }),
      },
    });
    this.settings.invalidate();
  }

  /** «اختبار الربط»: the key works (and for Taqnyat, the sender name is active) + remaining balance. Nothing is sent. */
  async testConnection(which?: SmsProvider): Promise<SmsTestResult> {
    const s = await this.settings.get();
    const provider = which ?? (s.smsProvider as SmsProvider);
    // Nothing to connect to: codes stay in this server.
    if (provider === 'dashboard') return { ok: true, provider, balance: null };

    if (provider === 'authentica') {
      if (!s.smsApiKeyEnc) return { ok: false, provider, reason: 'no_key' };
      try {
        return { ok: true, provider, balance: await this.authentica.balance(decrypt(s.smsApiKeyEnc)) };
      } catch (error) {
        const status = error instanceof AuthenticaError ? error.status : 0;
        this.logger.warn(`Authentica connection test failed: ${reasonOf(error)}`);
        return { ok: false, provider, reason: status === 401 || status === 403 ? 'invalid_key' : 'unreachable' };
      }
    }

    if (!s.taqnyatApiKeyEnc) return { ok: false, provider, reason: 'no_key' };
    const apiKey = decrypt(s.taqnyatApiKeyEnc);
    try {
      // The senders list is the key check (401 for a bad token) and confirms the sender name is active.
      const senders = await this.taqnyat.senders(apiKey);
      if (s.taqnyatSender && !senders.includes(s.taqnyatSender)) return { ok: false, provider, reason: 'sender_invalid', senders: senders.slice(0, 20) };
      // The balance is extra information only: its endpoint answers in a different shape, so a failure there isn't fatal.
      const balance = await this.taqnyat.balance(apiKey).catch((error: unknown) => {
        this.logger.warn(`Taqnyat balance unavailable: ${reasonOf(error)}`);
        return null;
      });
      return { ok: true, provider, balance };
    } catch (error) {
      this.logger.warn(`Taqnyat connection test failed: ${reasonOf(error)}`);
      if (error instanceof TaqnyatError) {
        if (error.errorCode === 102) return { ok: false, provider, reason: 'ip_not_allowed' };
        if (error.status === 401 || error.status === 403) return { ok: false, provider, reason: 'invalid_key' };
      }
      return { ok: false, provider, reason: 'unreachable' };
    }
  }
}
