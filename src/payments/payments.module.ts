import { Body, Controller, Get, Headers, HttpCode, Module, Param, Post, type RawBodyRequest, Req } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import type { Request } from 'express';
import { z } from 'zod';

import { isProd } from '../config/env.js';
import { CurrentUser, Public, Roles, type UserPrincipal } from '../common/auth-context.js';
import { notFound } from '../common/errors.js';
import { uuid } from '../common/schemas.js';
import { HyperpayClient } from './hyperpay.client.js';
import { PAY_METHODS, PaymentGatewayService } from './payment-gateway.service.js';
import { PaymentsService } from './payments.service.js';

const startSchema = z.strictObject({ method: z.enum(PAY_METHODS) });


@Controller()
export class PaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  @Roles('CUSTOMER', 'EXPERT')
  @Post('bookings/:id/pay')
  @HttpCode(200)
  start(@CurrentUser() user: UserPrincipal, @Param('id', { schema: uuid }) id: string, @Body({ schema: startSchema }) body: z.infer<typeof startSchema>) {
    return this.payments.start(user.id, id, body.method);
  }

  /** After HyperPay's payment screen: paid / pending / failed (asks HyperPay when still open). Her own payments only. */
  @Roles('CUSTOMER', 'EXPERT')
  @Get('payments/:paymentId')
  status(@CurrentUser() user: UserPrincipal, @Param('paymentId', { schema: uuid }) paymentId: string) {
    return this.payments.statusFor(user.id, paymentId);
  }

  /** HyperPay → us (Administration › Webhooks). Authenticated by AES-256-GCM with the secret from the dashboard. */
  @Public()
  @SkipThrottle()
  @Post('payments/webhook/hyperpay')
  @HttpCode(200)
  hyperpayWebhook(
    @Req() req: Request,
    @Headers('x-initialization-vector') iv: string | undefined,
    @Headers('x-authentication-tag') tag: string | undefined,
  ) {
    return this.payments.handleHyperpayWebhook(iv, tag, req.body as unknown);
  }

  /** Generic signed webhook (tests / tooling). Authenticated by HMAC signature, not by a user token. */
  @Public()
  @SkipThrottle()
  @Post('payments/webhook/:provider')
  @HttpCode(200)
  webhook(
    @Param('provider', { schema: z.enum(['gateway']) }) provider: string,
    @Req() req: RawBodyRequest<Request>,
    @Headers('x-hawaa-signature') signature: string | undefined,
  ) {
    this.payments.verifySignature(req.rawBody, signature);
    return this.payments.handleWebhook(provider, req.body);
  }

  /** Development only: simulate a successful payment from the app. Does not exist in production. */
  @Roles('CUSTOMER', 'EXPERT')
  @Post('payments/:paymentId/dev-confirm')
  @HttpCode(204)
  async devConfirm(@CurrentUser() user: UserPrincipal, @Param('paymentId', { schema: uuid }) paymentId: string) {
    if (isProd) throw notFound();
    await this.payments.devConfirm(user.id, paymentId);
  }
}

@Module({
  controllers: [PaymentsController],
  providers: [PaymentsService, PaymentGatewayService, HyperpayClient],
  exports: [PaymentGatewayService],
})
export class PaymentsModule {}
