import { Global, Injectable, Module, type OnModuleDestroy } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';

import { env } from '../config/env.js';
import { PrismaClient } from '../generated/prisma/client.js';

/**
 * All database access goes through Prisma's query builder, which always sends parameterised
 * queries (SQL Injection). `$queryRawUnsafe` / `$executeRawUnsafe` are banned in this codebase.
 */
@Injectable()
export class PrismaService extends PrismaClient implements OnModuleDestroy {
  constructor() {
    super({
      adapter: new PrismaPg({ connectionString: env.DATABASE_URL, max: 10, statement_timeout: 10_000 }),
      log: [{ level: 'error', emit: 'event' }],
      errorFormat: 'minimal',
    });
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}

@Global()
@Module({ providers: [PrismaService], exports: [PrismaService] })
export class PrismaModule {}
