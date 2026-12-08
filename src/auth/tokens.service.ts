import { Injectable, Logger } from '@nestjs/common';
import { errors as joseErrors, jwtVerify, SignJWT } from 'jose';

import { env, limits } from '../config/env.js';
import { type ClientInfo, clean } from '../common/auth-context.js';
import { hmac, randomToken } from '../common/crypto.js';
import { unauthorized } from '../common/errors.js';
import { PrismaService } from '../prisma/prisma.service.js';

export type Audience = 'user' | 'admin';

const ISSUER = 'hawaa-api';
const TOKEN_TYPE = 'at+jwt';
/** Each audience has its own secret AND aud claim: a customer token can never pass as an admin token (Cross-JWT Confusion). */
const AUDIENCES = {
  user: { aud: 'hawaa-app', key: new TextEncoder().encode(env.JWT_ACCESS_SECRET), ttl: limits.accessTokenTtlSec },
  admin: { aud: 'hawaa-admin', key: new TextEncoder().encode(env.ADMIN_JWT_ACCESS_SECRET), ttl: limits.adminAccessTokenTtlSec },
} as const;

export type TokenPair = { accessToken: string; accessTokenExpiresIn: number; refreshToken: string; refreshTokenExpiresAt: string };

/**
 * Access tokens: short-lived JWT, HS256 only, with typ/iss/aud/sub/sid/exp/iat/jti all required.
 * Refresh tokens: opaque random strings stored only as a keyed hash, single-use and rotated on
 * every refresh; presenting an already-used one revokes the whole session (Refresh Token Reuse/Theft).
 */
@Injectable()
export class TokensService {
  private readonly logger = new Logger('Tokens');

  constructor(private readonly prisma: PrismaService) {}

  private refreshTtlMs(aud: Audience) {
    return aud === 'admin' ? limits.adminRefreshTokenTtlHours * 3_600_000 : limits.refreshTokenTtlDays * 86_400_000;
  }

  private hashRefresh = (token: string) => hmac(env.REFRESH_TOKEN_PEPPER, token);

  private async signAccess(aud: Audience, subject: string, sessionId: string) {
    const cfg = AUDIENCES[aud];
    return new SignJWT({ sid: sessionId })
      .setProtectedHeader({ alg: 'HS256', typ: TOKEN_TYPE })
      .setIssuer(ISSUER)
      .setAudience(cfg.aud)
      .setSubject(subject)
      .setIssuedAt()
      .setNotBefore('0s')
      .setExpirationTime(`${cfg.ttl}s`)
      .setJti(randomToken().slice(0, 22))
      .sign(cfg.key);
  }

  /** Verifies signature + claims. Returns null for any invalid token (callers answer with a generic 401). */
  async verifyAccess(aud: Audience, token: string) {
    // JWS compact form only, bounded length — no JWE, no nested tokens, no giant headers.
    if (token.length > 2048 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) return null;
    const cfg = AUDIENCES[aud];
    try {
      // The key is fixed server-side: alg "none", RS/HS confusion, jwk/jku/x5u/kid headers can't select another key.
      const { payload } = await jwtVerify(token, cfg.key, {
        algorithms: ['HS256'],
        issuer: ISSUER,
        audience: cfg.aud,
        typ: TOKEN_TYPE,
        clockTolerance: 30,
        maxTokenAge: cfg.ttl + 30,
        requiredClaims: ['sub', 'sid', 'iat', 'exp', 'nbf', 'jti'],
      });
      if (typeof payload.sub !== 'string' || typeof payload.sid !== 'string') return null;
      return { subject: payload.sub, sessionId: payload.sid };
    } catch (e) {
      if (!(e instanceof joseErrors.JOSEError)) throw e;
      return null;
    }
  }

  async startSession(aud: Audience, subjectId: string, client: ClientInfo): Promise<TokenPair> {
    const expiresAt = new Date(Date.now() + this.refreshTtlMs(aud));
    const session = await this.prisma.session.create({
      data: {
        kind: aud === 'admin' ? 'ADMIN' : 'USER',
        userId: aud === 'user' ? subjectId : null,
        adminId: aud === 'admin' ? subjectId : null,
        expiresAt,
        ip: client.ip,
        userAgent: client.userAgent,
      },
    });
    return this.issuePair(aud, subjectId, session.id, expiresAt);
  }

  private async issuePair(aud: Audience, subjectId: string, sessionId: string, sessionExpiresAt: Date): Promise<TokenPair> {
    const refreshToken = randomToken();
    await this.prisma.refreshToken.create({
      data: { sessionId, tokenHash: this.hashRefresh(refreshToken), expiresAt: sessionExpiresAt },
    });
    return {
      accessToken: await this.signAccess(aud, subjectId, sessionId),
      accessTokenExpiresIn: AUDIENCES[aud].ttl,
      refreshToken,
      refreshTokenExpiresAt: sessionExpiresAt.toISOString(),
    };
  }

  async refresh(aud: Audience, rawToken: string): Promise<TokenPair> {
    const now = new Date();
    const record = await this.prisma.refreshToken.findUnique({
      where: { tokenHash: this.hashRefresh(rawToken) },
      include: { session: { include: { user: true, admin: true } } },
    });
    const kind = aud === 'admin' ? 'ADMIN' : 'USER';
    if (!record || record.session.kind !== kind) throw unauthorized('invalid_refresh_token', 'انتهت الجلسة، سجّلي الدخول مجدداً');

    const { session } = record;
    if (record.usedAt) {
      await this.revokeSession(session.id, 'refresh_token_reuse');
      this.logger.warn(`Refresh token reuse detected — session ${session.id} revoked`);
      throw unauthorized('invalid_refresh_token', 'انتهت الجلسة، سجّلي الدخول مجدداً');
    }
    const subjectActive = aud === 'admin' ? session.admin?.status === 'ACTIVE' : session.user?.status === 'ACTIVE';
    if (session.revokedAt || session.expiresAt <= now || record.expiresAt <= now || !subjectActive) {
      throw unauthorized('invalid_refresh_token', 'انتهت الجلسة، سجّلي الدخول مجدداً');
    }

    // Compare-and-set: of two concurrent refreshes with the same token only one wins; the loser is treated as reuse.
    const claimed = await this.prisma.refreshToken.updateMany({ where: { id: record.id, usedAt: null }, data: { usedAt: now } });
    if (claimed.count !== 1) {
      await this.revokeSession(session.id, 'refresh_token_race');
      throw unauthorized('invalid_refresh_token', 'انتهت الجلسة، سجّلي الدخول مجدداً');
    }
    await this.prisma.session.update({ where: { id: session.id }, data: { lastUsedAt: now } });
    const subjectId = (aud === 'admin' ? session.adminId : session.userId)!;
    return this.issuePair(aud, subjectId, session.id, session.expiresAt);
  }

  async revokeSession(sessionId: string, reason: string) {
    await this.prisma.session.updateMany({
      where: { id: sessionId, revokedAt: null },
      data: { revokedAt: new Date(), revokeReason: clean(reason, 60) },
    });
  }

  /** Logout everywhere / after password change / when an account is blocked. */
  async revokeAll(aud: Audience, subjectId: string, reason: string) {
    await this.prisma.session.updateMany({
      where: { ...(aud === 'admin' ? { adminId: subjectId } : { userId: subjectId }), revokedAt: null },
      data: { revokedAt: new Date(), revokeReason: reason },
    });
  }
}
