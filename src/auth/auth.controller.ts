import { Body, Controller, Get, HttpCode, Post, Put } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';

import {
  type AdminPrincipal,
  AdminApi,
  ClientInfo,
  CurrentAdmin,
  CurrentUser,
  Public,
  type UserPrincipal,
} from '../common/auth-context.js';
import { saudiPhone } from '../common/schemas.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { AdminAuthService } from './admin-auth.service.js';
import { AdminPasswordResetService, type ResetIdentifier } from './admin-password-reset.service.js';
import { OtpService } from './otp.service.js';
import { PasswordLoginService } from './password-login.service.js';
import { strongPassword, userPassword } from './passwords.js';
import { TokensService } from './tokens.service.js';

const requestOtpSchema = z.strictObject({ phone: saudiPhone });
const verifyOtpSchema = z.strictObject({ phone: saudiPhone, code: z.string().regex(/^\d{4,8}$/) });
const refreshSchema = z.strictObject({ refreshToken: z.string().min(20).max(200) });
const passwordLoginSchema = z.strictObject({ phone: saudiPhone, password: z.string().min(1).max(128) });
const passwordResetSchema = z.strictObject({ phone: saudiPhone, code: z.string().regex(/^\d{4,8}$/), newPassword: userPassword });

/** Strict per-IP limits on top of the global throttle (Brute Force on API). */
const AUTH_LIMIT = { default: { limit: 10, ttl: 60_000 } };

@Controller('auth')
export class AuthController {
  constructor(
    private readonly otp: OtpService,
    private readonly tokens: TokensService,
    private readonly passwords: PasswordLoginService,
  ) {}

  /**
   * وضع الزائر: a short-lived visitor token for the browsing routes (@GuestApi). The app gets one on start and a new one
   * before it expires (30 min). Per-IP limit so tokens can't be farmed.
   */
  @Public()
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post('guest')
  @HttpCode(200)
  guest() {
    return this.tokens.issueGuest();
  }

  /** «دخول الخبيرة» — phone + password. */
  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('password/login')
  @HttpCode(200)
  passwordLogin(@Body({ schema: passwordLoginSchema }) body: z.infer<typeof passwordLoginSchema>, @ClientInfo() client: ClientInfo) {
    return this.passwords.login(body.phone, body.password, client);
  }

  /** «نسيت كلمة المرور» — the code from POST otp/request + a new password → signed in, other sessions ended. */
  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('password/reset')
  @HttpCode(200)
  passwordReset(@Body({ schema: passwordResetSchema }) body: z.infer<typeof passwordResetSchema>, @ClientInfo() client: ClientInfo) {
    return this.otp.resetPassword(body.phone, body.code, body.newPassword, client);
  }

  @Public()
  @Throttle(AUTH_LIMIT)
  @Post('otp/request')
  @HttpCode(200)
  requestOtp(@Body({ schema: requestOtpSchema }) body: z.infer<typeof requestOtpSchema>, @ClientInfo() client: ClientInfo) {
    return this.otp.request(body.phone, client);
  }

  @Public()
  @Throttle(AUTH_LIMIT)
  @Post('otp/verify')
  @HttpCode(200)
  verifyOtp(@Body({ schema: verifyOtpSchema }) body: z.infer<typeof verifyOtpSchema>, @ClientInfo() client: ClientInfo) {
    return this.otp.verify(body.phone, body.code, client);
  }

  @Public()
  @Throttle(AUTH_LIMIT)
  @Post('refresh')
  @HttpCode(200)
  refresh(@Body({ schema: refreshSchema }) body: z.infer<typeof refreshSchema>) {
    return this.tokens.refresh('user', body.refreshToken);
  }

  @Post('logout')
  @HttpCode(204)
  async logout(@CurrentUser() user: UserPrincipal) {
    await this.tokens.revokeSession(user.sessionId, 'logout');
  }

  @Post('logout-all')
  @HttpCode(204)
  async logoutAll(@CurrentUser() user: UserPrincipal) {
    await this.tokens.revokeAll('user', user.id, 'logout_all');
  }
}

const adminLoginSchema = z.strictObject({
  email: z.email().max(254).transform((e) => e.toLowerCase()),
  password: z.string().min(1).max(128),
});
const changePasswordSchema = z.strictObject({ currentPassword: z.string().min(1).max(128), newPassword: strongPassword });
/** Email or Saudi mobile — whichever she remembers. */
const forgotPasswordSchema = z.strictObject({
  identifier: z
    .string()
    .trim()
    .min(3)
    .max(254)
    .transform((v, ctx): ResetIdentifier => {
      if (v.includes('@')) {
        const email = z.email().safeParse(v.toLowerCase());
        if (email.success) return { email: email.data };
      } else {
        const phone = saudiPhone.safeParse(v);
        if (phone.success) return { phone: phone.data };
      }
      ctx.addIssue({ code: 'custom', message: 'أدخلي بريداً إلكترونياً أو رقم جوال صحيحاً' });
      return z.NEVER;
    }),
});
const resetPasswordSchema = z.strictObject({
  ticket: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  // 6 digits from the console (development) or Authentica's length (4–8, set in the dashboard).
  code: z.string().regex(/^\d{4,8}$/),
  newPassword: strongPassword,
});
/** Own recovery phone. null removes it. Needs the current password (a stolen session alone can't redirect recovery). */
const recoveryPhoneSchema = z.strictObject({ password: z.string().min(1).max(128), phone: saudiPhone.nullable() });
const mfaCode = z.string().regex(/^\d{6}$/);
const adminMfaLoginSchema = z.strictObject({ mfaTicket: z.string().min(20).max(1024), code: mfaCode });
const mfaEnableSchema = z.strictObject({ code: mfaCode });
const mfaDisableSchema = z.strictObject({ password: z.string().min(1).max(128), code: mfaCode });

@AdminApi()
@Controller('admin/auth')
export class AdminAuthController {
  constructor(
    private readonly auth: AdminAuthService,
    private readonly resets: AdminPasswordResetService,
    private readonly tokens: TokensService,
    private readonly prisma: PrismaService,
  ) {}

  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('login')
  @HttpCode(200)
  login(@Body({ schema: adminLoginSchema }) body: z.infer<typeof adminLoginSchema>, @ClientInfo() client: ClientInfo) {
    return this.auth.login(body.email, body.password, client);
  }

  /** «نسيت كلمة المرور» step 1 — always the same answer (a ticket), whether the account exists or not. */
  @Public()
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  @Post('password/forgot')
  @HttpCode(200)
  forgotPassword(@Body({ schema: forgotPasswordSchema }) body: z.infer<typeof forgotPasswordSchema>, @ClientInfo() client: ClientInfo) {
    return this.resets.request(body.identifier, client);
  }

  /** Step 2 — ticket + SMS code + new password. Ends every session. */
  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('password/reset')
  @HttpCode(204)
  async resetPassword(@Body({ schema: resetPasswordSchema }) body: z.infer<typeof resetPasswordSchema>, @ClientInfo() client: ClientInfo) {
    await this.resets.reset(body.ticket, body.code, body.newPassword, client);
  }

  /** Second step when two-factor is on (the ticket comes from POST login). */
  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('login/mfa')
  @HttpCode(200)
  loginMfa(@Body({ schema: adminMfaLoginSchema }) body: z.infer<typeof adminMfaLoginSchema>, @ClientInfo() client: ClientInfo) {
    return this.auth.loginMfa(body.mfaTicket, body.code, client);
  }

  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('mfa/setup')
  @HttpCode(200)
  mfaSetup(@CurrentAdmin() admin: AdminPrincipal) {
    return this.auth.mfaSetup(admin);
  }

  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('mfa/enable')
  @HttpCode(204)
  async mfaEnable(@CurrentAdmin() admin: AdminPrincipal, @Body({ schema: mfaEnableSchema }) body: z.infer<typeof mfaEnableSchema>, @ClientInfo() client: ClientInfo) {
    await this.auth.mfaEnable(admin, body.code, client);
  }

  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('mfa/disable')
  @HttpCode(204)
  async mfaDisable(@CurrentAdmin() admin: AdminPrincipal, @Body({ schema: mfaDisableSchema }) body: z.infer<typeof mfaDisableSchema>, @ClientInfo() client: ClientInfo) {
    await this.auth.mfaDisable(admin, body.password, body.code, client);
  }

  @Public()
  @Throttle(AUTH_LIMIT)
  @Post('refresh')
  @HttpCode(200)
  refresh(@Body({ schema: refreshSchema }) body: z.infer<typeof refreshSchema>) {
    return this.tokens.refresh('admin', body.refreshToken);
  }

  @Get('me')
  async me(@CurrentAdmin() admin: AdminPrincipal) {
    const a = await this.prisma.adminUser.findUniqueOrThrow({
      where: { id: admin.id },
      select: { id: true, name: true, email: true, phone: true, mfaEnabledAt: true, role: { select: { id: true, label: true } } },
    });
    return { id: a.id, name: a.name, email: a.email, phone: a.phone, role: a.role.id, roleLabel: a.role.label, permissions: admin.permissions, mfaEnabled: !!a.mfaEnabledAt };
  }

  @Post('logout')
  @HttpCode(204)
  async logout(@CurrentAdmin() admin: AdminPrincipal) {
    await this.tokens.revokeSession(admin.sessionId, 'logout');
  }

  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Put('phone')
  @HttpCode(204)
  async setRecoveryPhone(
    @CurrentAdmin() admin: AdminPrincipal,
    @Body({ schema: recoveryPhoneSchema }) body: z.infer<typeof recoveryPhoneSchema>,
    @ClientInfo() client: ClientInfo,
  ) {
    await this.auth.setRecoveryPhone(admin, body.password, body.phone, client);
  }

  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('change-password')
  @HttpCode(204)
  async changePassword(
    @CurrentAdmin() admin: AdminPrincipal,
    @Body({ schema: changePasswordSchema }) body: z.infer<typeof changePasswordSchema>,
    @ClientInfo() client: ClientInfo,
  ) {
    await this.auth.changePassword(admin, body.currentPassword, body.newPassword, client);
  }
}
