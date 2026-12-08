import { Global, Injectable, Module } from '@nestjs/common';

import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { AdminPrincipal } from './auth-context.js';

type Tx = Prisma.TransactionClient | PrismaService;

/** Append-only record of admin actions (سجل العمليات). Pass the transaction client so the log commits with the change. */
@Injectable()
export class AuditService {
  constructor(private readonly prisma: PrismaService) {}

  log(
    admin: AdminPrincipal | null,
    entry: { action: string; area: string; targetType?: string; targetId?: string; meta?: Prisma.InputJsonValue; ip?: string | null },
    tx: Tx = this.prisma,
  ) {
    return tx.auditLog.create({
      data: {
        adminId: admin?.id ?? null,
        action: entry.action,
        area: entry.area,
        targetType: entry.targetType,
        targetId: entry.targetId,
        meta: entry.meta,
        ip: entry.ip ?? null,
      },
    });
  }
}

@Global()
@Module({ providers: [AuditService], exports: [AuditService] })
export class AuditModule {}
