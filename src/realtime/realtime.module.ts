import { Controller, Global, HttpCode, Module, Post } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';

import { AdminApi, type AdminPrincipal, CurrentAdmin, RequirePermissions } from '../common/auth-context.js';
import { REALTIME_PATH, RealtimeGateway } from './realtime.gateway.js';
import { RealtimeService } from './realtime.service.js';

/** Dashboard › الشكاوى: a one-time ticket for the live-updates socket (see RealtimeService). */
@AdminApi()
@RequirePermissions('COMPLAINTS')
@Controller('admin/realtime')
export class AdminRealtimeController {
  constructor(private readonly realtime: RealtimeService) {}

  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post('ticket')
  @HttpCode(200)
  ticket(@CurrentAdmin() admin: AdminPrincipal) {
    return { ...this.realtime.issueAdminTicket(admin.id, admin.sessionId), path: REALTIME_PATH };
  }
}

@Global()
@Module({ providers: [RealtimeService, RealtimeGateway], controllers: [AdminRealtimeController], exports: [RealtimeService] })
export class RealtimeModule {}
