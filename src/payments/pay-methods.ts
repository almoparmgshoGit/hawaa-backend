import { isProd } from '../config/env.js';
import type { PlatformSettings } from '../generated/prisma/client.js';

/**
 * Methods the app may offer: switched on in the settings AND payable — HyperPay has a token + an entity for it, or
 * (development without a token) the payment is confirmed directly. STC Pay isn't wired to HyperPay yet.
 * Pure (no decryption) so GET /app-config can use it too.
 */
export function availablePayMethods(s: PlatformSettings): Record<'mada' | 'card' | 'applePay' | 'stcPay', boolean> {
  const devDirect = !s.hyperpayTokenEnc && !isProd;
  const live = !!s.hyperpayTokenEnc;
  return {
    mada: s.paymentMadaEnabled && (devDirect || (live && !!s.hyperpayEntityMada)),
    card: s.paymentCardEnabled && (devDirect || (live && !!s.hyperpayEntityCard)),
    applePay: s.paymentApplePayEnabled && (devDirect || (live && !!s.hyperpayEntityApplePay)),
    stcPay: s.paymentStcPayEnabled && devDirect,
  };
}

