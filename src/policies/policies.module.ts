import { Body, Controller, Get, HttpCode, Injectable, Module, Param, Post } from '@nestjs/common';
import { z } from 'zod';

import { AuditService } from '../common/audit.service.js';
import {
  type AdminPrincipal,
  AdminApi,
  ClientInfo,
  CurrentAdmin,
  CurrentUser,
  Public,
  RequirePermissions,
  type UserPrincipal,
} from '../common/auth-context.js';
import { conflict, notFound } from '../common/errors.js';
import { text } from '../common/schemas.js';
import { Prisma } from '../generated/prisma/client.js';
import { PolicyKind } from '../generated/prisma/enums.js';
import { PrismaService } from '../prisma/prisma.service.js';

const kindParam = z.enum(['terms', 'privacy', 'cancellation']).transform((k) => k.toUpperCase() as PolicyKind);
const publishBody = z.strictObject({
  kind: z.enum(PolicyKind),
  title: text(120),
  // Long legal text: newlines kept, control chars refused by `text`.
  body: z.string().trim().min(20).max(50_000),
});
const acceptBody = z.strictObject({ termsVersion: z.number().int().min(1), privacyVersion: z.number().int().min(1) });

/**
 * الشروط والأحكام / سياسة الخصوصية / سياسة الإلغاء (requirements §5, §10; store review).
 * Published versions are immutable — editing means publishing version N+1. Users accept the terms + privacy versions in
 * force when they sign in; after a new version the app asks again (GET /me/policies → needsAcceptance).
 */
@Injectable()
export class PoliciesService {
  constructor(private readonly prisma: PrismaService) {}

  latest(kind: PolicyKind) {
    return this.prisma.policyDocument.findFirst({
      where: { kind },
      orderBy: { version: 'desc' },
      select: { kind: true, version: true, title: true, body: true, publishedAt: true },
    });
  }

  async currentVersions() {
    const rows = await this.prisma.policyDocument.groupBy({ by: ['kind'], _max: { version: true } });
    const v = (k: PolicyKind) => rows.find((r) => r.kind === k)?._max.version ?? null;
    return { terms: v('TERMS'), privacy: v('PRIVACY'), cancellation: v('CANCELLATION') };
  }

  /** What the signed-in user accepted vs. what is in force. Nothing published yet → nothing to accept. */
  async status(userId: string) {
    const [user, current] = await Promise.all([
      this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { termsVersion: true, privacyVersion: true } }),
      this.currentVersions(),
    ]);
    const behind = (accepted: number | null, now: number | null) => now !== null && (accepted ?? 0) < now;
    return {
      accepted: { terms: user.termsVersion, privacy: user.privacyVersion },
      current: { terms: current.terms, privacy: current.privacy },
      needsAcceptance: behind(user.termsVersion, current.terms) || behind(user.privacyVersion, current.privacy),
    };
  }

  /** The client sends the versions it showed; they must be the ones in force (no accepting an old or future text). */
  async accept(userId: string, termsVersion: number, privacyVersion: number) {
    const current = await this.currentVersions();
    if ((current.terms !== null && termsVersion !== current.terms) || (current.privacy !== null && privacyVersion !== current.privacy)) {
      throw conflict('policy_changed', 'تم تحديث السياسات، اطلعي على النسخة الأحدث');
    }
    await this.prisma.user.update({
      where: { id: userId },
      data: { termsVersion: current.terms ?? undefined, privacyVersion: current.privacy ?? undefined },
    });
    return this.status(userId);
  }
}

@Public()
@Controller('policies')
export class PublicPoliciesController {
  constructor(private readonly policies: PoliciesService) {}

  /** Latest published text, e.g. GET /policies/terms. Readable before sign-in (login screen, store listing). */
  @Get(':kind')
  async get(@Param('kind', { schema: kindParam }) kind: PolicyKind) {
    const doc = await this.policies.latest(kind);
    if (!doc) throw notFound('policy_not_published', 'لم تُنشر هذه السياسة بعد');
    return doc;
  }
}

@Controller('me/policies')
export class MyPoliciesController {
  constructor(private readonly policies: PoliciesService) {}

  @Get()
  status(@CurrentUser() user: UserPrincipal) {
    return this.policies.status(user.id);
  }

  @Post('accept')
  @HttpCode(200)
  accept(@CurrentUser() user: UserPrincipal, @Body({ schema: acceptBody }) body: z.infer<typeof acceptBody>) {
    return this.policies.accept(user.id, body.termsVersion, body.privacyVersion);
  }
}

@AdminApi()
@RequirePermissions('POLICIES')
@Controller('admin/policies')
export class AdminPoliciesController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /** Every version of every policy (newest first), with who published it and how many users accepted the current one. */
  @Get()
  async list() {
    const [docs, totalUsers, termsOk, privacyOk] = await Promise.all([
      this.prisma.policyDocument.findMany({
        orderBy: [{ kind: 'asc' }, { version: 'desc' }],
        select: { id: true, kind: true, version: true, title: true, body: true, publishedAt: true, publishedBy: { select: { name: true } } },
      }),
      this.prisma.user.count({ where: { deletedAt: null } }),
      this.prisma.policyDocument.aggregate({ where: { kind: 'TERMS' }, _max: { version: true } }).then((r) =>
        r._max.version ? this.prisma.user.count({ where: { deletedAt: null, termsVersion: { gte: r._max.version } } }) : 0,
      ),
      this.prisma.policyDocument.aggregate({ where: { kind: 'PRIVACY' }, _max: { version: true } }).then((r) =>
        r._max.version ? this.prisma.user.count({ where: { deletedAt: null, privacyVersion: { gte: r._max.version } } }) : 0,
      ),
    ]);
    return { documents: docs, acceptance: { users: totalUsers, termsCurrent: termsOk, privacyCurrent: privacyOk } };
  }

  /** Publishes a new version (N+1). Two admins publishing at once: the unique (kind, version) makes one retry. */
  @Post()
  async publish(@Body({ schema: publishBody }) body: z.infer<typeof publishBody>, @CurrentAdmin() admin: AdminPrincipal, @ClientInfo() client: ClientInfo) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await this.prisma.$transaction(async (tx) => {
          const last = await tx.policyDocument.aggregate({ where: { kind: body.kind }, _max: { version: true } });
          const doc = await tx.policyDocument.create({
            data: { kind: body.kind, version: (last._max.version ?? 0) + 1, title: body.title, body: body.body, publishedById: admin.id },
            select: { id: true, kind: true, version: true, title: true, publishedAt: true },
          });
          await this.audit.log(
            admin,
            { action: 'policy_published', area: 'settings', targetType: 'policy', targetId: doc.id, meta: { kind: doc.kind, version: doc.version }, ip: client.ip },
            tx,
          );
          return doc;
        });
      } catch (e) {
        if (!(e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002')) throw e;
      }
    }
    throw conflict('publish_conflict', 'نُشرت نسخة أخرى للتو، حاولي مجدداً');
  }
}

@Module({
  controllers: [PublicPoliciesController, MyPoliciesController, AdminPoliciesController],
  providers: [PoliciesService],
  exports: [PoliciesService],
})
export class PoliciesModule {}
