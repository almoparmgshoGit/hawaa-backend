import { Injectable, Logger } from '@nestjs/common';

import { isProd } from '../config/env.js';
import { decrypt, encrypt } from '../common/crypto.js';
import { badRequest } from '../common/errors.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SettingsService } from '../settings/settings.service.js';
import { HyperpayClient, HyperpayError, type HyperpayMode } from './hyperpay.client.js';
import { availablePayMethods } from './pay-methods.js';

/** What the customer picks in the app → HyperPay entity + widget brands. */
export const PAY_METHODS = ['mada', 'visa', 'applepay', 'stcpay'] as const;
export type PayMethod = (typeof PAY_METHODS)[number];
type EntityKind = 'card' | 'mada' | 'applepay';
const ENTITY_OF: Partial<Record<PayMethod, EntityKind>> = { mada: 'mada', visa: 'card', applepay: 'applepay' };
export const BRANDS_OF: Record<EntityKind, string> = { mada: 'MADA', card: 'VISA MASTER', applepay: 'APPLEPAY' };

export type GatewayConfig = {
  mode: HyperpayMode;
  token: string;
  entities: Record<EntityKind, string | null>;
  webhookKey: string | null;
};

export type GatewayPatch = {
  mode?: HyperpayMode;
  /** New token, null = remove, undefined = keep. */
  token?: string | null;
  entityCard?: string | null;
  entityMada?: string | null;
  entityApplePay?: string | null;
  /** 64 hex, null = remove, undefined = keep. */
  webhookKey?: string | null;
};

export type GatewayTestResult = {
  ok: boolean;
  reason?: 'no_token' | 'no_entity';
  entities: { kind: EntityKind; ok: boolean; reason?: 'invalid_credentials' | 'refused' | 'unreachable' }[];
};

/**
 * بوابة الدفع (HyperPay) settings — set by the platform owner in إعدادات المنصة › بوابة الدفع.
 * Token and webhook secret are AES-256-GCM encrypted and never leave the server; entity ids are identifiers, not secrets.
 */
@Injectable()
export class PaymentGatewayService {
  private readonly logger = new Logger('PaymentGateway');

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly hyperpay: HyperpayClient,
  ) {}

  /** null = no token yet (development: payments are confirmed directly; production: payments unavailable). */
  async config(): Promise<GatewayConfig | null> {
    const s = await this.settings.get();
    if (!s.hyperpayTokenEnc) return null;
    return {
      mode: s.hyperpayMode as HyperpayMode,
      token: decrypt(s.hyperpayTokenEnc),
      entities: { card: s.hyperpayEntityCard, mada: s.hyperpayEntityMada, applepay: s.hyperpayEntityApplePay },
      webhookKey: s.hyperpayWebhookKeyEnc ? decrypt(s.hyperpayWebhookKeyEnc) : null,
    };
  }

  entityFor(config: GatewayConfig, method: PayMethod): { id: string; kind: EntityKind } | null {
    const kind = ENTITY_OF[method];
    const id = kind ? config.entities[kind] : null;
    return kind && id ? { id, kind } : null;
  }

  async availableMethods() {
    return availablePayMethods(await this.settings.get());
  }

  // ── Dashboard (owner only — enforced by the controller) ──

  async status() {
    const s = await this.settings.get();
    const ready = !!s.hyperpayTokenEnc && !!(s.hyperpayEntityCard || s.hyperpayEntityMada || s.hyperpayEntityApplePay);
    return {
      provider: 'hyperpay' as const,
      mode: s.hyperpayMode as HyperpayMode,
      tokenSet: !!s.hyperpayTokenEnc,
      tokenLast4: s.hyperpayTokenLast4,
      entityCard: s.hyperpayEntityCard,
      entityMada: s.hyperpayEntityMada,
      entityApplePay: s.hyperpayEntityApplePay,
      webhookKeySet: !!s.hyperpayWebhookKeyEnc,
      /** live = real payments · test = HyperPay test environment · dev = no token, confirmed directly (development) · off. */
      state: ready ? (s.hyperpayMode === 'live' ? ('live' as const) : ('test' as const)) : isProd ? ('off' as const) : ('dev' as const),
      /** Path to give HyperPay (Administration › Webhooks), after the API's public address. */
      webhookPath: '/api/v1/payments/webhook/hyperpay',
    };
  }

  async update(patch: GatewayPatch) {
    const current = await this.settings.get();
    // Going live needs a token and at least one entity, so customers aren't left with nothing to pay with.
    if (patch.mode === 'live' && current.hyperpayMode !== 'live') {
      const token = patch.token !== undefined ? patch.token : current.hyperpayTokenEnc;
      const entity = [
        patch.entityCard !== undefined ? patch.entityCard : current.hyperpayEntityCard,
        patch.entityMada !== undefined ? patch.entityMada : current.hyperpayEntityMada,
        patch.entityApplePay !== undefined ? patch.entityApplePay : current.hyperpayEntityApplePay,
      ].some(Boolean);
      if (!token || !entity) throw badRequest('gateway_not_ready', 'أضيفي مفتاح HyperPay ورقم كيان واحد على الأقل قبل التشغيل الفعلي');
    }
    await this.prisma.platformSettings.upsert({ where: { id: 1 }, update: {}, create: { id: 1 } });
    await this.prisma.platformSettings.update({
      where: { id: 1 },
      data: {
        ...(patch.mode && { hyperpayMode: patch.mode }),
        ...(patch.token === null
          ? { hyperpayTokenEnc: null, hyperpayTokenLast4: null }
          : patch.token !== undefined
            ? { hyperpayTokenEnc: encrypt(patch.token), hyperpayTokenLast4: patch.token.slice(-4) }
            : {}),
        ...(patch.entityCard !== undefined && { hyperpayEntityCard: patch.entityCard }),
        ...(patch.entityMada !== undefined && { hyperpayEntityMada: patch.entityMada }),
        ...(patch.entityApplePay !== undefined && { hyperpayEntityApplePay: patch.entityApplePay }),
        ...(patch.webhookKey === null
          ? { hyperpayWebhookKeyEnc: null }
          : patch.webhookKey !== undefined
            ? { hyperpayWebhookKeyEnc: encrypt(patch.webhookKey.toLowerCase()) }
            : {}),
      },
    });
    this.settings.invalidate();
  }

  /**
   * «اختبار الربط»: prepares a 1.00 SAR checkout on each saved entity — proves token + entity work together.
   * Nobody is charged: a checkout is only a payment form that expires unused after 30 minutes.
   */
  async test(): Promise<GatewayTestResult> {
    const config = await this.config();
    if (!config) return { ok: false, reason: 'no_token', entities: [] };
    const kinds = (Object.keys(config.entities) as EntityKind[]).filter((k) => config.entities[k]);
    if (!kinds.length) return { ok: false, reason: 'no_entity', entities: [] };
    const entities = await Promise.all(
      kinds.map(async (kind) => {
        try {
          await this.hyperpay.prepareCheckout(config, {
            entityId: config.entities[kind]!,
            amountHalalas: 100,
            merchantTransactionId: `hawaa-test-${Date.now()}-${kind}`,
            customer: { givenName: 'Hawaa', surname: 'Test' },
            billing: { street1: 'Test', city: 'Riyadh', state: 'Riyadh' },
          });
          return { kind, ok: true };
        } catch (error) {
          this.logger.warn(`HyperPay test (${kind}) failed: ${error instanceof Error ? error.message : String(error)}`);
          const e = error instanceof HyperpayError ? error : null;
          const reason =
            !e || e.status === 0
              ? ('unreachable' as const)
              : e.status === 401 || e.status === 403 || /^800\.900\.30|^800\.900\.401|^600\.200\.(100|500)/.test(e.code ?? '')
                ? ('invalid_credentials' as const)
                : ('refused' as const);
          return { kind, ok: false, reason };
        }
      }),
    );
    return { ok: entities.every((e) => e.ok), entities };
  }
}
