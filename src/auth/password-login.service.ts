import { Injectable } from '@nestjs/common';

import type { ClientInfo } from '../common/auth-context.js';
import { badRequest, tooMany } from '../common/errors.js';
import { limits } from '../config/env.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { OtpService } from './otp.service.js';
import { dummyVerify, verifyPassword } from './passwords.js';

const WRONG = () => badRequest('invalid_credentials', 'رقم الجوال أو كلمة المرور غير صحيحة');

/**
 * «دخول الخبيرة» — phone + password (the password she set when applying, or via «نسيت كلمة المرور»).
 * - Same answer for an unknown number, a number without a password and a wrong password; a dummy hash keeps the
 *   timing the same (User Enumeration).
 * - 5 failures in a row lock password sign-in for 15 min (Brute Force / Credential Stuffing); the SMS code
 *   («دخول سريع») still works for the real owner. The per-IP throttle sits on the route.
 */
@Injectable()
export class PasswordLoginService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly otp: OtpService,
  ) {}

  async login(phone: string, password: string, client: ClientInfo) {
    const now = new Date();
    const user = await this.prisma.user.findUnique({
      where: { phone },
      select: { id: true, role: true, firstName: true, status: true, passwordHash: true, passwordFailures: true, passwordLockedUntil: true },
    });
    if (!user?.passwordHash) {
      await dummyVerify(password);
      throw WRONG();
    }
    if (user.passwordLockedUntil && user.passwordLockedUntil > now) {
      throw tooMany('password_locked', 'تم إيقاف الدخول بكلمة المرور مؤقتاً — ادخلي بالدخول السريع أو حاولي بعد قليل');
    }

    if (!(await verifyPassword(user.passwordHash, password))) {
      // Atomic increment → parallel guesses can't slip past the limit.
      const { passwordFailures } = await this.prisma.user.update({
        where: { id: user.id },
        data: { passwordFailures: { increment: 1 } },
        select: { passwordFailures: true },
      });
      if (passwordFailures >= limits.userMaxFailedLogins) {
        await this.prisma.user.update({
          where: { id: user.id },
          data: { passwordFailures: 0, passwordLockedUntil: new Date(now.getTime() + limits.userLockMinutes * 60_000) },
        });
      }
      throw WRONG();
    }

    if (user.passwordFailures || user.passwordLockedUntil) {
      await this.prisma.user.update({ where: { id: user.id }, data: { passwordFailures: 0, passwordLockedUntil: null } });
    }
    return this.otp.signIn(user, client);
  }
}
