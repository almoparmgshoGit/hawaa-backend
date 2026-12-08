import { Body, Controller, Get, HttpCode, Module, Param, Post, Query } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';

import {
  type AdminPrincipal,
  AdminApi,
  ClientInfo,
  CurrentAdmin,
  CurrentUser,
  RequirePermissions,
  Roles,
  type UserPrincipal,
} from '../common/auth-context.js';
import { halalas, pagination, text, uuid } from '../common/schemas.js';
import { WalletService } from './wallet.service.js';

/** المستحقات — what the company owes her and what it paid. Experts don't withdraw (paid on settlement days). */
@Roles('EXPERT')
@Controller('expert')
export class ExpertWalletController {
  constructor(private readonly wallet: WalletService) {}

  @Get('wallet')
  get(@CurrentUser() user: UserPrincipal) {
    return this.wallet.expertDues(user.id);
  }
}

const settleSchema = z.strictObject({
  expertId: uuid,
  /** The due amount the admin was shown and sent — must still match (compare-and-set). */
  amountHalalas: halalas(),
  transferRef: text(60, 2).optional(),
  note: text(300).optional(),
  receiptFileId: uuid.optional(),
});
const historySchema = pagination.extend({ expertId: uuid.optional() });

/** تصفية المستحقات (finance). */
@AdminApi()
@RequirePermissions('WITHDRAWALS')
@Controller('admin/settlements')
export class AdminSettlementsController {
  constructor(private readonly wallet: WalletService) {}

  /** Experts owed money now (red) and how each receives it. */
  @Get('due')
  due() {
    return this.wallet.dueList();
  }

  @Get('due/:expertId')
  detail(@Param('expertId', { schema: uuid }) expertId: string) {
    return this.wallet.expertDetail(expertId);
  }

  /** Full IBAN / STC Pay number to copy (audit-logged). */
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post('due/:expertId/reveal-account')
  @RequirePermissions('SETTLE_DUES')
  @HttpCode(200)
  reveal(@CurrentAdmin() admin: AdminPrincipal, @Param('expertId', { schema: uuid }) expertId: string, @ClientInfo() client: ClientInfo) {
    return this.wallet.revealAccount(admin, expertId, client.ip);
  }

  /** «تم السداد» — records the manual transfer; her owed rows turn paid. */
  @Post()
  @RequirePermissions('SETTLE_DUES')
  settle(@CurrentAdmin() admin: AdminPrincipal, @Body({ schema: settleSchema }) body: z.infer<typeof settleSchema>, @ClientInfo() client: ClientInfo) {
    return this.wallet.settle(admin, body, client.ip);
  }

  /** سجل التصفيات. */
  @Get()
  history(@Query({ schema: historySchema }) q: z.infer<typeof historySchema>) {
    return this.wallet.history(q.page, q.pageSize, q.expertId);
  }
}

@Module({ controllers: [ExpertWalletController, AdminSettlementsController], providers: [WalletService] })
export class WalletModule {}
