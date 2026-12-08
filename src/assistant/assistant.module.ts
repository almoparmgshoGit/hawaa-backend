import { Body, Controller, HttpCode, Module, Post } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';

import { CurrentUser, Roles, type UserPrincipal } from '../common/auth-context.js';
import { slug, uuid } from '../common/schemas.js';
import { ExpertsModule } from '../experts/experts.module.js';
import { AssistantService, MAX_TEXT, MAX_TURNS } from './assistant.service.js';

/** The conversation so far, her new message last. An assistant turn lists the expert cards it showed. */
export const chatMessages = z
    .array(
      z.strictObject({
        role: z.enum(['user', 'assistant']),
        text: z.string().max(MAX_TEXT * 2),
        experts: z.array(z.strictObject({ id: uuid, categoryId: slug })).max(3).optional(),
      }),
    )
    .min(1)
    .max(MAX_TURNS * 2)
    .refine((m) => m[m.length - 1].role === 'user', 'last message must be hers')
    .refine((m) => m[m.length - 1].text.trim().length > 0 && m[m.length - 1].text.length <= MAX_TEXT, 'message length');

const chatBody = z.strictObject({
  messages: chatMessages,
  /** The city picked in the app (falls back to her profile city). */
  cityId: slug.optional(),
});

/** مساعدة حواء الذكية — customers only; the provider/model/key are chosen in the dashboard. */
@Roles('CUSTOMER')
@Controller('assistant')
export class AssistantController {
  constructor(private readonly assistant: AssistantService) {}

  @Post('chat')
  @HttpCode(200)
  @Throttle({ default: { limit: 12, ttl: 60_000 } })
  chat(@CurrentUser() user: UserPrincipal, @Body({ schema: chatBody }) body: z.infer<typeof chatBody>) {
    return this.assistant.chat(user.id, body.messages, body.cityId);
  }
}

@Module({
  imports: [ExpertsModule],
  controllers: [AssistantController],
  providers: [AssistantService],
  exports: [AssistantService],
})
export class AssistantModule {}
