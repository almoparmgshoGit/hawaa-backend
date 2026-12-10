import { Global, Module } from '@nestjs/common';

import { AdminAuthService } from './admin-auth.service.js';
import { AdminPasswordResetService } from './admin-password-reset.service.js';
import { AdminAuthController, AuthController } from './auth.controller.js';
import { AuthGuard } from './auth.guard.js';
import { AuthenticaClient } from './authentica.client.js';
import { TaqnyatClient } from './taqnyat.client.js';
import { OtpService } from './otp.service.js';
import { PasswordLoginService } from './password-login.service.js';
import { SmsService } from './sms.service.js';
import { TokensService } from './tokens.service.js';

@Global()
@Module({
  controllers: [AuthController, AdminAuthController],
  providers: [TokensService, OtpService, PasswordLoginService, SmsService, AuthenticaClient, TaqnyatClient, AdminAuthService, AdminPasswordResetService, AuthGuard],
  exports: [TokensService, AuthGuard, SmsService],
})
export class AuthModule {}
