import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { effectivePermissions } from '../common/admin-permissions.js';
import { Reflector } from '@nestjs/core';

import {
  AUDIENCE,
  type AuthedRequest,
  IS_GUEST,
  IS_PUBLIC,
  PERMISSIONS,
  ROLES,
} from '../common/auth-context.js';
import { forbidden, unauthorized } from '../common/errors.js';
import type { AdminPermission, UserRole } from '../generated/prisma/enums.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { type Audience, TokensService } from './tokens.service.js';

/**
 * Global guard — every route is authenticated unless marked @Public().
 *  1. Bearer token from the Authorization header only (never from the URL/query → no token leakage in logs/referrers).
 *  2. Signature + claims verified for the route's audience (app vs admin).
 *  3. Session looked up in the DB: revoked / expired sessions and blocked accounts fail immediately (real logout & revocation).
 *  4. Role / permissions come from the DATABASE, not from token claims (no role-claim tampering, instant demotion).
 *  5. @GuestApi() routes (browsing) also take a 30-minute visitor token — and nothing else does.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly tokens: TokensService,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(ctx: ExecutionContext) {
    const targets = [ctx.getHandler(), ctx.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, targets)) return true;

    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    let audience: Audience = this.reflector.getAllAndOverride<Audience>(AUDIENCE, targets) ?? 'user';

    const header = req.get('authorization');
    const match = header?.match(/^Bearer ([^\s]+)$/);
    if (!match) throw unauthorized();

    // Browsing routes (وضع الزائر): a guest token is enough; otherwise the caller's own user/admin token (checked fully below).
    if (this.reflector.getAllAndOverride<boolean>(IS_GUEST, targets)) {
      const guest = await this.tokens.verifyGuest(match[1]);
      if (guest) {
        req.principal = { kind: 'guest', id: guest.guestId };
        return true;
      }
      if (!(await this.tokens.verifyAccess('user', match[1]))) audience = 'admin';
    }
    const claims = await this.tokens.verifyAccess(audience, match[1]);
    if (!claims) throw unauthorized('invalid_token', 'انتهت الجلسة، سجّلي الدخول مجدداً');

    const session = await this.prisma.session.findUnique({
      where: { id: claims.sessionId },
      include: {
        user: { select: { id: true, role: true, status: true } },
        admin: { select: { id: true, status: true, roleId: true, role: { select: { permissions: true, locked: true } } } },
      },
    });
    const now = new Date();
    if (!session || session.revokedAt || session.expiresAt <= now) throw unauthorized('invalid_token', 'انتهت الجلسة، سجّلي الدخول مجدداً');

    if (audience === 'user') {
      const user = session.user;
      if (session.kind !== 'USER' || !user || user.id !== claims.subject) throw unauthorized('invalid_token');
      if (user.status !== 'ACTIVE') throw forbidden('account_blocked', 'تم إيقاف الحساب، تواصلي مع الدعم');
      req.principal = { kind: 'user', id: user.id, role: user.role, sessionId: session.id };

      const roles = this.reflector.getAllAndOverride<UserRole[]>(ROLES, targets);
      if (roles?.length && !roles.includes(user.role)) throw forbidden();
      return true;
    }

    const admin = session.admin;
    if (session.kind !== 'ADMIN' || !admin || admin.id !== claims.subject) throw unauthorized('invalid_token');
    if (admin.status !== 'ACTIVE') throw forbidden('account_suspended', 'الحساب موقوف');
    const permissions = effectivePermissions(admin.role);
    req.principal = { kind: 'admin', id: admin.id, roleId: admin.roleId, permissions, sessionId: session.id };

    const needed = this.reflector.getAllAndMerge<AdminPermission[]>(PERMISSIONS, targets) ?? [];
    if (needed.some((p) => !permissions.includes(p))) throw forbidden();
    return true;
  }
}
