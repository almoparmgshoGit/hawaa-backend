import 'dotenv/config';
import { z } from 'zod';

/**
 * Environment is validated once at boot. A missing/weak secret stops the process instead of
 * running with an insecure default (Weak JWT Secret, Exposed/Misconfigured env).
 */
const secret = (name: string) =>
  z.string().min(43, `${name} must be at least 32 random bytes (base64url ≥ 43 chars)`);

const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(4000),
    TRUST_PROXY: z.coerce.number().int().min(0).max(5).default(0),
    CORS_ORIGINS: z
      .string()
      .default('')
      .transform((s) => s.split(',').map((o) => o.trim()).filter(Boolean))
      .pipe(z.array(z.url({ protocol: /^https?$/ }))),
    DATABASE_URL: z.string().startsWith('postgresql://'),
    JWT_ACCESS_SECRET: secret('JWT_ACCESS_SECRET'),
    ADMIN_JWT_ACCESS_SECRET: secret('ADMIN_JWT_ACCESS_SECRET'),
    /** Guest (visitor) tokens. Optional: without it a key is derived from JWT_ACCESS_SECRET (still separate from user tokens). */
    GUEST_JWT_SECRET: secret('GUEST_JWT_SECRET').optional(),
    /** «تحديث جديد» push after an app OTA release (npm run update in hawaa-app sends it). Unset = the endpoint is off. */
    RELEASE_PUSH_SECRET: secret('RELEASE_PUSH_SECRET').optional(),
    OTP_HMAC_SECRET: secret('OTP_HMAC_SECRET'),
    REFRESH_TOKEN_PEPPER: secret('REFRESH_TOKEN_PEPPER'),
    DATA_ENCRYPTION_KEY: z
      .string()
      .refine((k) => Buffer.from(k, 'base64').length === 32, 'DATA_ENCRYPTION_KEY must be 32 bytes, base64'),
    PAYMENT_WEBHOOK_SECRET: secret('PAYMENT_WEBHOOK_SECRET'),
    /** Shared with hawaa-admin (on its own server): lets it pass the admin's real IP. Optional; ≥ 32 random bytes. */
    DASHBOARD_PROXY_SECRET: secret('DASHBOARD_PROXY_SECRET').optional(),
    UPLOAD_DIR: z.string().default('./storage/uploads'),
    /**
     * Shared expert links (https://<domain>/e/<expertId>) open the app directly via Android App Links / iOS Universal
     * Links when these are set: the SHA-256 fingerprints of the app's signing certificates (Play Console › App signing,
     * plus the upload/EAS key for side-loaded APKs), comma-separated, and the Apple Team ID. Unset → the link opens a
     * small page with an «افتحي في التطبيق» button instead.
     */
    ANDROID_APP_CERT_SHA256: z
      .string()
      .default('')
      .transform((s) => s.split(',').map((f) => f.trim().toUpperCase()).filter(Boolean))
      .pipe(z.array(z.string().regex(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/, 'ANDROID_APP_CERT_SHA256: AA:BB:… (32 bytes)'))),
    APPLE_TEAM_ID: z.string().regex(/^[A-Z0-9]{10}$/).optional(),
    /** Store pages offered on the shared-link page when the app isn't installed. */
    PLAY_STORE_URL: z.url({ protocol: /^https$/ }).default('https://play.google.com/store/apps/details?id=com.hawaa.app'),
    APP_STORE_URL: z.url({ protocol: /^https$/ }).optional(),
    /** Optional: only needed when "enhanced push security" is enabled for the Expo project. */
    EXPO_ACCESS_TOKEN: z.string().min(20).optional(),
    /** false = notifications are stored in the inbox but no push is sent (tests / offline dev). */
    PUSH_ENABLED: z
      .enum(['true', 'false'])
      .default('true')
      .transform((v) => v === 'true'),
    /** Length of codes printed to the console (development, no Authentica key). Authentica's length is set in the dashboard. */
    OTP_LENGTH: z.coerce.number().int().min(4).max(8).default(4),
    /** Dev only: also return the OTP in the API response so the app prints it in the Metro console. */
    OTP_DEV_ECHO: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),
  })
  .superRefine((e, ctx) => {
    if (e.NODE_ENV === 'production' && e.OTP_DEV_ECHO) {
      ctx.addIssue({ code: 'custom', path: ['OTP_DEV_ECHO'], message: 'OTP_DEV_ECHO is not allowed in production' });
    }
    const secrets = [e.JWT_ACCESS_SECRET, e.ADMIN_JWT_ACCESS_SECRET, e.OTP_HMAC_SECRET, e.REFRESH_TOKEN_PEPPER, e.PAYMENT_WEBHOOK_SECRET];
    if (e.DASHBOARD_PROXY_SECRET) secrets.push(e.DASHBOARD_PROXY_SECRET);
    if (e.GUEST_JWT_SECRET) secrets.push(e.GUEST_JWT_SECRET);
    if (e.RELEASE_PUSH_SECRET) secrets.push(e.RELEASE_PUSH_SECRET);
    if (new Set(secrets).size !== secrets.length) {
      ctx.addIssue({ code: 'custom', path: ['JWT_ACCESS_SECRET'], message: 'every secret must be different' });
    }
  });

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  // Only variable names and reasons — never values.
  const issues = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
  console.error(`Invalid environment configuration:\n${issues}`);
  process.exit(1);
}

export const env = Object.freeze(parsed.data);
export const isProd = env.NODE_ENV === 'production';

/** Token lifetimes and abuse limits — one place to review them. */
export const limits = Object.freeze({
  accessTokenTtlSec: 15 * 60,
  adminAccessTokenTtlSec: 10 * 60,
  /** Visitor (وضع الزائر) token: browsing-only routes, renewed by the app every 30 minutes. */
  guestTokenTtlSec: 30 * 60,
  refreshTokenTtlDays: 30,
  adminRefreshTokenTtlHours: 12,
  otpTtlSec: 5 * 60,
  otpResendCooldownSec: 45,
  otpMaxPerPhonePerHour: 5,
  otpMaxPerIpPerHour: 20,
  otpMaxAttempts: 5,
  /** Failed OTP verifications across challenges before the phone is locked for an hour. */
  otpMaxFailuresPerHour: 10,
  /** Expert phone + password sign-in: failures in a row before it locks, and for how long (the SMS code still works). */
  userMaxFailedLogins: 5,
  userLockMinutes: 15,
  adminMaxFailedLogins: 5,
  adminLockMinutes: 15,
  /** «نسيت كلمة المرور» by SMS: code lifetime, tries per code, codes per account per hour, resend cooldown. */
  adminResetTtlMinutes: 10,
  adminResetMaxAttempts: 5,
  adminResetMaxPerHour: 3,
  adminResetCooldownSec: 60,
  jsonBodyLimit: '100kb',
  uploadMaxBytes: 5 * 1024 * 1024,
  pageSizeMax: 50,
});
