import { Injectable, Logger } from '@nestjs/common';
import { z } from 'zod';

import { env, isProd } from '../config/env.js';
import { hmac, safeEqual } from '../common/crypto.js';
import { badRequest, conflict, notFound, serviceUnavailable, unauthorized } from '../common/errors.js';
import { Prisma } from '../generated/prisma/client.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { RefundsService } from '../refunds/refunds.service.js';
import { SettingsService } from '../settings/settings.service.js';
import { decryptWebhook, HyperpayClient, HyperpayError, outcomeOf, parseResult, type PaymentResult } from './hyperpay.client.js';
import { BRANDS_OF, type PayMethod, PaymentGatewayService } from './payment-gateway.service.js';

const SIGNATURE_TOLERANCE_SEC = 300;
/** HyperPay checkouts expire after 30 min; reuse one only while it has time left for her to pay. */
const CHECKOUT_REUSE_MS = 20 * 60_000;
/** HyperPay allows ~2 status queries per minute per checkout. */
const STATUS_MIN_GAP_MS = 20_000;

const PAYMENT_UNAVAILABLE = () => serviceUnavailable('payment_unavailable', 'تعذّر بدء الدفع حالياً، حاولي بعد قليل');

export type PaymentView = { paymentId: string; status: 'paid' | 'pending' | 'failed'; bookingStatus: string };

const webhookEvent = z.object({
  id: z.string().min(8).max(100),
  type: z.enum(['payment.paid', 'payment.failed']),
  data: z.object({
    paymentId: z.uuid(),
    providerRef: z.string().min(4).max(100),
    amountHalalas: z.number().int().positive(),
  }),
});

/**
 * Payments through HyperPay — Mobile SDK, ready-to-use UI (settings: إعدادات المنصة › بوابة الدفع).
 *  1. start(): the server prepares a checkout with the amount IT computed (deposit) → checkout id + brands.
 *  2. The app opens HyperPay's native payment screen with that id; card data goes from that screen straight to
 *     HyperPay (never through our app code or servers). 3-D Secure runs natively in the SDK.
 *  3. The app then asks GET /payments/:id; the server asks HyperPay (server-to-server, by the checkout id WE
 *     stored — never a path or status from the app) and applies the result. The encrypted webhook does the same
 *     independently (e.g. she closed the app mid-payment).
 *
 * Security properties:
 *  - The amount is decided by the server, never by the client (Price / Payment Bypass); the paid amount, currency
 *    and our transaction id must match what HyperPay reports.
 *  - A booking becomes paid ONLY from HyperPay's own answer (status query or AES-GCM webhook), never from a client
 *    call or redirect parameters (Payment Status Manipulation). Webhook events are stored → no replays.
 *  - Development without a HyperPay token: the dev-confirm shortcut (404 in production).
 */
@Injectable()
export class PaymentsService {
  private readonly logger = new Logger('Payments');

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly refunds: RefundsService,
    private readonly settings: SettingsService,
    private readonly gateway: PaymentGatewayService,
    private readonly hyperpay: HyperpayClient,
  ) {}

  async start(customerId: string, bookingId: string, method: PayMethod) {
    const available = await this.gateway.availableMethods();
    const on: Record<PayMethod, boolean> = { mada: available.mada, visa: available.card, applepay: available.applePay, stcpay: available.stcPay };
    if (!on[method]) throw badRequest('payment_method_disabled', 'وسيلة الدفع هذه غير متاحة حالياً');
    const booking = await this.prisma.booking.findFirst({
      where: { id: bookingId, customerId },
      select: {
        id: true,
        status: true,
        depositHalalas: true,
        payBy: true,
        addressArea: true,
        addressStreet: true,
        city: { select: { nameAr: true, region: { select: { nameAr: true } } } },
        customer: { select: { firstName: true, lastName: true, phone: true } },
      },
    });
    if (!booking) throw notFound();
    if (booking.status !== 'PENDING_PAYMENT') throw badRequest('not_payable', 'لا يوجد مبلغ مستحق لهذا الحجز');
    // Her slot holds ran out → the times may already be someone else's (the sweeper cancels the booking).
    if (booking.payBy && booking.payBy <= new Date()) {
      throw conflict('hold_expired', 'انتهت مدة حجز المواعيد المؤقت — اختاري المواعيد من جديد');
    }

    const config = await this.gateway.config();
    if (!config) {
      // Development without HyperPay: the app confirms through dev-confirm. (Production never gets here: no method is available.)
      if (isProd) throw PAYMENT_UNAVAILABLE();
      const open = await this.prisma.payment.findFirst({ where: { bookingId, status: 'PENDING', checkoutId: null } });
      const payment = open ?? (await this.prisma.payment.create({ data: { bookingId, provider: method, amountHalalas: booking.depositHalalas } }));
      return { paymentId: payment.id, amountHalalas: payment.amountHalalas, currency: 'SAR', provider: payment.provider, checkout: null };
    }
    const entity = this.gateway.entityFor(config, method);
    if (!entity) throw badRequest('payment_method_disabled', 'وسيلة الدفع هذه غير متاحة حالياً');

    // Reuse her open checkout for the same method (back from the page, tapped pay again) instead of making parallel ones.
    const open = await this.prisma.payment.findFirst({
      where: {
        bookingId,
        status: 'PENDING',
        provider: method,
        checkoutEntity: entity.id,
        amountHalalas: booking.depositHalalas,
        checkoutAt: { gt: new Date(Date.now() - CHECKOUT_REUSE_MS) },
      },
      orderBy: { createdAt: 'desc' },
    });
    if (open?.checkoutId) return this.startAnswer(open.id, open.amountHalalas, method, open.checkoutId, config.mode);

    const payment = await this.prisma.payment.create({ data: { bookingId, provider: method, amountHalalas: booking.depositHalalas } });
    const name = [booking.customer.firstName, booking.customer.lastName].map((n) => n?.trim()).filter(Boolean) as string[];
    let checkout: { id: string };
    try {
      checkout = await this.hyperpay.prepareCheckout(config, {
        entityId: entity.id,
        amountHalalas: payment.amountHalalas,
        merchantTransactionId: payment.id,
        customer: {
          givenName: (name[0] ?? 'Hawaa').slice(0, 50),
          surname: (name[1] ?? name[0] ?? 'Customer').slice(0, 50),
          mobile: booking.customer.phone.replace(/^\+966/, '0'),
        },
        billing: {
          street1: `${booking.addressStreet || booking.addressArea}`.slice(0, 100),
          city: booking.city.nameAr.slice(0, 48),
          state: booking.city.region.nameAr.slice(0, 48),
        },
      });
      await this.prisma.payment.update({
        where: { id: payment.id },
        data: { checkoutId: checkout.id, checkoutEntity: entity.id, checkoutAt: new Date() },
      });
    } catch (error) {
      this.logger.error(`HyperPay checkout for payment ${payment.id} failed: ${error instanceof Error ? error.message : String(error)}`);
      const code = error instanceof HyperpayError ? error.code : null;
      await this.prisma.payment.update({ where: { id: payment.id }, data: { status: 'FAILED', resultCode: code } });
      throw PAYMENT_UNAVAILABLE();
    }
    return this.startAnswer(payment.id, payment.amountHalalas, method, checkout.id, config.mode);
  }

  /** What the app needs to open HyperPay's own payment screen (Mobile SDK) for this checkout. */
  private startAnswer(paymentId: string, amountHalalas: number, method: PayMethod, checkoutId: string, mode: 'test' | 'live') {
    const kind = method === 'mada' ? 'mada' : method === 'applepay' ? 'applepay' : 'card';
    return { paymentId, amountHalalas, currency: 'SAR', provider: method, checkout: { id: checkoutId, mode, brands: BRANDS_OF[kind].split(' ') } };
  }

  /** The app, back from the payment page: the payment's state (asks HyperPay if it's still open). Her own payments only. */
  async statusFor(customerId: string, paymentId: string): Promise<PaymentView> {
    const owned = await this.prisma.payment.findFirst({ where: { id: paymentId, booking: { customerId } }, select: { id: true } });
    if (!owned) throw notFound();
    return this.refresh(paymentId);
  }

  private async refresh(paymentId: string): Promise<PaymentView> {
    const payment = await this.prisma.payment.findUnique({ where: { id: paymentId }, include: { booking: { select: { status: true } } } });
    if (!payment) throw notFound();
    const view = (p: { status: string }, bookingStatus: string): PaymentView => ({
      paymentId,
      status: p.status === 'PAID' ? 'paid' : p.status === 'PENDING' ? 'pending' : 'failed',
      bookingStatus,
    });
    if (payment.status !== 'PENDING' || !payment.checkoutId || !payment.checkoutEntity) return view(payment, payment.booking.status);

    // Throttle (HyperPay allows a couple of queries per minute per checkout) — atomically, so parallel calls can't stack.
    const gapStart = new Date(Date.now() - STATUS_MIN_GAP_MS);
    const claimed = await this.prisma.payment.updateMany({
      where: { id: paymentId, status: 'PENDING', OR: [{ lastCheckedAt: null }, { lastCheckedAt: { lt: gapStart } }] },
      data: { lastCheckedAt: new Date() },
    });
    const config = await this.gateway.config();
    if (claimed.count === 1 && config) {
      try {
        const result = await this.hyperpay.paymentStatus(config, payment.checkoutId, payment.checkoutEntity);
        await this.apply(paymentId, result);
      } catch (error) {
        this.logger.warn(`HyperPay status for payment ${paymentId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    // An abandoned checkout simply stays PENDING (the booking's hold expires on its own) — never guessed "failed".
    const fresh = await this.prisma.payment.findUnique({ where: { id: paymentId }, include: { booking: { select: { status: true } } } });
    return view(fresh ?? payment, (fresh ?? payment).booking.status);
  }

  /** HyperPay's answer (status query or webhook) → our payment. */
  private async apply(paymentId: string, result: PaymentResult) {
    if (result.merchantTransactionId && result.merchantTransactionId !== paymentId) {
      this.logger.error(`HyperPay result for payment ${paymentId} carries another transaction id — ignored`);
      return;
    }
    const outcome = outcomeOf(result.code);
    if (outcome === 'pending') {
      await this.prisma.payment.updateMany({ where: { id: paymentId, status: 'PENDING' }, data: { resultCode: result.code } });
      return;
    }
    if (outcome === 'failed') {
      await this.prisma.payment.updateMany({ where: { id: paymentId, status: 'PENDING' }, data: { status: 'FAILED', resultCode: result.code, ...(result.id && { providerRef: result.id }) } });
      return;
    }
    if (!result.id || result.currency !== 'SAR' || result.amountHalalas === null) {
      this.logger.error(`HyperPay success for payment ${paymentId} without id/amount/SAR — left pending for review`);
      await this.prisma.payment.updateMany({ where: { id: paymentId, status: 'PENDING' }, data: { resultCode: result.code } });
      return;
    }
    await this.prisma.payment.updateMany({ where: { id: paymentId }, data: { resultCode: result.code } });
    await this.markPaid(paymentId, result.id, result.amountHalalas);
  }

  /**
   * HyperPay → us (Administration › Webhooks, type PAYMENTS). Authenticated by AES-256-GCM with the secret from the
   * dashboard: a wrong key or a tampered body fails the tag check → 401. Duplicates (retries) are ignored.
   */
  async handleHyperpayWebhook(iv: string | undefined, tag: string | undefined, body: unknown) {
    const config = await this.gateway.config();
    const hex = typeof body === 'string' ? body.trim() : typeof (body as { encryptedBody?: unknown } | null)?.encryptedBody === 'string' ? (body as { encryptedBody: string }).encryptedBody : '';
    if (!config?.webhookKey || !iv || !tag || !/^[0-9a-fA-F]+$/.test(hex) || !/^[0-9a-fA-F]{24,32}$/.test(iv) || !/^[0-9a-fA-F]{32}$/.test(tag)) {
      throw unauthorized('invalid_signature', 'invalid signature');
    }
    let event: { type?: unknown; payload?: unknown };
    try {
      event = decryptWebhook(config.webhookKey, iv, tag, hex) as typeof event;
    } catch {
      throw unauthorized('invalid_signature', 'invalid signature');
    }
    if (event?.type !== 'PAYMENT' || !event.payload || typeof event.payload !== 'object') return { ok: true };
    const payload = event.payload as Record<string, unknown>;
    const result = parseResult(payload);
    const paymentId = result.merchantTransactionId;
    if (!result.id || !result.code || !paymentId || !z.uuid().safeParse(paymentId).success) return { ok: true };

    try {
      await this.prisma.webhookEvent.create({ data: { id: `hyperpay:${result.id}:${result.code}`, provider: 'hyperpay' } });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') return { ok: true, duplicate: true };
      throw e;
    }
    const payment = await this.prisma.payment.findUnique({ where: { id: paymentId }, select: { id: true, checkoutId: true } });
    if (!payment) return { ok: true };
    // The checkout id (ndc) must be ours too when HyperPay sends it.
    if (typeof payload.ndc === 'string' && payment.checkoutId && payload.ndc !== payment.checkoutId) {
      this.logger.error(`HyperPay webhook for payment ${paymentId} with another checkout — ignored`);
      return { ok: true };
    }
    await this.apply(payment.id, result);
    return { ok: true };
  }

  verifySignature(rawBody: Buffer | undefined, header: string | undefined) {
    if (!rawBody || !header) throw unauthorized('invalid_signature', 'invalid signature');
    const parts = Object.fromEntries(header.split(',').map((p) => p.trim().split('=', 2) as [string, string]));
    const t = Number(parts.t);
    if (!Number.isInteger(t) || Math.abs(Date.now() / 1000 - t) > SIGNATURE_TOLERANCE_SEC) throw unauthorized('invalid_signature', 'invalid signature');
    const expected = hmac(env.PAYMENT_WEBHOOK_SECRET, `${t}.${rawBody.toString('utf8')}`);
    if (!parts.v1 || !safeEqual(expected, parts.v1)) throw unauthorized('invalid_signature', 'invalid signature');
  }

  async handleWebhook(provider: string, body: unknown) {
    const parsed = webhookEvent.safeParse(body);
    if (!parsed.success) throw badRequest('invalid_event', 'invalid event');
    const event = parsed.data;

    try {
      await this.prisma.webhookEvent.create({ data: { id: `${provider}:${event.id}`, provider } });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') return { ok: true, duplicate: true };
      throw e;
    }

    if (event.type === 'payment.failed') {
      await this.prisma.payment.updateMany({ where: { id: event.data.paymentId, status: 'PENDING' }, data: { status: 'FAILED', providerRef: event.data.providerRef } });
      return { ok: true };
    }
    await this.markPaid(event.data.paymentId, event.data.providerRef, event.data.amountHalalas);
    return { ok: true };
  }

  /** Dev-only shortcut (route returns 404 in production). Still scoped to the caller's own booking. */
  async devConfirm(customerId: string, paymentId: string) {
    // Only payments made without HyperPay (a HyperPay checkout is settled by HyperPay's answer alone).
    const payment = await this.prisma.payment.findFirst({ where: { id: paymentId, checkoutId: null, booking: { customerId } } });
    if (!payment) throw notFound();
    await this.markPaid(payment.id, `dev_${payment.id}`, payment.amountHalalas);
  }

  async markPaid(paymentId: string, providerRef: string, amountHalalas: number) {
    const confirmedBooking = await this.prisma.$transaction(async (tx) => {
      const payment = await tx.payment.findUnique({ where: { id: paymentId } });
      if (!payment) throw notFound();
      if (payment.amountHalalas !== amountHalalas) {
        this.logger.error(`Amount mismatch on payment ${paymentId}: expected ${payment.amountHalalas}, got ${amountHalalas}`);
        await tx.payment.updateMany({ where: { id: paymentId, status: 'PENDING' }, data: { status: 'FAILED', providerRef } });
        return null;
      }
      // FAILED too: a success reported after a decline/timeout (e.g. a late webhook) is the truth — the money was taken.
      const paid = await tx.payment.updateMany({
        where: { id: paymentId, status: { in: ['PENDING', 'FAILED'] } },
        data: { status: 'PAID', providerRef, paidAt: new Date() },
      });
      if (paid.count !== 1) return null; // already processed

      const confirmed = await tx.booking.updateMany({ where: { id: payment.bookingId, status: 'PENDING_PAYMENT' }, data: { status: 'UPCOMING' } });
      if (confirmed.count !== 1) {
        // Paid after the hold expired / booking cancelled → money must go back. Flag for refund.
        this.logger.warn(`Payment ${paymentId} captured for non-pending booking ${payment.bookingId} — needs refund`);
        const b = await tx.booking.update({ where: { id: payment.bookingId }, data: { refundHalalas: { increment: amountHalalas } }, select: { customerId: true } });
        // Full refund of this payment, through the refund policy (automatic or staff approval).
        await this.refunds.request(tx, {
          refKey: `payment:${paymentId}`,
          bookingId: payment.bookingId,
          customerId: b.customerId,
          amountHalalas,
          cancelledBy: 'system',
          reason: 'late_payment',
        });
        return null;
      }
      return payment.bookingId;
    });
    if (confirmedBooking) this.notifications.bookingPaid(confirmedBooking);
  }
}
