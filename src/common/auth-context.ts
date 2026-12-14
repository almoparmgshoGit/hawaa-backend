import { createParamDecorator, type ExecutionContext, SetMetadata } from '@nestjs/common';
import type { Request } from 'express';

import type { AdminPermission, UserRole } from '../generated/prisma/enums.js';

/** Who is calling — resolved by AuthGuard from the token AND the database, never from token claims alone. */
export type UserPrincipal = { kind: 'user'; id: string; role: UserRole; sessionId: string };
export type AdminPrincipal = { kind: 'admin'; id: string; roleId: string; permissions: AdminPermission[]; sessionId: string };
/** A visitor (وضع الزائر) — only ever set on @GuestApi() routes. */
export type GuestPrincipal = { kind: 'guest'; id: string };
export type Principal = UserPrincipal | AdminPrincipal | GuestPrincipal;

export type AuthedRequest = Request & { principal?: Principal; requestId: string };

export const IS_PUBLIC = 'auth:public';
export const IS_GUEST = 'auth:guest';
export const AUDIENCE = 'auth:audience';
export const ROLES = 'auth:roles';
export const PERMISSIONS = 'auth:permissions';

/** No authentication required. Everything else is authenticated by default (Missing Authorization). */
export const Public = () => SetMetadata(IS_PUBLIC, true);

/**
 * Browsing data for visitors (وضع الزائر): needs a token — a 30-minute guest token (POST /auth/guest), or a signed-in
 * user's / admin's own token. No personal data may be served from these routes.
 */
export const GuestApi = () => SetMetadata(IS_GUEST, true);

/** Controller for the admin dashboard: only admin-audience tokens are accepted. */
export const AdminApi = () => SetMetadata(AUDIENCE, 'admin');

/** Restrict an app route to user roles (Broken Function Level Authorization). */
export const Roles = (...roles: UserRole[]) => SetMetadata(ROLES, roles);

/** Admin route requires ALL of these permissions. */
export const RequirePermissions = (...perms: AdminPermission[]) => SetMetadata(PERMISSIONS, perms);

export const CurrentUser = createParamDecorator((_: unknown, ctx: ExecutionContext): UserPrincipal => {
  const p = ctx.switchToHttp().getRequest<AuthedRequest>().principal;
  if (p?.kind !== 'user') throw new Error('CurrentUser used on a route without a user principal');
  return p;
});

export const CurrentAdmin = createParamDecorator((_: unknown, ctx: ExecutionContext): AdminPrincipal => {
  const p = ctx.switchToHttp().getRequest<AuthedRequest>().principal;
  if (p?.kind !== 'admin') throw new Error('CurrentAdmin used on a route without an admin principal');
  return p;
});

/** Client metadata for sessions/audit — sanitised, length-capped. */
export const ClientInfo = createParamDecorator((_: unknown, ctx: ExecutionContext) => {
  const req = ctx.switchToHttp().getRequest<AuthedRequest>();
  return { ip: req.ip ?? null, userAgent: clean(req.get('user-agent'), 200) };
});
export type ClientInfo = { ip: string | null; userAgent: string | null };

/** Strip CR/LF and control chars before anything user-controlled reaches logs (Log Injection / CRLF). */
export function clean(value: string | undefined | null, max = 200) {
  if (!value) return null;
  return value.replace(/[\u0000-\u001F\u007F]/g, ' ').slice(0, max);
}
