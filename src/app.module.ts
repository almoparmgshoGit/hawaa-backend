import { Controller, Get, Module } from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';

import { AuthGuard } from './auth/auth.guard.js';
import { PhoneMaskInterceptor } from './common/phone-mask.interceptor.js';
import { AuthModule } from './auth/auth.module.js';
import { Public } from './common/auth-context.js';
import { AuditModule } from './common/audit.service.js';
import { PrismaModule } from './prisma/prisma.service.js';
import { SettingsModule } from './settings/settings.service.js';
import { LoyaltyModule } from './loyalty/loyalty.service.js';
import { NotificationsModule } from './notifications/notifications.module.js';
import { BookingsModule } from './bookings/bookings.module.js';
import { BannersModule } from './banners/banners.controller.js';
import { CatalogModule } from './catalog/catalog.controller.js';
import { ComplaintsModule } from './complaints/complaints.controller.js';
import { PoliciesModule } from './policies/policies.module.js';
import { RefundsModule } from './refunds/refunds.module.js';
import { ExpertsModule } from './experts/experts.module.js';
import { FilesModule } from './files/files.module.js';
import { JoinModule } from './join/join.controller.js';
import { PaymentsModule } from './payments/payments.module.js';
import { UsersModule } from './users/users.controller.js';
import { WalletModule } from './wallet/wallet.module.js';
import { AdminModule } from './admin/admin.module.js';
import { RealtimeModule } from './realtime/realtime.module.js';
import { AssistantModule } from './assistant/assistant.module.js';
import { ShareModule } from './share/share.module.js';

@Controller('health')
class HealthController {
  @Public()
  @Get()
  health() {
    return { ok: true };
  }
}

@Module({
  imports: [
    // Global per-IP rate limit; sensitive routes set stricter @Throttle values (Unrestricted Resource Consumption).
    // In-memory store: with more than one instance, switch to a shared (Redis) storage.
    ThrottlerModule.forRoot({ throttlers: [{ name: 'default', ttl: 60_000, limit: 120 }] }),
    PrismaModule,
    AuditModule,
    AuthModule,
    SettingsModule,
    LoyaltyModule,
    NotificationsModule,
    FilesModule,
    UsersModule,
    CatalogModule,
    BannersModule,
    ExpertsModule,
    BookingsModule,
    PaymentsModule,
    WalletModule,
    JoinModule,
    ComplaintsModule,
    PoliciesModule,
    ShareModule,
    RefundsModule,
    AssistantModule,
    AdminModule,
    RealtimeModule,
  ],
  controllers: [HealthController],
  providers: [
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useExisting: AuthGuard },
    { provide: APP_INTERCEPTOR, useClass: PhoneMaskInterceptor },
  ],
})
export class AppModule {}
