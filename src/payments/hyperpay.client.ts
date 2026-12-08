import { createDecipheriv } from 'node:crypto';

import { Injectable } from '@nestjs/common';

const TIMEOUT_MS = 15_000;

export type HyperpayMode = 'test' | 'live';
export type HyperpayCredentials = { mode: HyperpayMode; token: string };

/** API host. Test = HyperPay's UAT (eu-test), live = production (eu-prod). */
export const hyperpayHost = (mode: HyperpayMode) => (mode === 'live' ? 'https://eu-prod.oppwa.com' : 'https://eu-test.oppwa.com');

/** HyperPay refused the request or could not be reached. code = its result.code when there was one. */
export class HyperpayError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    message: string,
  ) {
    super(message);
    this.name = 'HyperpayError';
  }
}

// Result codes — https://hyperpay.docs.oppwa.com/reference/resultCodes (dots escaped here).
const SUCCESS = /^(000\.000\.|000\.100\.1|000\.[36]|000\.400\.1[12]0)/;
/** Succeeded but flagged for manual review — money may be taken; staff decides. Treated as pending here. */
const REVIEW = /^(000\.400\.0[^3]|000\.400\.100)/;
const PENDING = /^(000\.200|800\.400\.5|100\.400\.500)/;
/**
 * Codes about OUR request, not the payment (auth/config/system/communication/format, throttling): the payment's
 * real state is unknown → never treated as a decline.
 */
const NOT_A_RESULT = /^(800\.900|800\.120\.100|600\.|800\.[56]|999\.|900\.|200\.[123]|100\.[53][07])/;

export type PaymentOutcome = 'paid' | 'pending' | 'failed';
export const outcomeOf = (code: string): PaymentOutcome =>
  SUCCESS.test(code) ? 'paid' : REVIEW.test(code) || PENDING.test(code) ? 'pending' : 'failed';

export type CheckoutRequest = {
  entityId: string;
  /** Halalas → "123.45". */
  amountHalalas: number;
  /** Our Payment id — comes back in the status/webhook and is checked there. */
  merchantTransactionId: string;
  customer: { givenName: string; surname: string; mobile?: string };
  billing: { street1: string; city: string; state: string };
};

export type PaymentResult = {
  /** HyperPay's payment id (null while nothing was attempted). */
  id: string | null;
  code: string;
  description: string;
  amountHalalas: number | null;
  currency: string | null;
  merchantTransactionId: string | null;
  brand: string | null;
};

type Body = Record<string, unknown>;

/**
 * HyperPay server-to-server API (https://hyperpay.docs.oppwa.com/integrations/mobile-sdk):
 *  1. prepareCheckout (server → HyperPay) with the amount decided HERE → checkout id.
 *  2. The customer pays on HyperPay's native SDK screen in the app (card data never touches our servers).
 *  3. paymentStatus (server → HyperPay) — the only source of truth, together with the encrypted webhook.
 * The token travels only in the Authorization header to the fixed oppwa host; redirects are never followed.
 */
@Injectable()
export class HyperpayClient {
  async prepareCheckout(creds: HyperpayCredentials, req: CheckoutRequest): Promise<{ id: string }> {
    const form = new URLSearchParams({
      entityId: req.entityId,
      amount: (req.amountHalalas / 100).toFixed(2),
      currency: 'SAR',
      paymentType: 'DB',
      merchantTransactionId: req.merchantTransactionId,
      'customer.givenName': req.customer.givenName,
      'customer.surname': req.customer.surname,
      ...(req.customer.mobile && { 'customer.mobile': req.customer.mobile }),
      'billing.street1': req.billing.street1,
      'billing.city': req.billing.city,
      'billing.state': req.billing.state,
      'billing.country': 'SA',
    });
    // UAT: route to the acquirers' test systems (needed for mada) — never sent live (HyperPay declines it there).
    if (creds.mode === 'test') {
      form.set('testMode', 'EXTERNAL');
      form.set('customParameters[3DS2_enrolled]', 'true');
    }
    const { status, body } = await this.request(creds, 'POST', '/v1/checkouts', form);
    const code = resultCode(body);
    if (status < 200 || status >= 300 || typeof body.id !== 'string' || !/^000\.200\./.test(code ?? '')) {
      throw new HyperpayError(status, code, `checkout refused (HTTP ${status}${code ? `, ${code}` : ''}): ${describe(body)}`);
    }
    return { id: body.id };
  }

  /** The checkout's payment — by OUR stored checkout id + entity, never a path from the browser. */
  async paymentStatus(creds: HyperpayCredentials, checkoutId: string, entityId: string): Promise<PaymentResult> {
    if (!/^[A-Za-z0-9.\-]{10,64}$/.test(checkoutId)) throw new HyperpayError(0, null, 'bad checkout id');
    const { status, body } = await this.request(creds, 'GET', `/v1/checkouts/${checkoutId}/payment?entityId=${encodeURIComponent(entityId)}`);
    const code = resultCode(body);
    // Only a real answer about the payment counts (HTTP 200, or 400 for a declined payment). Anything else — our
    // token refused, throttled, HyperPay down — says nothing about her card: the caller keeps the payment open.
    if (!code || (status !== 200 && status !== 400) || NOT_A_RESULT.test(code)) {
      throw new HyperpayError(status, code, `status unavailable (HTTP ${status}${code ? `, ${code}` : ''}): ${describe(body)}`);
    }
    return parseResult(body, code);
  }

  private async request(creds: HyperpayCredentials, method: 'GET' | 'POST', path: string, form?: URLSearchParams) {
    let response: Response;
    try {
      response = await fetch(`${hyperpayHost(creds.mode)}${path}`, {
        method,
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${creds.token}`,
          ...(form && { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' }),
        },
        ...(form && { body: form.toString() }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: 'manual',
      });
    } catch (error) {
      const reason = error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'network error';
      throw new HyperpayError(0, null, `${path.split('?')[0]}: ${reason}`);
    }
    let body: Body = {};
    try {
      const parsed: unknown = JSON.parse(await response.text());
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed as Body;
    } catch {
      // Not JSON: the HTTP status decides.
    }
    return { status: response.status, body };
  }
}

/**
 * HyperPay webhook (https://hyperpay.docs.oppwa.com/tutorials/webhooks): AES-256-GCM with the 64-hex secret from
 * the portal; IV and auth tag (hex) in headers; body = hex ciphertext (text/plain) or {"encryptedBody": hex}.
 * A wrong key / tampered body fails the GCM tag check → throws.
 */
export function decryptWebhook(keyHex: string, ivHex: string, tagHex: string, bodyHex: string): unknown {
  const decipher = createDecipheriv('aes-256-gcm', Buffer.from(keyHex, 'hex'), Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  const plain = Buffer.concat([decipher.update(Buffer.from(bodyHex, 'hex')), decipher.final()]).toString('utf8');
  return JSON.parse(plain);
}

export function parseResult(body: Body, code = resultCode(body) ?? ''): PaymentResult {
  const result = (body.result ?? {}) as Body;
  const amount = typeof body.amount === 'string' && /^\d{1,10}\.\d{2}$/.test(body.amount) ? Math.round(Number(body.amount) * 100) : null;
  return {
    id: typeof body.id === 'string' ? body.id : null,
    code,
    description: typeof result.description === 'string' ? result.description.slice(0, 200) : '',
    amountHalalas: amount,
    currency: typeof body.currency === 'string' ? body.currency : null,
    merchantTransactionId: typeof body.merchantTransactionId === 'string' ? body.merchantTransactionId : null,
    brand: typeof body.paymentBrand === 'string' ? body.paymentBrand : null,
  };
}

function resultCode(body: Body): string | null {
  const code = (body.result as Body | undefined)?.code;
  return typeof code === 'string' && /^\d{3}\.\d{3}\.\d{3}$/.test(code) ? code : null;
}

function describe(body: Body): string {
  const d = (body.result as Body | undefined)?.description;
  return (typeof d === 'string' ? d : 'no description').slice(0, 160);
}
